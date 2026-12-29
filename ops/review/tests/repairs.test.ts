import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { runRepair } from '../main.ts';
import { type Candidate, candidateId, initializeRecords, openRecords } from '../records.ts';
import type { RepairAuthority, RepairStep, RoutineRepair } from '../repairs.ts';

const digest = (s: string) => createHash('sha256').update(s).digest('hex');
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'routine-repair-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = [join(dir, 'ledger'), join(dir, 'pin')] as const;
  initializeRecords(...paths);
  const records = () => openRecords(...paths);
  const pin: RepairAuthority = {
    repository: 1504831682,
    head: 'a'.repeat(40),
    base: 'b'.repeat(40),
    finding: digest('finding'),
    grant: digest('grant'),
    writer: 'coding-agent',
    actor: 21,
    installation: 99,
    kind: 'private',
    verified: true,
    linked: false,
    chat: false,
    publication: false,
    safeMetadata: false,
    quarantined: true,
    exclusive: true,
    privateHandoff: 'operator',
    expires: 100,
  };
  const job = {
    subject: digest('subject'),
    attempt: digest('attempt'),
    reference: digest('reference'),
  };
  const policy = {
    ...job,
    head: pin.head,
    base: pin.base,
    grant: pin.grant,
    finding: pin.finding,
    policy: digest('policy'),
    owners: [pin.actor],
    reviewer: 31,
    limit: 2,
    routine: true,
    failed: true,
  };
  const calls: RepairStep[] = [];
  const receipts = new Map<string, Record<string, unknown>>();
  const live = { lose: '', failures: 0, missing: false, now: 10 };
  const routine: RoutineRepair = {
    current: async () => structuredClone(policy),
    async dispatch(step, signal) {
      signal.throwIfAborted();
      calls.push(structuredClone(step));
      const { operation, actor, stage } = step;
      const result: Record<string, unknown> = { operation, actor };
      if (stage === 'correct')
        Object.assign(result, {
          head: digest(operation).slice(0, 40),
          candidate: {
            repository: 'mcteer/turas',
            pr: 9,
            head: digest(operation).slice(0, 40),
            base: pin.base,
            tree: digest(`tree:${operation}`).slice(0, 40),
            inventory: digest(`inventory:${operation}`),
            projection: digest(`projection:${operation}`),
            policy: policy.policy,
            generation: calls.length,
          },
          diff: digest(`diff:${operation}`),
          regression: digest(`test:${operation}`),
          generator: 'model-a',
          isolated: true,
          approvedDiff: true,
        });
      if (stage === 'verify')
        Object.assign(result, {
          head: step.head,
          subject: step.subject,
          regression: step.regression,
          attempt: digest(`attempt:${operation}`),
          reference: digest(`verdict:${operation}`),
          judge: 'model-b',
          independent: true,
          retryable: live.failures > 0,
          ci: live.failures-- > 0 ? 'failed' : 'passed',
          deepsec: 'passed',
          prompts: 'passed',
        });
      receipts.set(operation, result);
      if (live.lose === stage) throw Error('acknowledgement lost');
    },
    async readback(step) {
      return live.missing ? null : structuredClone(receipts.get(step.operation) ?? null);
    },
  };
  const host = () => ({
    records: records(),
    now: () => live.now,
    current: async () => structuredClone(pin),
    history: async () => [],
    routine,
  });
  const run = (cancel?: AbortSignal) => runRepair(structuredClone(pin), host(), cancel);
  return { pin, job, policy, calls, receipts, live, routine, records, run, host };
}

test('a routine private failure reaches exactly one owner then an independent verifier; replay has no effects', async (t) => {
  const f = fixture(t);
  assert.equal(await f.run(), 'rechecked');
  assert.equal(await f.run(), 'rechecked');
  assert.deepEqual(
    f.calls.map((s) => [s.stage, s.actor]),
    [
      ['route', 21],
      ['correct', 21],
      ['verify', 31],
    ],
  );
  assert.deepEqual(Object.keys(f.calls[0]).sort(), [
    'actor',
    'attempt',
    'head',
    'operation',
    'reference',
    'stage',
    'subject',
  ]);
  const slot = `repair.${f.job.attempt}.${f.job.reference}`;
  assert.equal(f.records().effect(f.job.subject, slot)?.receipt, slot);
  assert.equal(f.records().effect(f.job.subject, 'release'), undefined);
});

