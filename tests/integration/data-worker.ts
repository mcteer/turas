import { spawn } from 'node:child_process';
import { once } from 'node:events';
import type { AssignmentCommand } from '../../src/server/data-command.ts';
import type { ReviewTurn } from '../../src/server/run-review.ts';
import type { Lease } from '../../src/worker/data-delivery.ts';
import type { DataRun } from './data-run.ts';
import { requireCondition as ensure } from './run.ts';

export type CrashJob =
  | { kind: 'run-start'; capability: string; chat: string; turn: string }
  | { kind: 'run-resume'; capability: string; chat: string; turn: string }
  | { kind: 'command'; command: AssignmentCommand }
  | { kind: 'consumer'; lease: Lease }
  | { kind: 'review'; command: unknown; ref: ReviewTurn }
  | { kind: 'review-posture' | 'review-draft'; lease: Lease };

/** Same root-owned descriptor, fixed child entry and one IPC job. The parent
 * kills only after the child has observed COMMIT, before a business reply. */
export async function interrupt(
  run: DataRun,
  job: CrashJob,
  locked: (pid: number) => Promise<void>,
) {
  run.check();
  ensure(run.operation === 'exercise' && run.cases.includes('DATA02'));
  if (job.kind.startsWith('review')) ensure(run.cases.includes('DATA05'));
  const child = spawn(process.execPath, ['tests/integration/data-run.ts'], {
    env: Object.create(null),
    stdio: [0, 'ignore', 'ignore', 'ipc'],
    timeout: Math.min(30000, run.expires - Date.now()),
    killSignal: 'SIGKILL',
  });
  const closed = once(child, 'close');
  const abort = new AbortController();
  child.once('close', () => abort.abort());
  const message = async () => (await once(child, 'message', { signal: abort.signal }))[0];
  try {
    const ready = message();
    child.send(job);
    const barrier = await ready;
    ensure(barrier.stage === 'locked' && Number.isInteger(barrier.pid) && barrier.pid > 0);
    await locked(barrier.pid);
    run.check();
    const observed = message();
    child.send('commit');
    const stage = await observed;
    ensure(stage === 'committed');
    const killed = child.kill('SIGKILL');
    const [code, signal] = await closed;
    ensure(killed && code === null && signal === 'SIGKILL');
    run.check();
    return {
      committed: Number(stage === 'committed'),
      killed: Number(killed),
      reaped: Number(signal === 'SIGKILL'),
      acknowledged: Number(code === 0),
    };
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  }
}
