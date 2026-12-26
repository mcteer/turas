import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from '../../tests/ci-fixture.ts';
import type { SessionObservation } from '../transport.ts';
import { managedPorts } from '../vercel-ports.ts';
import { throwingTransport } from './host-fixture.ts';

function setup(lostAck = false) {
  const { receipt, boundary, provider } = fixture();
  const { plan } = boundary;
  const { name, id, createdAt, startedAt, writer } = receipt.session;
  const signal = AbortSignal.timeout(5_000);
  const session: SessionObservation = {
    ...receipt.session,
    status: 'running',
    networkPolicy: provider.preparation,
  };
  const after = { removed: true, session: null, history: [], snapshots: [] as unknown[] };
  let removed = false;
  const writes: string[] = [];
  const ports = managedPorts(
    { ...receipt, plan },
    {
      files: async () => [],
      now: () => receipt.retirement.removedAt,
      transport: {
        ...throwingTransport(),
        async create() {
          if (lostAck) throw Error('lost ACK');
          return { sessionId: id, writer, createdAt, startedAt };
        },
        async observe() {
          return removed ? after : { removed, session, history: [], snapshots: [] };
        },
        async listCommands() {
          return [];
        },
        async deny() {
          session.networkPolicy = provider.verification;
        },
        async stop(sessionId, sandbox) {
          writes.push(`stop ${sandbox} ${sessionId}`);
          return receipt.retirement.stoppedAt;
        },
        async remove(sandbox) {
          writes.push(`remove ${sandbox}`);
          removed = true;
        },
      },
    },
  );
  return {
    name,
    id,
    signal,
    ports,
    session,
    writes,
    after,
    create: () => ports.create(name, plan, signal),
  };
}

test('each inspection rechecks custom and denied policy from the provider', async () => {
  const { create, ports, name, id, signal, session } = setup();
  await create();
  await ports.inspect(name, signal);
  session.networkPolicy = { mode: 'custom', allowedDomains: ['other.example'] };
  await assert.rejects(ports.inspect(name, signal), /policy regression/);
  await ports.deny(id, signal);
  await ports.inspect(name, signal);
  session.networkPolicy = { mode: 'allow-all' };
  await assert.rejects(ports.inspect(name, signal), /policy regression/);
});

test('lost create ACK retires the validated observed session without replaying creation', async () => {
  const { create, ports, name, id, signal, writes } = setup(true);
  await assert.rejects(create(), /lost ACK/);
  assert.deepEqual(await ports.retire(name, null, signal), { name, remaining: [], snapshots: [] });
  assert.deepEqual(writes, [`stop ${name} ${id}`, `remove ${name}`]);
});

test('retirement never mutates a mismatched running or stopped sandbox', async () => {
  for (const lostAck of [true, false]) {
    const { create, ports, name, id, signal, session, writes } = setup(lostAck);
    if (lostAck) {
      await assert.rejects(create(), /lost ACK/);
      session.projectId = 'prj_other';
    } else {
      await create();
      session.id = 'sbx_98765432101234';
    }
    await assert.rejects(ports.retire(name, lostAck ? null : id, signal));
    session.status = 'stopped';
    session.stoppedAt = session.startedAt + 1;
    await assert.rejects(ports.retire(name, lostAck ? null : id, signal));
    assert.deepEqual(writes, []);
  }
});

test('an already stopped session requires stop evidence and is not stopped twice', async () => {
  const { create, ports, name, id, signal, session, writes } = setup();
  await create();
  session.status = 'stopped';
  await assert.rejects(ports.retire(name, id, signal), /stop not observed/);
  assert.deepEqual(writes, []);
  session.stoppedAt = session.startedAt + 1;
  await ports.retire(name, id, signal);
  assert.deepEqual(writes, [`remove ${name}`]);
});

test('retirement rejects snapshots left after removal', async () => {
  const { create, ports, name, id, signal, after } = setup();
  await create();
  after.snapshots.push({ id: 'snapshot' });
  await assert.rejects(ports.retire(name, id, signal), /removal not proven/);
});