test('a fresh failed CI attempt is repaired from the last correction, not from the original head', async (t) => {
  const f = fixture(t);
  f.live.failures = 1;
  assert.equal(await f.run(), 'rechecked');
  assert.deepEqual(
    f.calls.map((s) => s.stage),
    ['route', 'correct', 'verify', 'correct', 'verify'],
  );
  assert.equal(f.calls[3].head, f.calls[2].head);
  assert.notEqual(f.calls[3].head, f.pin.head);
  assert.equal(f.calls[3].attempt, f.receipts.get(f.calls[2].operation)?.attempt);
  assert.equal(f.calls[3].reference, f.receipts.get(f.calls[2].operation)?.reference);
  assert.notEqual(f.calls[3].subject, f.job.subject);
  assert.equal(f.calls[3].subject, f.receipts.get(f.calls[2].operation)?.subject);
  assert.equal(f.calls[2].subject, f.calls[3].subject);
  const candidate = f.receipts.get(f.calls[1].operation)?.candidate as Candidate;
  assert.equal(f.calls[3].subject, candidateId(candidate));
  assert.notEqual(f.calls[4].subject, f.calls[3].subject);
});

test('exhaustion survives restart and raising the grant budget cannot create more sends', async (t) => {
  const f = fixture(t);
  f.live.failures = 10;
  f.policy.limit = 1;
  assert.equal(await f.run(), 'exhausted');
  assert.equal(await f.run(), 'exhausted');
  f.policy.limit = 2;
  assert.equal(await f.run(), 'blocked');
  // A new event for the failed correction is not a fresh finding or budget.
  const failed = f.receipts.get(f.calls[2].operation);
  assert.ok(failed);
  f.pin.head = f.calls[2].head;
  Object.assign(f.policy, {
    head: f.pin.head,
    subject: failed.subject,
    attempt: failed.attempt,
    reference: failed.reference,
    limit: 1,
  });
  assert.equal(await f.run(), 'blocked');
  f.pin.actor = 22;
  f.policy.owners = [22];
  f.pin.grant = f.policy.grant = digest('new-grant');
  assert.equal(await f.run(), 'blocked');
  assert.equal(f.calls.length, 3);
});
for (const stage of ['route', 'correct', 'verify'])
  test(`interrupted ${stage} requires exact readback before continuing`, async (t) => {
    const f = fixture(t);
    f.live.lose = stage;
    assert.equal(await f.run(), 'uncertain');
    const previous = f.calls.length;
    f.live.lose = '';
    f.live.missing = true;
    assert.notEqual(await f.run(), 'rechecked');
    assert.equal(f.calls.length, previous);
    f.live.missing = false;
    const last = f.calls[previous - 1],
      receipt = f.receipts.get(last.operation);
    assert.ok(receipt);
    receipt.actor = 500;
    assert.notEqual(await f.run(), 'rechecked');
    assert.equal(f.calls.length, previous);
    receipt.actor = last.actor;
    if (stage === 'correct') {
      const candidate = receipt.candidate as Candidate;
      receipt.candidate = { ...candidate, head: f.pin.head };
      assert.equal(await f.run(), 'blocked');
      assert.equal(f.calls.length, previous);
      receipt.candidate = candidate;
    }
    assert.equal(await f.run(), 'rechecked');
    assert.equal(f.calls.length, 3);
  });

test('reject ambiguous assignment, self-review, non-routine, uncertain or stale failure and unbounded attempts before routing', async (t) => {
  for (const patch of [
    { owners: [] },
    { owners: [21, 22] },
    { owners: [22] },
    { reviewer: 21 },
    { failed: false },
    { routine: false },
    { limit: 0 },
    { limit: 500 },
    { head: 'd'.repeat(40) },
    { grant: digest('foreign') },
    { details: 'untrusted' },
  ]) {
    const f = fixture(t);
    Object.assign(f.policy, patch);
    assert.equal(await f.run(), 'blocked');
    assert.deepEqual(f.calls, []);
  }
});

test('invalid, reused, non-independent and withdrawn evidence cannot authorize another attempt or pass', async (t) => {
  for (const patch of [
    { independent: false },
    { judge: 'model-a' },
    { actor: 21 },
    { subject: digest('subject') },
    { subject: digest('foreign-candidate') },
    { attempt: digest('attempt') },
    { head: 'a'.repeat(40) },
    { deepsec: 'failed' },
    { prompts: 'unknown' },
    { regression: digest('foreign') },
    { ci: 'pending' },
    { release: true },
  ]) {
    const f = fixture(t);
    f.live.lose = 'verify';
    assert.equal(await f.run(), 'uncertain');
    const receipt = f.receipts.get(f.calls[2].operation);
    assert.ok(receipt);
    Object.assign(receipt, patch);
    assert.equal(await f.run(), 'blocked');
    assert.equal(f.calls.length, 3);
  }
  const f = fixture(t);
  assert.equal(await f.run(), 'rechecked');
  f.records().withdraw(String(f.receipts.get(f.calls[1].operation)?.regression));
  assert.equal(await f.run(), 'blocked');
});

