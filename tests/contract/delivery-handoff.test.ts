import assert from 'node:assert/strict';
import test from 'node:test';
import { handoffGap } from '../../src/server/delivery-handoff.ts';

const id = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const when = '2026-12-01T10:00:00Z';
const operator = {
  revisionId: id(2),
  teamId: id(3),
  role: 'operator',
  validFrom: when,
  validTo: null,
};
const exercise = {
  type: 'handoff',
  scopeRevisionId: id(1),
  deliveryMode: 'co-built',
  deliveryLeadId: id(4),
  operatorId: id(2),
  acceptanceTest: 'Reconcile approvals after restoration',
  deliveryState: 'complete',
  acceptedAt: when,
  acceptedBy: id(2),
  exerciseKind: 'recovery',
  performerId: id(2),
  exercisedAt: when,
  result: 'passed',
  fdeIntervention: false,
  riskNotes: null,
  nextReviewAt: null,
  proof: { evidenceRevisionId: id(5), locator: 'Recovery exercise' },
};
const facts = {
  operator,
  deliveryMode: 'co-built' as const,
  deliveryLead: exercise.deliveryLeadId,
  leadIdentity: id(81),
  operatorIdentity: id(82),
  team: id(3),
  scope: id(1),
  test: exercise.acceptanceTest,
  baseline: id(6),
  acceptedBaseline: id(6),
  runbook: id(7),
  support: id(8),
  accessVerified: true,
  evidence: id(5),
  controlsVerified: true,
  track: 'business' as const,
  drill: {
    source: id(5),
    repeatedChange: true,
    interruption: true,
    denial: true,
    restored: true,
    assistance: 0,
    reconciliation: true,
    manualFallback: true,
  },
  risksReviewed: true,
  operatorAcknowledged: true,
  owner: id(9),
  exceptions: [],
  asOf: '2026-12-02T10:00:00Z',
};
test('independent evidence makes a handoff reviewable without advancing it', () => {
  assert.equal(handoffGap(exercise, facts), null);
  const same = { ...exercise, deliveryLeadId: exercise.operatorId };
  assert.equal(handoffGap(same, facts), 'independent demonstration');
  const customer = { ...same, deliveryMode: 'customer-led' };
  assert.equal(handoffGap(customer, facts), 'independent demonstration');
  assert.equal(
    handoffGap(exercise, { ...facts, leadIdentity: facts.operatorIdentity }),
    'independent demonstration',
  );
  assert.equal(
    handoffGap(customer, {
      ...facts,
      deliveryMode: 'customer-led',
      deliveryLead: exercise.operatorId,
      leadIdentity: facts.operatorIdentity,
    }),
    null,
  );
  for (const patch of [{ performerId: id(4) }, { fdeIntervention: true }, { result: 'failed' }]) {
    assert.equal(handoffGap({ ...exercise, ...patch }, facts), 'independent demonstration');
  }
  assert.equal(handoffGap(exercise, { ...facts, owner: null }), 'follow-up owner');
  assert.equal(handoffGap(exercise, { ...facts, evidence: null }), 'current evidence');
  assert.equal(
    handoffGap(exercise, { ...facts, operator: { ...operator, validTo: '2026-12-01T12:00:00Z' } }),
    'current operator',
  );
});
test('exceptions cannot excuse failed recovery or silently outlive authority', () => {
  const exception = {
    authority: id(10),
    scope: id(1),
    residual: 'Monitor queue depth',
    expires: '2026-12-03T12:00:00Z',
    blocking: false,
  };
  assert.equal(handoffGap(exercise, { ...facts, exceptions: [exception] }), null);
  for (const patch of [{ blocking: true }, { scope: id(12) }, { expires: when }]) {
    assert.equal(
      handoffGap(exercise, { ...facts, exceptions: [{ ...exception, ...patch }] }),
      'exception',
    );
  }
});

