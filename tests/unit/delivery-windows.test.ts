import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewDates, windowState } from '../../src/server/delivery-windows.ts';

test('two calendar offsets survive DST, leap years and changes in coverage', () => {
  assert.deepEqual(reviewDates('2027-01-01T10:00:00Z', 'Europe/Madrid'), [
    '2027-01-31',
    '2027-04-01',
  ]);
  assert.deepEqual(reviewDates('2024-01-31T02:00:00Z', 'America/New_York'), [
    '2024-02-29',
    '2024-04-29',
  ]);
  assert.throws(() => reviewDates('2026-02-29T10:00:00Z', 'UTC'));
  assert.throws(() => reviewDates('2026-12-01T10:00:00Z', 'Not/AZone'));
});
test('superseding a transfer keeps obligations already due including exact ties', () => {
  const day = '2027-01-31';
  assert.equal(windowState(day, '2027-01-30', null, false), 'scheduled');
  assert.equal(windowState(day, day, day, false), 'due');
  assert.equal(windowState(day, '2027-02-15', '2027-02-15', false), 'overdue');
  assert.equal(windowState(day, '2027-02-15', '2027-02-15', true), 'reviewed');
  assert.equal(windowState('2027-04-01', '2027-04-03', '2027-02-15', false), 'superseded');
});

test('after skipped dates both due windows stay eligible and assistance needs correction', async () => {
  const { evaluateOutcome, eligibleOutcomes } = await import(
    '../../src/server/delivery-windows.ts'
  );
  const dates = reviewDates('2027-01-01T10:00:00Z', 'Europe/Madrid');
  const observations = {
    usage: 3,
    quality: 98,
    minutes: 20,
    costCents: 520,
    independent: true,
    fallback: false,
    assistance: 0,
  };
  const threshold = { usage: 2, quality: 95, minutes: 30, costCents: 600 };
  assert.equal(evaluateOutcome(threshold, observations), 'independent');
  for (const patch of [
    { assistance: 1 },
    { usage: 0 },
    { quality: 92 },
    { minutes: 35 },
    { costCents: 800 },
    { independent: false },
    { fallback: true },
  ])
    assert.equal(evaluateOutcome(threshold, { ...observations, ...patch }), 'corrective');
  assert.equal(evaluateOutcome(threshold, { ...observations, minutes: -1 }), 'unknown');
  assert.equal(evaluateOutcome(threshold, null), 'unknown');
  const windows = dates.map((due, i) => ({
    due,
    replaced: null,
    reviewed: i === 0,
    outcome: i === 0 ? ('independent' as const) : null,
  }));
  assert.deepEqual(eligibleOutcomes(windows, '2027-01-30'), {
    eligible: 0,
    independent: 0,
    overdue: 0,
  });
  assert.deepEqual(eligibleOutcomes(windows, '2027-04-02'), {
    eligible: 2,
    independent: 1,
    overdue: 1,
  });
  assert.deepEqual(
    eligibleOutcomes(
      windows.map((w) => ({ ...w, replaced: '2027-02-15' })),
      '2027-04-02',
    ),
    { eligible: 1, independent: 1, overdue: 0 },
  );
});

test('an overdue window needs current proof, accountable corrective work and an exact decision head', async () => {
  const { windowDecision } = await import('../../src/server/delivery-windows.ts');
  const key = (n: number) => 'aaaa0000-0000-4000-8000-' + String(n).padStart(12, '0');
  const basis = {
    due: '2026-03-04',
    today: '2026-04-04',
    replaced: '2026-03-19',
    reviewer: key(1),
    owner: key(2),
    head: key(3),
    proof: key(4),
    baseline: key(5),
    targets: { usage: 2, quality: 95, minutes: 30, costCents: 600 },
  };
  const observation = {
    usage: 3,
    quality: 96,
    minutes: 22,
    costCents: 200,
    independent: true,
    fallback: false,
    assistance: 1,
  };
  const record = {
    expected: basis.head,
    baseline: basis.baseline,
    evidence: basis.proof,
    observed: observation,
    corrective: { owner: basis.owner, day: '2026-04-11', action: 'Repeat without intervention' },
  };
  assert.equal(windowDecision(basis, record)?.outcome, 'corrective');
  assert.equal(windowDecision(basis, { ...record, corrective: null }), null);
  assert.equal(
    windowDecision(basis, {
      ...record,
      observed: { ...observation, assistance: 0 },
      corrective: null,
    })?.outcome,
    'independent',
  );
  for (const patch of [
    { reviewer: basis.owner },
    { owner: null },
    { head: key(8) },
    { proof: null },
    { baseline: key(9) },
    { replaced: '2026-03-03' },
    { today: '2026-03-03' },
  ])
    assert.equal(windowDecision({ ...basis, ...patch }, record), null);
  assert.equal(
    windowDecision(basis, { ...record, corrective: { ...record.corrective, day: '2026-03-07' } }),
    null,
  );
  assert.equal(
    windowDecision(basis, { ...record, observed: { ...observation, claim: 'promote' } }),
    null,
  );
});