test('confirmed private handoff reuses the existing main.ts slot and does not notify twice', async (t) => {
  const f = fixture(t);
  f.pin.privateHandoff = f.job;
  assert.equal(await f.run(), 'blocked');
  const slot = `repair.${f.job.attempt}.${f.job.reference}`;
  const db = f.records();
  db.reserve(f.job.subject, slot, 0);
  db.confirm(f.job.subject, slot, slot, 0, (r) => r === slot);
  assert.equal(await f.run(), 'rechecked');
  assert.deepEqual(
    f.calls.map((s) => s.stage),
    ['correct', 'verify'],
  );
});

test('concurrent workers share one durable reservation; revocation while reading prevents correction', async (t) => {
  const f = fixture(t);
  await Promise.all([f.run(), f.run()]);
  assert.equal(await f.run(), 'rechecked');
  assert.equal(f.calls.length, 3);
  const g = fixture(t);
  const read = g.routine.readback;
  g.routine.readback = async (step, signal) => {
    const result = await read(step, signal);
    g.records().withdraw(g.pin.grant);
    return result;
  };
  assert.notEqual(await g.run(), 'rechecked');
  assert.equal(g.calls.length, 1);
});

test('a denied assignment cannot permanently claim ownership', async (t) => {
  const f = fixture(t);
  f.policy.owners = [];
  assert.equal(await f.run(), 'blocked');
  f.pin.actor = 22;
  f.policy.owners = [22];
  assert.equal(await f.run(), 'rechecked');
});

test('a failed verification without an explicit routine retry decision cannot advance', async (t) => {
  const f = fixture(t);
  f.live.lose = 'verify';
  f.live.failures = 1;
  assert.equal(await f.run(), 'uncertain');
  const result = f.receipts.get(f.calls[2].operation);
  assert.ok(result);
  delete result.retryable;
  f.live.lose = '';
  assert.equal(await f.run(), 'blocked');
  assert.equal(f.calls.length, 3);
});

test('delivery repair shares the original cycle ceiling with report delivery across restart', async (t) => {
  const { repairCycle, deliverReference } = await import('../factory-workflow.ts');
  const f = fixture(t);
  f.pin.expires = 60000;
  const limits = { cycle: digest('pilot'), deadline: 50000, calls: 3, cost: 6, perDispatch: 2 };
  const run = () => repairCycle(f.pin, limits, f.host());
  f.live.lose = 'correct';
  assert.equal(await run(), 'uncertain');
  f.live.lose = '';
  assert.equal(
    await repairCycle(f.pin, { ...limits, cycle: digest('replacement') }, f.host()),
    'blocked',
  );
  assert.equal(await run(), 'rechecked');
  assert.equal(await run(), 'rechecked');
  assert.equal(f.calls.length, 3);
  const input = {
    cycle: limits.cycle,
    deadline: limits.deadline,
    owner: digest('owner'),
    destination: digest('destination'),
    deployment: digest('deployment'),
    observation: digest('observation'),
    audience: digest('audience'),
  };
  let sent = false;
  const port = {
    records: f.records(),
    now: () => 10,
    active: () => true,
    limits,
    dispatch: async () => {
      sent = true;
    },
    lookup: async () => null,
    backoff: async () => {},
  };
  assert.equal(await deliverReference(input, port), 'hold');
  assert.equal(
    await deliverReference(input, { ...port, limits: { ...limits, calls: 6, cost: 12 } }),
    'hold',
  );
  assert(!sent);
});
test('repair stops on revoked, expired or insufficient authority before another dispatch', async (t) => {
  const { repairCycle } = await import('../factory-workflow.ts');
  for (const change of [
    { deadline: 10 },
    { calls: 0 },
    { cost: 1 },
    { calls: NaN },
    { perDispatch: 0 },
  ]) {
    const f = fixture(t);
    const limits = {
      cycle: digest('pilot'),
      deadline: 90,
      calls: 3,
      cost: 6,
      perDispatch: 2,
      ...change,
    };
    await repairCycle(f.pin, limits, f.host());
    assert.deepEqual(f.calls, []);
  }
  const f = fixture(t);
  const limits = { cycle: digest('pilot'), deadline: 90, calls: 3, cost: 6, perDispatch: 2 };
  f.records().withdraw(limits.cycle);
  await repairCycle(f.pin, limits, f.host());
  assert.deepEqual(f.calls, []);
});
