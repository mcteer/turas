import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { deliverReference, type Inbox } from '../factory-workflow.ts';
import { initializeRecords, openRecords } from '../records.ts';

function fixture(t: TestContext) {
  const d = mkdtempSync(join(realpathSync(tmpdir()), 'report-'));
  t.after(() => rmSync(d, { force: true, recursive: true }));
  const files = [join(d, 'db'), join(d, 'pin')] as const;
  initializeRecords(...files);
  const job = {
    cycle: 'a'.repeat(64),
    owner: 'b'.repeat(64),
    destination: 'c'.repeat(64),
    deployment: 'd'.repeat(64),
    observation: 'e'.repeat(64),
    audience: 'f'.repeat(64),
    deadline: 5000,
  };
  const sends: string[] = [];
  const port: Inbox = {
    limits: { cycle: job.cycle, deadline: 5000, calls: 2, cost: 2, perDispatch: 1 },
    records: openRecords(...files),
    now: () => 100,
    active: () => true,
    async dispatch(key) {
      sends.push(key);
      throw Error('ack lost');
    },
    async lookup(key) {
      return sends.length ? { key, count: sends.length, receipt: '1'.repeat(64) } : null;
    },
    async backoff() {},
  };
  return { job, port, sends };
}
test('lost acknowledgement resumes by lookup across competing receivers', async (t) => {
  const { job, port, sends } = fixture(t);
  assert.equal(await deliverReference(job, port), 'uncertain');
  const results = await Promise.all([deliverReference(job, port), deliverReference(job, port)]);
  assert(results.includes('confirmed'));
  assert.equal(sends.length, 1);
  assert.equal(await deliverReference({ ...job, owner: job.destination }, port), 'hold');
});
test('revocation, exhausted shared limits, cancellation and conflicting receipt stop delivery', async (t) => {
  const { job, port, sends } = fixture(t);
  assert.equal(await deliverReference(job, { ...port, active: () => false }), 'hold');
  assert.equal(await deliverReference(job, port, AbortSignal.abort()), 'hold');
  assert.equal(sends.length, 0);
  await deliverReference(job, port);
  assert.equal(
    await deliverReference(job, {
      ...port,
      lookup: async () => ({ key: job.cycle, count: 2, receipt: job.owner }),
    }),
    'hold',
  );
  assert.equal(await deliverReference(job, { ...port, now: () => 5000 }), 'hold');
  assert.equal(sends.length, 1);
});
test('unknown state never retries, fenced absence permits just one retry with fresh authority', async (t) => {
  const { job, port, sends } = fixture(t);
  await deliverReference(job, port);
  port.lookup = async () => null;
  assert.equal(await deliverReference(job, port), 'uncertain');
  port.lookup = async (key) => ({ key, count: 0, fence: job.owner });
  assert.equal(await deliverReference(job, port), 'uncertain');
  assert.equal(await deliverReference(job, port), 'hold');
  assert.equal(sends.length, 2);
  assert.equal(sends[0], sends[1]);
  port.lookup = async (key) => ({ key, count: 1, receipt: '1'.repeat(64) });
  assert.equal(await deliverReference(job, port), 'confirmed');
  assert.equal(port.records.effect(job.cycle, 'retry')?.state, 'confirmed');
});

test('unknown delivery is escalated, and reauthorization after backoff prevents a resend', async (t) => {
  const { job, port, sends } = fixture(t);
  assert.equal(await deliverReference(job, port), 'uncertain');
  assert.equal(port.records.effect(job.cycle, 'escalation')?.state, 'confirmed');
  port.lookup = async (key) => ({ key, count: 0, fence: job.owner });
  port.backoff = async () => {
    port.records.withdraw(job.cycle);
  };
  assert.equal(await deliverReference(job, port), 'hold');
  assert.equal(sends.length, 1);
});