test('transfer needs a separately verified demonstration, exact head and a current contact', async () => {
  const { advanceHandoff } = await import('../../src/server/delivery-handoff.ts');
  const binding = {
    workspace: id(11),
    customer: id(12),
    workload: id(13),
    engagement: id(14),
    epoch: 1,
  };
  const actor = id(15);
  const grant = {
    ...binding,
    actor,
    role: 'User',
    active: true,
    assigned: true,
    from: 1,
    until: Date.parse(facts.asOf) + 10000,
    actions: ['demonstrate', 'verify', 'accept', 'transfer'],
    audiences: ['delivery'],
  } as const;
  const initial = {
    ...binding,
    head: id(20),
    stage: 'proposed',
    operator: operator.revisionId,
    deliveryMode: facts.deliveryMode,
    deliveryLead: facts.deliveryLead,
    scope: facts.scope,
    team: facts.team,
    acceptanceTest: facts.test,
    track: facts.track,
    recorder: actor,
    receiver: id(17),
    reviewer: id(16),
    transferLead: actor,
    acceptedBy: null,
    baseline: facts.baseline,
    zone: 'Europe/Madrid',
    proof: null,
    demonstrator: null,
    verifier: null,
  } as const;
  const transition = (
    state: Parameters<typeof advanceHandoff>[1],
    action: 'demonstrate' | 'verify' | 'accept' | 'transfer',
    who = actor,
    expected = state.head,
  ) =>
    advanceHandoff(
      { ...grant, actor: who },
      state,
      action,
      expected,
      exercise,
      facts,
      Date.parse(facts.asOf),
      id(91),
    );
  assert.equal(transition(initial, 'transfer').status, 'conflict');
  assert.equal(transition(initial, 'demonstrate', id(18)).status, 'unavailable');
  assert.equal(
    advanceHandoff(
      grant,
      initial,
      'demonstrate',
      initial.head,
      exercise,
      facts,
      grant.until,
      id(91),
    ).status,
    'unavailable',
  );
  assert.equal(
    transition({ ...initial, reviewer: initial.receiver }, 'demonstrate').status,
    'unavailable',
  );
  assert.equal(
    transition({ ...initial, reviewer: initial.recorder }, 'demonstrate').status,
    'unavailable',
  );
  assert.equal(
    transition({ ...initial, verifier: initial.reviewer }, 'demonstrate').status,
    'conflict',
  );
  const shown = transition(initial, 'demonstrate');
  assert.ok(shown.status === 'apply');
  assert.equal(transition(shown.state, 'verify', actor).status, 'unavailable');
  assert.equal(transition(shown.state, 'verify', id(22)).status, 'unavailable');
  const verified = transition(shown.state, 'verify', id(16));
  assert.ok(verified.status === 'apply');
  assert.equal(transition(verified.state, 'accept', id(17), initial.head).status, 'conflict');
  assert.equal(transition(verified.state, 'accept', actor).status, 'unavailable');
  assert.equal(transition(verified.state, 'accept', id(16)).status, 'unavailable');
  assert.equal(
    transition({ ...verified.state, scope: id(42) }, 'accept', id(17)).status,
    'conflict',
  );
  assert.equal(
    transition({ ...verified.state, receiver: actor }, 'accept', actor).status,
    'unavailable',
  );
  assert.equal(
    transition({ ...verified.state, receiver: initial.reviewer }, 'accept', initial.reviewer)
      .status,
    'unavailable',
  );
  const accepted = transition(verified.state, 'accept', id(17));
  assert.ok(accepted.status === 'apply');
  assert.equal(transition(accepted.state, 'transfer', id(17)).status, 'unavailable');
  assert.equal(transition({ ...accepted.state, acceptedBy: null }, 'transfer').status, 'conflict');
  assert.equal(
    transition({ ...accepted.state, receiver: actor, acceptedBy: actor }, 'transfer').status,
    'unavailable',
  );
  const done = transition(accepted.state, 'transfer');
  assert.ok(done.status === 'apply');
  assert.deepEqual(done.dates, ['2027-01-01', '2027-03-02']);
  const { prepareDeliveryReview } = await import('../../src/server/delivery-command.ts');
  const context = {
    ...binding,
    actor,
    action: 'transfer',
    audience: 'delivery',
    chat: id(90),
  } as const;
  const now = Date.parse(facts.asOf);
  const review = prepareDeliveryReview(grant, context, done, now);
  assert.ok(review);
  const answer = { action: 'confirm', token: review.preview.token };
  assert.deepEqual(done.command.dates, done.dates);
  assert.equal(done.command.evidence, facts.evidence);
  assert.equal(done.command.exercisedAt, when);
  const reassigned = advanceHandoff(
    grant,
    accepted.state,
    'transfer',
    accepted.state.head,
    exercise,
    { ...facts, owner: id(92) },
    now,
    id(91),
  );
  assert.ok(reassigned.status === 'apply');
  assert.equal(review.consume(grant, context, answer, reassigned, now), 'unavailable');
  const locked = transition(accepted.state, 'transfer');
  assert.ok(locked.status === 'apply');
  assert.equal(review.consume(grant, context, answer, locked, now), 'confirmed');
  assert.equal(review.consume(grant, context, answer, locked, now), 'unavailable');
  assert.equal(transition(done.state, 'transfer').status, 'conflict');
  assert.equal(
    advanceHandoff(
      grant,
      accepted.state,
      'transfer',
      accepted.state.head,
      exercise,
      {
        ...facts,
        owner: null,
      },
      Date.parse(facts.asOf),
      id(91),
    ).status,
    'gap',
  );
  assert.equal(
    advanceHandoff(
      grant,
      accepted.state,
      'transfer',
      accepted.state.head,
      exercise,
      {
        ...facts,
        evidence: null,
      },
      Date.parse(facts.asOf),
      id(91),
    ).status,
    'gap',
  );
});

