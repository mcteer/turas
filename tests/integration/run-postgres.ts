import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { Client } from 'pg';
import { admitTurn, chargeTurn, turnHistory, turnStore } from '../../src/server/run-store.ts';
import type { Access } from '../../src/server/view-directory.ts';
import { directory } from '../../src/server/view-directory.ts';
import { tenants } from './data-fixtures.ts';
import type { DataRun } from './data-run.ts';
import { interrupt } from './data-worker.ts';
import { managementSession } from './knowledge-session.ts';
import { inspectIntake } from './knowledge-turn.ts';
import { inspectWithdrawal } from './knowledge-withdraw.ts';
import { inspectReservations } from './research-postgres.ts';
import { requireCondition as ensure, sha } from './run.ts';
import { inspectOrder } from './run-progress.ts';
import { verifyRuntimeStorage } from './run-storage.ts';
import { runtimeReader } from './run-view.ts';

type Args = Parameters<typeof runtimeReader>;
const reviewers = new WeakMap<DataRun, string>();
export function reviewerCapability(run: DataRun) {
  const token = reviewers.get(run);
  ensure(token);
  return token;
}
const readers = new WeakMap<
  DataRun,
  (access: Access, list: Args[3], read: Args[4]) => ReturnType<typeof runtimeReader> | undefined
>();
export function sessionFor(run: DataRun) {
  return readers.get(run);
}

const sessionsByRun = new WeakMap<
  DataRun,
  (
    work: Parameters<typeof managementSession>[4],
    procurement: Parameters<typeof managementSession>[5],
  ) => Promise<void>
>();
export function managementFor(run: DataRun) {
  return sessionsByRun.get(run);
}

const ticket = '/private/journal/runtime-bindings';
const assignedReaders = new WeakMap<DataRun, string>();
export function assignedCapability(run: DataRun) {
  const token = assignedReaders.get(run);
  ensure(token);
  return token;
}
const discoveryReaders = new WeakMap<DataRun, string>();
export function discoveryCapability(run: DataRun) {
  const token = discoveryReaders.get(run);
  ensure(token);
  return token;
}
const actors = [
  tenants[0].admin,
  tenants[0].user,
  tenants[1].admin,
  tenants[0].admin,
  tenants[0].assigned,
  tenants[0].assigned,
  tenants[0].admin,
  tenants[0].secondAdmin,
  tenants[0].contributor,
];

/** Only the separate migration process may preauthorize these synthetic actors. */
export async function issueBindings(client: Client, run: DataRun) {
  const tokens = actors.map(() => randomUUID());
  for (const [index, member] of actors.entries()) {
    await client.query(
      `INSERT INTO turi_run.binding VALUES
    (sha256(uuid_send($1::uuid)),$2,$3,$4,$6,to_timestamp($5::double precision/1000))`,
      [
        tokens[index],
        run.run,
        member.workspace,
        member.principal,
        index === 3 ? 0 : run.expires,
        index === 5 ? 2 : index === 6 ? 3 : 1,
      ],
    );
  }
  fs.writeFileSync(ticket, JSON.stringify(tokens), { flag: 'wx', mode: 0o400, flush: true });
}

async function denied(client: Client) {
  try {
    await client.query('DELETE FROM turi_run.binding WHERE false');
  } catch (error) {
    ensure((error as { code?: string }).code === '42501');
    return 'denied';
  }
  throw Error('unexpected runtime write');
}

export function recordStorage(run: DataRun, observations: Record<string, unknown>) {
  const pins = {
    migration: sha(fs.readFileSync('tests/integration/migrations/003-runtime.sql')),
    target: sha(run.target.container),
    input: run.input,
  };
  const record = { ...observations, ...pins, version: 'run-v1', alias: run.target.alias };
  verifyRuntimeStorage(run.target.alias, pins, record);
  const raw = JSON.stringify({ ...record, nonce: run.nonce });
  ensure(Buffer.byteLength(raw) <= 1024);
  fs.writeFileSync(`/private/journal/${run.nonce}-runtime`, raw, {
    flag: 'wx',
    mode: 0o400,
    flush: true,
  });
}

