import { type ChildProcess, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import type { Client } from 'pg';
import { jobPort, model } from '../../src/server/knowledge-jobs.ts';
import { dispatch, type Job, type Outcome } from '../../src/worker/knowledge.ts';
import { requireCondition as ensure } from './run.ts';

// Only the parent owns the current SQL transaction. Two disposable dispatchers
// contend for one row through its port. Never forward a grant or DB handle.
if (import.meta.main) {
  ensure(!!process.send && process.connected);
  const call = async <T>(message: object): Promise<T> => {
    const reply = once(process, 'message', { signal: AbortSignal.timeout(4000) });
    process.send?.(message);
    return (await reply)[0];
  };
  await dispatch(
    {
      claim: async () => (await call<Job | false>({ action: 'claim' })) || null,
      intent: (job) => call<string | null>({ action: 'intent', job }),
      send: async () => ({
        kind: 'success',
        model,
        vector: Array(1536).fill(0.25),
        receipt: randomUUID(),
        micros: 1,
      }),
      settle: (job, id, outcome) => call<boolean>({ action: 'settle', job, id, outcome }),
    },
    Date.now,
    AbortSignal.timeout(5000),
    1,
  );
  process.disconnect?.();
}

export async function inspectWorkerLoss(client: Client, workspace: string) {
  for (const stage of ['intent', 'success'] as const) {
    await client.query('SAVEPOINT process_loss');
    const controller = new AbortController();
    const receive = async (child: ChildProcess) =>
      (
        await once(child, 'message', {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
        })
      )[0];
    const port = jobPort(
      (work) => work(client),
      workspace,
      1,
      async () => {
        throw Error('offline');
      },
      undefined,
      async (tx, id, policy) => tx === client && id === workspace && policy === 1,
    );
    const children: ChildProcess[] = [];
    try {
      const claims = await Promise.all(
        [0, 1].map(async () => {
          const child = fork(import.meta.filename, [], {
            env: { NODE_ENV: 'test' },
            execArgv: [],
            stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
            timeout: 7000,
          });
          children.push(child);
          ensure(isDeepStrictEqual(await receive(child), { action: 'claim' }));
          return child;
        }),
      );
      // Both processes reached the barrier. Serialize access to this single
      // migration connection, then interrupt the winner before acknowledgement.
      const [winner, other] = claims;
      const job = await port.claim();
      ensure(job && !(await port.claim()));
      const loserExit = once(other, 'exit');
      other.send(false);
      const request = receive(winner);
      winner.send(job);
      ensure(isDeepStrictEqual(await request, { action: 'intent', job }));
      const id = await port.intent(job);
      ensure(id);
      let outcome: Outcome | undefined;
      if (stage === 'success') {
        const reply = receive(winner);
        winner.send(id);
        const received = await reply;
        ensure(
          received.action === 'settle' &&
            received.id === id &&
            isDeepStrictEqual(received.job, job),
        );
        const value: Outcome = received.outcome;
        ensure(value.kind === 'success' && (await port.settle(job, id, value)));
        outcome = value;
      }
      const exit = once(winner, 'exit');
      ensure(winner.kill('SIGKILL'));
      ensure((await exit)[1] === 'SIGKILL' && (await loserExit)[0] === 0);
      ensure(!(await port.claim()) && !(await port.intent(job)));
      if (outcome) ensure(await port.settle(job, id, outcome));
      const result = await client.query(
        'SELECT state,dispatches FROM knowledge.job WHERE workspace=$1',
        [workspace],
      );
      ensure(
        result.rowCount === 1 &&
          result.rows[0].dispatches === 1 &&
          result.rows[0].state === (outcome ? 'done' : 'sent'),
      );
    } finally {
      controller.abort();
      await Promise.all(
        children.map(async (child) => {
          if (child.exitCode !== null || child.signalCode !== null) return;
          const exit = once(child, 'exit');
          child.kill();
          await exit;
        }),
      );
      await client.query('ROLLBACK TO SAVEPOINT process_loss');
    }
  }
}
