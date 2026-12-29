import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  type AssignmentCommand,
  assignmentDigest,
  canonicalDecimal,
  recoverCommand,
  type Writer,
} from '../../src/server/data-command.ts';
import * as customer from '../../src/server/data-customer.ts';
import {
  type CustomerEventV1,
  deliverLocal,
  deliverOrdered,
  deliveryDecision,
  destinationDecision,
  destinationStep,
  type Fence,
  type Lease,
  type Recipient,
  recoverUncertain,
  validEvent,
} from '../../src/worker/data-delivery.ts';

const id = (n: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`;
const at = '2026-01-01T00:00:00.000Z';
const command: AssignmentCommand = {
  version: 1,
  action: 'changeAssignment',
  key: id(1),
  customerId: id(2),
  targetId: id(3),
  membershipId: id(4),
  expectedHead: null,
  validFrom: at,
  validTo: null,
  revoke: false,
};
const event: CustomerEventV1 = {
  version: 1,
  eventId: id(5),
  workspaceId: id(6),
  customerId: id(2),
  subjectKind: 'assignment',
  aggregateId: id(3),
  aggregateRevision: 3,
  position: 2,
  type: 'access.changed',
  occurredAt: at,
  operationId: id(7),
};

test('canonical business input separates actor, workspace, stable target and revision from retry metadata', () => {
  const known = JSON.stringify([
    1,
    id(6),
    id(8),
    'changeAssignment',
    id(2),
    id(3),
    null,
    id(4),
    at,
    null,
    false,
  ]);
  const digest = createHash('sha256').update(known, 'utf8').digest('hex');
  assert.equal(assignmentDigest(id(6), id(8), command), digest);
  assert.equal(
    assignmentDigest(id(6).toUpperCase(), id(8), {
      ...command,
      key: id(9),
      validFrom: '2026-01-01T00:00:00Z',
    }),
    digest,
  );
  for (const delta of [
    { customerId: id(10) },
    { targetId: id(10) },
    { expectedHead: id(10) },
    { membershipId: id(10) },
    { validTo: '2027-01-01T00:00:00Z' },
  ])
    assert.notEqual(assignmentDigest(id(6), id(8), { ...command, ...delta }), digest);
  assert.notEqual(assignmentDigest(id(6), id(9), command), digest);
  assert.notEqual(assignmentDigest(id(9), id(8), command), digest);
  assert.equal(canonicalDecimal('-0.000'), '0');
  assert.equal(canonicalDecimal('00012345678901234567890.01000'), '12345678901234567890.01');
  for (const invalid of ['1e5', 'Infinity', 'NaN', '0.', ' 1'])
    assert.throws(() => canonicalDecimal(invalid));
});

function recovery(
  sequence: ('rollback' | 'unknown' | 'stale' | 'audit_failed' | 'committed')[],
  lookup: 'absent' | 'committed' | 'unknown' | 'unavailable' = 'absent',
) {
  let time = 100;
  const actions: string[] = [];
  const controller = new AbortController();
  const adapter = {
    signal: controller.signal,
    expires: 10000,
    now: () => time,
    async pause(ms: number) {
      assert.ok(ms >= 0 && ms <= 1000);
      time += ms;
    },
    async attempt(key: string, deadline: number) {
      assert.equal(key, command.key);
      assert.ok(deadline <= time + 30000 && deadline <= adapter.expires);
      actions.push('attempt');
      return sequence.shift() ?? ('committed' as const);
    },
    async reconcile(key: string) {
      assert.equal(key, command.key);
      actions.push('lookup');
      return lookup;
    },
  };
  return { actions, adapter, controller, run: () => recoverCommand(command.key, adapter) };
}

test('lost acknowledgment is reconciled on the writer before retry and never with a fresh key', async () => {
  for (const lookup of ['committed', 'unknown', 'unavailable', 'absent'] as const) {
    const f = recovery(['unknown'], lookup);
    assert.equal(
      await f.run(),
      lookup === 'unknown' ? 'incomplete' : lookup === 'unavailable' ? 'unavailable' : 'committed',
    );
    assert.deepEqual(
      f.actions,
      lookup === 'absent' ? ['attempt', 'lookup', 'attempt'] : ['attempt', 'lookup'],
    );
  }
});

test('stale heads and failed audits never auto-retry; attempts, deadline and cancellation are bounded', async () => {
  for (const outcome of ['stale', 'audit_failed'] as const) {
    const f = recovery([outcome]);
    assert.equal(await f.run(), outcome);
    assert.equal(f.actions.length, 1);
  }
  const f = recovery(['rollback', 'rollback', 'rollback', 'committed']);
  assert.equal(await f.run(), 'incomplete');
  assert.equal(f.actions.length, 3);
  for (const expired of [true, false]) {
    const blocked = recovery([]);
    if (expired) blocked.adapter.expires = 100;
    else blocked.controller.abort();
    assert.equal(await blocked.run(), 'incomplete');
    assert.deepEqual(blocked.actions, []);
  }
});

test('delivery accepts only the exact stored routing envelope without private fields', () => {
  assert.equal(validEvent(event, event), true);
  for (const patch of [
    { version: 2 },
    { type: 'access.granted' },
    { subjectKind: 'assessment' },
    { position: 0 },
    { aggregateRevision: 1.5 },
    { customerId: null },
    { operationId: 'invalid' },
    { occurredAt: '2026-02-30T00:00:00Z' },
    { name: 'hidden' },
    { binding: {} },
    { excerpt: 'private' },
  ]) {
    const bad = { ...event, ...patch };
    assert.equal(validEvent(bad, bad), false);
  }
  assert.equal(validEvent({ ...event, eventId: id(9) }, event), false);
});

const state = {
  position: 2,
  cursor: 1,
  lease: id(1),
  currentLease: id(1),
  until: 200,
  now: 150,
  authority: 'current' as const,
  received: false,
};
test('recipient position, lease and authority are fenced separately at the final guarded write', () => {
  assert.equal(deliveryDecision(state), 'apply');
  assert.equal(deliveryDecision({ ...state, cursor: 0 }), 'repair');
  assert.equal(deliveryDecision({ ...state, cursor: 2 }), 'duplicate');
  assert.equal(deliveryDecision({ ...state, received: true }), 'duplicate');
  assert.equal(deliveryDecision({ ...state, now: 200 }), 'fenced');
  assert.equal(deliveryDecision({ ...state, currentLease: id(2) }), 'fenced');
  assert.equal(deliveryDecision({ ...state, authority: 'unknown' }), 'pause');
  assert.equal(deliveryDecision({ ...state, authority: 'changed' }), 'suppress');
  // Once the guarded effect wins, a later revocation cannot rewrite its receipt.
  assert.equal(deliveryDecision({ ...state, received: true, authority: 'changed' }), 'duplicate');
});

test('uncertain sends require a destination observation; regrant never refreshes stale intent', () => {
  for (const eligible of [true, false]) {
    assert.equal(destinationDecision('unknown', eligible, 1), 'pause');
    assert.equal(destinationDecision('confirmed', eligible, 1), 'settle');
    assert.equal(destinationDecision('absent', eligible, 1), eligible ? 'retry' : 'suppress');
  }
  assert.equal(destinationDecision('absent', true, 3), 'blocked');
});

test('a fresh consumer recovers only bounded owner-issued reconciliation leases without a prior token', async () => {
  const deadline = Date.now() + 15000;
  const recovered: Lease = { event, recipient: 'draft-refresh', lease: id(55), until: deadline };
  const calls: unknown[][] = [];
  const writer: Writer = async (work) =>
    work({
      async query(sql: string, args: unknown[]) {
        assert.match(sql, /customer_data\.recover_uncertain\(/);
        calls.push(args);
        return { rows: [recovered] };
      },
    } as unknown as import('pg').Client);
  for (const limit of [0, 11, 1.5, Number.NaN])
    await assert.rejects(recoverUncertain(writer, 'draft-refresh', deadline, limit));
  await assert.rejects(recoverUncertain(writer, 'draft-refresh', 0));
  await assert.rejects(recoverUncertain(writer, 'other' as Recipient, deadline));
  assert.deepEqual(calls, []);
  const batch = await recoverUncertain(writer, 'draft-refresh', deadline, 1);
  assert.deepEqual(batch, [recovered]);
  assert.equal(await destinationStep(writer, batch[0], 'unknown'), 'pause');
  assert.deepEqual(calls, [['draft-refresh', new Date(deadline), 1]]);
});

test('delivery cancellation between the guarded write and COMMIT waits for rollback', async () => {
  const controller = new AbortController();
  let committed = false,
    finished = false;
  const result = await deliverLocal(
    async (work, guard?: () => void) => {
      const value = await work({
        query: async () => ({ rows: [{ result: 'applied' }] }),
      } as unknown as import('pg').Client);
      controller.abort();
      await new Promise((resolve) => setImmediate(resolve));
      try {
        guard?.();
        committed = true;
        return value;
      } finally {
        finished = true;
      }
    },
    { event, lease: id(1), recipient: 'posture-refresh', until: Date.now() + 10000 },
    controller.signal,
  );
  assert.equal(result, 'incomplete');
  assert.equal(finished, true);
  assert.equal(committed, false);
});

const accepted: CustomerEventV1 = {
  ...event,
  subjectKind: 'assessment',
  aggregateId: id(20),
  eventId: id(21),
  operationId: id(22),
  position: 3,
  aggregateRevision: 5,
  type: 'requirement.accepted',
  occurredAt: '2026-12-20T00:00:00.000Z',
};
test('DATA05 review: one event across failed audit, lost reply and same-key retry', async () => {
  const { customerDigest, reviewOutcome } = customer;
  const passage = {
    evidence: { id: id(40), revisionId: id(41) },
    generation: 2,
    locator: 'Drill log, line 4',
  };
  const common = {
    subject: {
      customerId: accepted.customerId,
      scope: { id: id(42), revisionId: id(43) },
      track: 'business',
    },
    proposal: { id: id(44), revisionId: id(45) },
    intakeStateId: id(46),
    rubricId: id(47),
    requirementCode: 'S2.recovery',
    contradicts: [],
  };
  const basis = {
    ...common,
    reviewerId: id(48),
    submitterId: id(49),
    assessmentRevisionId: id(50),
    supports: [passage],
    current: true,
    qualified: true,
    verified: true,
  };
  const review = {
    ...common,
    version: 1,
    action: 'reviewRequirement',
    expectedHead: basis.assessmentRevisionId,
    key: id(51),
    verdict: 'accept',
    rationale: 'Manual recovery verified',
    supports: [{ ...passage, disposition: 'affirmed', explanation: 'Restoration observed.' }],
  };
  const digest = (raw: unknown) => customerDigest(accepted.workspaceId, basis.reviewerId, raw);
  const original = digest(review);
  assert.match(original, /^[a-f0-9]{64}$/);
  const events: CustomerEventV1[] = [];
  const receipt = { id: id(52), operationId: accepted.operationId, resultRevisionId: id(53) };
  const receipts = new Map<string, typeof receipt>();
  let auditAvailable = false;
  let recovered: typeof receipt | undefined;
  // The adapter models a writer losing its response, not an uncommitted write.
  const submit = (raw: typeof review) =>
    recoverCommand(raw.key, {
      ...recovery([]).adapter,
      async attempt(key) {
        assert.equal(key, raw.key);
        const decision = reviewOutcome(raw, basis);
        if (decision === 'unavailable') return 'unavailable';
        if (receipts.has(key)) return digest(raw) === original ? 'committed' : 'key_reuse';
        if (decision === 'review_required') return 'stale';
        assert.equal(decision, 'accepted');
        if (!auditAvailable) return 'audit_failed';
        receipts.set(key, receipt);
        events.push(accepted);
        return 'unknown';
      },
      async reconcile(key) {
        assert.equal(key, review.key);
        recovered = receipts.get(key);
        return recovered ? 'committed' : 'unknown';
      },
    });
  assert.equal(await submit(review), 'audit_failed');
  assert.equal(receipts.size, 0);
  assert.deepEqual(events, []);
  auditAvailable = true;
  assert.equal(await submit(review), 'committed');
  assert.deepEqual(recovered, receipt);
  basis.assessmentRevisionId = receipt.resultRevisionId;
  assert.equal(await submit(structuredClone(review)), 'committed');
  assert.equal(await submit({ ...review, verdict: 'dispute' }), 'key_reuse');
  assert.equal(await submit({ ...review, key: id(54) }), 'stale');
  basis.qualified = false;
  assert.equal(await submit(review), 'unavailable');
  assert.equal(await submit({ ...review, verdict: 'dispute' }), 'unavailable');
  assert.deepEqual([...receipts], [[review.key, receipt]]);
  assert.deepEqual(events, [accepted]);
  assert.equal(validEvent(events[0], accepted), true);
  assert.equal(validEvent({ ...accepted, rationale: review.rationale }, accepted), false);
});

const recipients = ['posture-refresh', 'draft-refresh'] as const;
function job(recipient: Recipient, envelope = accepted): Lease {
  return {
    recipient,
    event: envelope,
    lease: id((recipient === 'posture-refresh' ? 100 : 200) + envelope.position),
    until: state.until,
  };
}

// Only the persistence boundary is synthetic. Exercise the worker, stream repair and
// final fence; T083/T095 verify the corresponding durable rows in separate sessions.
function reviewStream(history: CustomerEventV1[] = [accepted], initial = 2) {
  const cursor = new Map<Recipient, number>();
  const receipts: [Recipient, number, 'applied' | 'suppressed'][] = [];
  const effects: [Recipient, string][] = [];
  const binding = { authority: 'current' as Fence['authority'], loseAck: false };
  const writer: Writer = async (work) => {
    const result = await work({
      async query(_sql: string, args: [string, string, Recipient, string, CustomerEventV1]) {
        const [workspace, eventId, recipient, lease, payload] = args;
        const stored = history.find((row) => row.eventId === eventId);
        if (!stored || workspace !== stored.workspaceId || !validEvent(payload, stored))
          return { rows: [{ result: 'refused' }] };
        const { position } = stored;
        const outcome = deliveryDecision({
          ...state,
          position,
          cursor: cursor.get(recipient) ?? initial,
          lease,
          currentLease: job(recipient, stored).lease,
          // Earlier assessment revisions are superseded but still occupy stream positions.
          authority: position < accepted.position ? 'changed' : binding.authority,
        });
        if (outcome !== 'apply' && outcome !== 'suppress') return { rows: [{ result: outcome }] };
        const result = outcome === 'apply' ? 'applied' : 'suppressed';
        receipts.push([recipient, position, result]);
        cursor.set(recipient, position);
        if (result === 'applied') effects.push([recipient, eventId]);
        return { rows: [{ result }] };
      },
    } as unknown as import('pg').Client);
    if (binding.loseAck) throw Error('lost after recipient commit');
    return result;
  };
  return { writer, binding, cursor, effects, receipts };
}

test('the stored outbox rejects a structurally valid tampered lease event', async () => {
  const { writer, effects, receipts } = reviewStream();
  const changed = { ...accepted, operationId: id(95) };
  assert.equal(validEvent(changed), true);
  assert.equal(validEvent(changed, accepted), false);
  assert.equal(await deliverLocal(writer, job('posture-refresh', changed)), 'refused');
  assert.deepEqual(effects, []);
  assert.deepEqual(receipts, []);
});

for (const eligible of [0, 1, 2]) {
  test(`review: ${eligible} eligible recipients, one terminal receipt each despite loss and regrant`, async () => {
    const { writer, binding, effects, receipts } = reviewStream();
    for (const [i, recipient] of recipients.entries()) {
      if (i === eligible) binding.authority = 'changed';
      binding.loseAck = true;
      assert.equal(await deliverLocal(writer, job(recipient)), 'incomplete');
      binding.loseAck = false;
      assert.equal(await deliverLocal(writer, job(recipient)), 'duplicate');
    }
    // Even a later positive policy answer cannot replace either terminal outcome.
    binding.authority = 'current';
    for (const recipient of recipients)
      assert.equal(await deliverOrdered(writer, job(recipient), []), 'duplicate');
    assert.deepEqual(receipts, [
      ['posture-refresh', 3, eligible >= 1 ? 'applied' : 'suppressed'],
      ['draft-refresh', 3, eligible === 2 ? 'applied' : 'suppressed'],
    ]);
    assert.deepEqual(
      effects,
      recipients.slice(0, eligible).map((r) => [r, accepted.eventId]),
    );
  });
}

test('review: repair reversed history in order; a missing position pauses only its recipient', async () => {
  const issued: CustomerEventV1 = {
    ...accepted,
    type: 'assessment.issued',
    eventId: id(31),
    operationId: id(32),
    position: 1,
    aggregateRevision: 1,
  };
  const disputed: CustomerEventV1 = {
    ...issued,
    type: 'requirement.disputed',
    eventId: id(33),
    operationId: id(34),
    position: 2,
    aggregateRevision: 3,
  };
  const { writer, binding, cursor, receipts, effects } = reviewStream(
    [issued, disputed, accepted],
    0,
  );
  const [posture, draft] = recipients;
  assert.equal(
    await deliverOrdered(writer, job(posture), [job(posture, disputed), job(draft, issued)]),
    'pause',
  );
  assert.equal(cursor.size, 0);
  assert.deepEqual(receipts, []);
  const repair = (r: Recipient) =>
    deliverOrdered(writer, job(r), [job(r, disputed), job(r, issued)]);
  binding.authority = 'unknown';
  assert.equal(await repair(posture), 'pause');
  assert.deepEqual(receipts, []);
  binding.authority = 'current';
  assert.equal(await repair(draft), 'applied');
  // Withdrawal wins before replay of the paused recipient, including gap recovery.
  binding.authority = 'changed';
  assert.equal(await repair(posture), 'suppressed');
  assert.equal(await deliverLocal(writer, job(posture, disputed)), 'duplicate');
  assert.deepEqual(receipts, [
    [draft, 1, 'suppressed'],
    [draft, 2, 'suppressed'],
    [draft, 3, 'applied'],
    [posture, 1, 'suppressed'],
    [posture, 2, 'suppressed'],
    [posture, 3, 'suppressed'],
  ]);
  assert.deepEqual(effects, [[draft, accepted.eventId]]);
});

test('review: an unknown destination cannot redispatch or advance either stream', async () => {
  const { writer, cursor, effects, receipts } = reviewStream();
  for (const recipient of recipients) {
    assert.equal(await destinationStep(writer, job(recipient), 'unknown'), 'pause');
    assert.equal(destinationDecision('unknown', false, 2), 'pause');
    assert.equal(destinationDecision('confirmed', false, 2), 'settle');
    assert.equal(destinationDecision('absent', false, 2), 'suppress');
  }
  assert.equal(cursor.size, 0);
  assert.deepEqual(receipts, []);
  assert.deepEqual(effects, []);
});