test('business fallback and engineering rollback require independent, current proof', () => {
  for (const change of [
    { repeatedChange: false },
    { interruption: false },
    { restored: false },
    { denial: false },
    { assistance: 1 },
    { manualFallback: false },
    { reconciliation: false },
    { source: id(31) },
  ]) {
    assert.equal(
      handoffGap(exercise, { ...facts, drill: { ...facts.drill, ...change } }),
      'recovery drill',
    );
  }
  const release = { ...exercise, acceptanceTest: 'Restore the last stable release' };
  const engineering = { ...facts, test: release.acceptanceTest, track: 'engineering' as const };
  assert.equal(handoffGap(release, engineering), 'recovery drill');
  const drill = { ...facts.drill, rollback: true };
  assert.equal(handoffGap(release, { ...engineering, drill }), null);
  assert.equal(
    handoffGap({ ...release, fdeIntervention: true }, { ...engineering, drill }),
    'independent demonstration',
  );
});

test('only completed recovery accepted by its operator after the drill counts at review time', () => {
  for (const patch of [
    { deliveryState: 'active' },
    { exerciseKind: 'change' },
    { acceptedAt: null, acceptedBy: null },
    { acceptedBy: exercise.deliveryLeadId },
    { acceptedAt: '2026-12-01T09:59:59Z' },
    { acceptedAt: '2026-12-02T10:00:01Z' },
  ]) {
    assert.equal(handoffGap({ ...exercise, ...patch }, facts), 'independent demonstration');
  }
  assert.equal(handoffGap({ ...exercise, acceptedAt: facts.asOf }, facts), null);
});

test('the receiving operator must reconcile the offline approval and restore the original release', async () => {
  const { receivingDrill } = await import('../integration/data-fixtures.ts');
  for (const track of ['engineering', 'business'] as const) {
    const pair = { operator: id(2), workloadId: id(3) };
    assert.equal(receivingDrill(track, pair, id(4)), null);
    assert.equal(receivingDrill(track, pair, pair.operator, { assisted: true }), null);
    assert.equal(receivingDrill(track, pair, pair.operator, { restore: false }), null);
    assert.equal(receivingDrill(track, pair, pair.operator, { interrupt: false }), null);
    const observed = receivingDrill(track, pair, pair.operator);
    assert.ok(observed);
    assert.equal(observed.performerId, pair.operator);
    assert.equal(observed.workloadId, pair.workloadId);
    assert.equal(observed.denied, 1);
    assert.equal(observed.changes, 2);
    assert.equal(observed.recovered, 1);
    assert.equal(observed.duplicates, 0);
  }
  assert.equal(
    receivingDrill('business', { operator: id(2), workloadId: id(3) }, id(2), { reconcile: false }),
    null,
  );
});