test('bounded review dispatch fences expired claims and stops on uncertain publication', async () => {
  const { dispatchReviews } = await import('../../src/worker/delivery-reviews.ts');
  const first = { window_id: '20000000-0000-4000-8000-000000000001', lease_generation: 2 };
  const second = { ...first, window_id: '20000000-0000-4000-8000-000000000002' };
  const scope = {
    claim: async () => [first, second],
    publish: async (row: typeof first) =>
      row.window_id === first.window_id ? null : second.window_id,
  };
  assert.deepEqual(await dispatchReviews(scope, 2), { published: 1, held: 1 });
  await assert.rejects(dispatchReviews(scope, 1));
  await assert.rejects(dispatchReviews(scope, 21));
  await assert.rejects(dispatchReviews({ ...scope, claim: async () => [first, first] }, 2));
  const attempted: string[] = [];
  await assert.rejects(
    dispatchReviews(
      {
        ...scope,
        publish: async (row) => {
          attempted.push(row.window_id);
          throw Error('lost reply');
        },
      },
      2,
    ),
    /lost reply/,
  );
  assert.deepEqual(attempted, [first.window_id]);
});

test('a window correction links only current proof and keeps the original due day', async () => {
  const { recordOutcome, reviewedOutcome } = await import('../../src/server/delivery-windows.ts');
  const id = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const grant = {
    workspace: id(1),
    customer: id(2),
    workload: id(3),
    engagement: id(4),
    actor: id(5),
    epoch: 1,
    role: 'User',
    active: true,
    assigned: true,
    from: 1,
    until: 20,
    actions: ['outcome'],
    audiences: ['delivery'],
  } as const;
  const targets = { usage: 3, quality: 98, minutes: 60, costCents: 1000 };
  const basis = {
    ...grant,
    due: '2026-03-04',
    today: '2026-06-18',
    replaced: '2026-03-19',
    window: id(6),
    reviewer: grant.actor,
    owner: id(7),
    head: id(8),
    proof: id(9),
    baseline: id(10),
    measured: { ...targets, independent: true, fallback: false, assistance: 0 },
    targets,
  };
  const raw = {
    expected: basis.head,
    baseline: basis.baseline,
    evidence: basis.proof,
    observed: { ...targets, independent: true, fallback: false, assistance: 0 },
    corrective: null,
  };
  assert.equal(
    recordOutcome(
      grant,
      { ...basis, measured: { ...basis.measured, assistance: 1 } },
      id(11),
      raw,
      null,
      3,
    ).status,
    'unavailable',
  );
  const effect = recordOutcome(grant, basis, id(11), raw, null, 3);
  assert.equal(effect.status, 'apply');
  if (effect.status !== 'apply') return;
  assert.deepEqual(effect.reassessment, {
    window: basis.window,
    due: basis.due,
    evidence: basis.proof,
    baseline: basis.baseline,
  });
  const { prepareDeliveryReview } = await import('../../src/server/delivery-command.ts');
  const binding = { ...grant, chat: id(17), action: 'outcome', audience: 'delivery' } as const;
  const approval = prepareDeliveryReview(grant, binding, effect, 3);
  assert.ok(approval);
  assert.deepEqual(approval.preview.command, {
    action: 'outcome',
    key: id(11),
    expected: basis.head,
    window: basis.window,
    due: basis.due,
    evidence: basis.proof,
    baseline: basis.baseline,
    decision: effect.decision,
  });
  const reply = { action: 'confirm', token: approval.preview.token };
  const altered = { ...effect, command: { ...effect.command, evidence: id(18) } };
  assert.equal(approval.consume(grant, binding, reply, altered, 4), 'unavailable');
  assert.equal(
    approval.consume(grant, { ...binding, chat: id(18) }, reply, effect, 4),
    'unavailable',
  );
  assert.equal(approval.consume(grant, binding, reply, effect, 4), 'confirmed');
  assert.equal(approval.consume(grant, binding, reply, effect, 4), 'unavailable');
  const prior = { key: id(11), digest: effect.digest, effect: id(12) };
  const updated = { ...basis, head: id(12) };
  for (const invalid of [
    { quality: 101 },
    { minutes: -1 },
    { usage: 0.1 },
    { costCents: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    const changed = { ...updated, targets: { ...targets, ...invalid } };
    assert.equal(recordOutcome(grant, changed, id(11), raw, prior, 4).status, 'unavailable');
  }
  const reviewed = {
    ...updated,
    current: { decision: id(12), evidence: basis.proof, outcome: 'independent' as const },
  };
  assert.deepEqual(reviewedOutcome(grant, reviewed, 4), {
    ...effect.reassessment,
    decision: id(12),
    outcome: 'independent',
  });
  for (const change of [
    { current: null },
    { head: id(13) },
    { proof: id(13) },
    { customer: id(13) },
    { measured: { ...basis.measured, assistance: 1 } },
  ])
    assert.equal(reviewedOutcome(grant, { ...reviewed, ...change }, 4), null);
  assert.equal(reviewedOutcome(grant, reviewed, 20), null);
  assert.deepEqual(recordOutcome(grant, updated, id(11), raw, prior, 4), {
    status: 'committed',
    effect: id(12),
  });
  assert.equal(
    recordOutcome(grant, { ...updated, proof: null }, id(11), raw, prior, 4).status,
    'unavailable',
  );
  assert.equal(
    recordOutcome(grant, updated, id(11), { ...raw, expected: id(12) }, prior, 4).status,
    'conflict',
  );
  assert.equal(recordOutcome(grant, updated, id(11), raw, prior, 20).status, 'unavailable');
  assert.equal(
    recordOutcome(grant, { ...basis, customer: id(13) }, id(11), raw, null, 4).status,
    'unavailable',
  );
  assert.equal(recordOutcome(grant, basis, id(11), raw, undefined, 4).status, 'pending');
});