/** Use distinct live backends and keep the supervisor tickets out of evidence. */
export async function exerciseTurns(
  run: DataRun,
  connect: <T>(run: DataRun, role: string, work: (client: Client) => Promise<T>) => Promise<T>,
) {
  const st = fs.lstatSync(ticket);
  ensure(
    st.isFile() &&
      st.uid === 1001 &&
      st.nlink === 1 &&
      (st.mode & 0o7777) === 0o400 &&
      st.size === 1 + actors.length * 39,
  );
  const tokens: string[] = JSON.parse(fs.readFileSync(ticket, 'utf8'));
  fs.unlinkSync(ticket);
  ensure(
    Array.isArray(tokens) &&
      tokens.length === actors.length &&
      new Set(tokens).size === tokens.length,
  );
  const [owner, user, other, expired, partner] = tokens;
  assignedReaders.set(run, tokens[5]);
  discoveryReaders.set(run, tokens[6]);
  reviewers.set(run, user);
  sessionsByRun.set(run, (work, procurement) =>
    connect(run, 'service', (client) =>
      managementSession(client, tokens[7], user, run.expires, work, procurement),
    ),
  );
  readers.set(run, (access, list, read) => {
    // The outgoing coverage holder needs a separate synthetic chat.
    // Never let a change of identity reuse the account lead's capability.
    const index = access.actor === tenants[0].contributor.actor ? 8 : 1;
    const identity = actors[index];
    if (
      access.workspace !== identity.workspace ||
      access.actor !== identity.actor ||
      access.principal !== identity.principal ||
      access.access !== 1 ||
      access.policy !== 1 ||
      access.audience !== 'internal'
    )
      return;
    return runtimeReader(
      (work) => connect(run, 'service', work),
      tokens[index],
      access,
      list,
      read,
    );
  });
  const chat = randomUUID(),
    turn = randomUUID();
  const start = { action: 'start', canonicalRequest: 'synthetic inquiry' } as const;
  const status = { action: 'status' } as const;
  const fixtureWrite = await connect(run, 'fixture', denied);
  await connect(run, 'service', (a) =>
    connect(run, 'service', async (b) => {
      // Before assignment, even an authentic Partner capability has no customer.
      const resolve = async (token: string, subject: string) =>
        (await a.query('SELECT workspace,actor FROM knowledge.authority($1,$2)', [token, subject]))
          .rows;
      const t = tenants[0];
      for (const token of [expired, partner, randomUUID()])
        ensure((await resolve(token, t.alder)).length === 0);
      ensure((await resolve(other, t.birch)).length === 0);
      for (const [token, member] of [
        [owner, t.admin],
        [user, t.user],
      ] as const) {
        const rows = await resolve(token, t.alder);
        ensure(
          rows.length === 1 &&
            rows[0].workspace === member.workspace &&
            rows[0].actor === member.actor,
        );
      }
      await inspectReservations(a, b, owner, user);
      await inspectWithdrawal(a, b, owner, user, tokens[7]);
      await inspectIntake(a, owner, 'Admin', run.expires);
      await inspectIntake(a, user, 'User', run.expires);
      const directTableWrite = await denied(a);
      const clients = [a, b];
      const sessions = await Promise.all(
        clients.map(async (c) => (await c.query('SELECT pg_backend_pid() AS pid')).rows[0].pid),
      );
      const ask = turnStore(a, owner);
      const hidden = async (token: string) =>
        (await turnStore(b, token)(chat, turn, status)).outcome;
      ensure((await ask(chat, turn, start)).outcome === 'started');
      ensure(
        (await ask(chat, turn, { action: 'identify', canonicalRequest: start.canonicalRequest }))
          .outcome === 'replay',
      );
      ensure(
        (await ask(chat, turn, { action: 'identify', canonicalRequest: 'different' })).outcome ===
          'conflict',
      );
      ensure(
        (
          await ask(chat, randomUUID(), {
            action: 'identify',
            canonicalRequest: start.canonicalRequest,
          })
        ).outcome === 'busy',
      );
      const duplicate = (await ask(chat.toUpperCase(), turn, start)).outcome;
      const conflictingIntent = (await ask(chat, turn, { ...start, canonicalRequest: 'different' }))
        .outcome;
      ensure((await ask(chat, randomUUID(), start)).outcome === 'busy');
      ensure(
        (await ask(chat, turn, { action: 'interrupt', expected: 1 })).outcome === 'interrupted',
      );
      run.check();
      const claims = await Promise.all(
        clients.map(async (c, index) => {
          const { outcome, generation } = await turnStore(c, owner)(chat, turn, {
            action: 'resume',
            expected: 1,
          });
          return { session: sessions[index], expected: 1, generation, result: outcome };
        }),
      );
      const current = await ask(chat, turn, status);
      ensure(current.generation === 2);
      const charge = (client: Client, key: string, expected = 2) =>
        chargeTurn(client, owner, chat, turn, expected, key);
      const competing = await Promise.all(
        clients.map((client, i) => charge(client, 'race' + i).reserve([160000, 90000])),
      );
      ensure(competing.filter(Boolean).length === 1);
      const winner = 'race' + competing.findIndex(Boolean);
      ensure(!(await charge(a, 'stale', 1).reserve([1])));
      ensure(!(await charge(b, winner).reserve([1])));
      ensure(!(await charge(a, 'over').reserve([1])));
      ensure(!(await chargeTurn(b, user, chat, turn, 2, winner).settle(1, 1)));
      ensure(await charge(b, winner).settle(1, 'unknown'));
      ensure(!(await charge(a, 'unsettled').reserve([1])));
      ensure(await charge(a, winner).settle(1, 159999));
      ensure(!(await charge(b, winner).settle(1, 0)));
      ensure(await charge(b, 'last').reserve([1]));
      ensure(!(await charge(a, 'excess').reserve([1])));
      ensure(await charge(b, 'last').settle(1, 0));
      ensure(await charge(a, 'fourth').reserve([1]));
      ensure(await charge(a, 'fourth').settle(1, 0));
      ensure(!(await charge(b, 'fifth').reserve([1])));
      recordStorage(run, {
        sessions,
        claims,
        active: Number(current.outcome === 'active'),
        conflictingIntent,
        duplicate,
        otherOwner: await hidden(user),
        otherWorkspace: await hidden(other),
        expired: await hidden(expired),
        fixtureWrite,
        directTableWrite,
      });
      ensure((await ask(chat, turn, { action: 'cancel', expected: 2 })).outcome === 'cancelled');
      ensure((await ask(chat, turn, { action: 'finish', expected: 2 })).outcome === 'stale');
      ensure((await turnStore(b, partner)(chat, turn, status)).outcome === 'unavailable');
    }),
  );
  // The replacement must recover committed state without the first worker's
  // memory. The supervisor receives only opaque identifiers and reaps each child.
  const recovery = { chat: randomUUID(), turn: randomUUID(), capability: owner };
  const workers = new Set<number>();
  for (const kind of ['run-start', 'run-resume'] as const) {
    const killed = await interrupt(run, { ...recovery, kind }, async (pid) => {
      ensure(!workers.has(pid));
      workers.add(pid);
    });
    ensure(
      killed.killed === 1 &&
        killed.reaped === 1 &&
        killed.committed === 1 &&
        killed.acknowledged === 0,
    );
  }
  await connect(run, 'service', async (client) => {
    const ask = turnStore(client, owner);
    const observed = await ask(recovery.chat, recovery.turn, status);
    ensure(observed.outcome === 'active' && observed.generation === 2);
    ensure(
      (await ask(recovery.chat, recovery.turn, { action: 'resume', expected: 1 })).outcome ===
        'stale',
    );
    ensure(
      (await ask(recovery.chat, recovery.turn, { action: 'finish', expected: 2 })).outcome ===
        'finished',
    );
  });
  // Use the same v2 adapter as VIEW and recreate the connection after an
  // interruption. A delayed synthetic order can resume without a receipt.
  const order = { version: 2, chat: randomUUID(), turn: randomUUID() } as const;
  await connect(run, 'service', async (client) => {
    const begin = { ...order, action: 'start', text: 'Check the controlled work order.' } as const;
    for (const input of [begin, begin]) {
      const answer = await inspectOrder(client, user, input);
      ensure(answer.status === 'progress' && answer.active && answer.generation === 1);
    }
    ensure((await inspectOrder(client, user, { ...begin, turn: randomUUID() })).status === 'busy');
    ensure(
      (await inspectOrder(client, other, { ...order, action: 'status' })).status === 'unavailable',
    );
    ensure(
      (await turnStore(client, user)(order.chat, order.turn, { action: 'interrupt', expected: 1 }))
        .outcome === 'interrupted',
    );
  });
  await connect(run, 'service', async (client) => {
    const page = await inspectOrder(client, user, {
      version: 2,
      action: 'history',
      chat: order.chat,
    });
    ensure(
      page.status === 'history' &&
        page.entries.length === 1 &&
        page.entries[0].phase === 'interrupted' &&
        page.entries[0].turn === order.turn,
    );
    const resume = { ...order, action: 'resume', expected: 1 } as const;
    const resumed = await inspectOrder(client, user, resume);
    ensure(resumed.status === 'progress' && resumed.active && resumed.generation === 2);
    ensure((await inspectOrder(client, user, resume)).status === 'unavailable');
    for (const action of ['cancel', 'cancel', 'status'] as const) {
      const row = await inspectOrder(
        client,
        user,
        action === 'cancel' ? { ...order, action, expected: 2 } : { ...order, action },
      );
      ensure(row.status === 'progress' && row.phase === 'cancelled' && !row.active);
    }
  });
  // Read only opaque, currently permitted handles through a reopened session.
  const thread = randomUUID();
  const subject = { id: randomUUID(), revision: randomUUID() };
  await connect(run, 'service', async (client) => {
    const ask = turnStore(client, owner);
    for (let i = 0; i < 21; i++) {
      const id = randomUUID();
      ensure((await ask(thread, id, { ...start, subject })).outcome === 'started');
      ensure((await ask(thread, id, { action: 'finish', expected: 1 })).outcome === 'finished');
    }
  });
  await connect(run, 'service', async (client) => {
    const page = await turnHistory(client, owner, thread);
    ensure(
      page?.entries.length === 20 &&
        page.cursor &&
        page.entries.every(
          (entry) =>
            entry.subject?.id === subject.id && entry.subject.revision === subject.revision,
        ),
    );
    ensure((await turnHistory(client, owner, thread, page.cursor))?.entries.length === 1);
    for (const denied of [other, user, expired])
      ensure((await turnHistory(client, denied, thread)) === null);
    ensure((await turnHistory(client, owner, chat, page.cursor)) === null);
    const id = randomUUID();
    const ask = turnStore(client, owner);
    ensure((await ask(thread, id, start)).outcome === 'started');
    ensure((await turnHistory(client, owner, thread, page.cursor)) === null);
    ensure((await turnHistory(client, owner, thread))?.entries[0].subject === null);
    ensure((await ask(thread, id, { action: 'finish', expected: 1 })).outcome === 'finished');
  });
  // The trusted actor is bound to the same ticket in the supervisor.
  const access = {
    ...actors[0],
    policy: 1,
    access: 1,
    expires: run.expires,
    audience: 'internal' as const,
    subjects: [
      {
        label: 'Alder Procurement',
        customer: 'Alder',
        customerId: tenants[0].alder,
        scope: { id: subject.id, revisionId: subject.revision },
        track: 'business' as const,
      },
    ],
  };
  const request = {
    version: 2,
    action: 'start',
    chat: randomUUID(),
    turn: randomUUID(),
    text: 'What about Alder Procurement?',
  } as const;
  const follow = { ...request, turn: randomUUID(), text: 'What proof is still missing?' };
  const general = { ...request, turn: randomUUID(), text: 'What is a rollback?' };
  await connect(run, 'service', async (client) => {
    const first = await admitTurn(client, owner, request, directory(), access, () => null);
    ensure('selection' in first && first.selection && first.outcome === 'started');
    ensure(
      (await admitTurn(client, owner, request, directory(), access, () => null)).outcome ===
        'active',
    );
    ensure(
      (
        await admitTurn(
          client,
          owner,
          { ...general, turn: request.turn },
          directory(),
          access,
          () => null,
        )
      ).outcome === 'conflict',
    );
    ensure(
      (await admitTurn(client, owner, follow, directory(), access, () => null)).outcome === 'busy',
    );
    ensure(
      (
        await turnStore(client, owner)(request.chat, request.turn, {
          action: 'finish',
          expected: 1,
        })
      ).outcome === 'finished',
    );
  });
  await connect(run, 'service', async (client) => {
    const list = directory();
    const ask = turnStore(client, owner);
    const resumed = await admitTurn(client, owner, follow, list, access, () => null);
    ensure(
      'selection' in resumed &&
        typeof resumed.selection === 'string' &&
        list.resolve(access, resumed.selection)?.scope.id === subject.id,
    );
    ensure(
      (await ask(request.chat, follow.turn, { action: 'finish', expected: 1 })).outcome ===
        'finished',
    );
    const cleared = await admitTurn(client, owner, general, list, access, () => null);
    ensure('selection' in cleared && !cleared.selection);
    ensure(
      (await ask(request.chat, general.turn, { action: 'finish', expected: 1 })).outcome ===
        'finished',
    );
    ensure(
      (
        await admitTurn(
          client,
          owner,
          { ...follow, turn: randomUUID(), hint: resumed.selection },
          list,
          access,
          () => null,
        )
      ).outcome === 'needs_input',
    );
    ensure(
      (await admitTurn(client, owner, request, list, access, () => null)).outcome === 'finished',
    );
  });
  const prior = randomUUID();
  await connect(run, 'service', async (c) =>
    ensure((await turnStore(c, partner)(prior, turn, start)).outcome === 'started'),
  );
  // DATA01 changes this Partner's assignments and advances the access epoch.
  return () =>
    connect(run, 'service', async (c) => {
      ensure((await turnStore(c, partner)(prior, turn, status)).outcome === 'unavailable');
      ensure((await turnHistory(c, partner, prior)) === null);
    });
}
