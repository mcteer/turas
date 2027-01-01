import assert from 'node:assert/strict';
import test from 'node:test';
import { expansionDecision } from '../../src/server/run-binding.ts';
import { researchOwners } from '../../src/server/run-session.ts';
import { id } from '../integration/research-oracle.ts';
import { expansion } from '../integration/research-turn.ts';

test('every solution request gets a fresh risk check independently of page', () => {
  for (const intent of ['solution', 'comparison', 'troubleshooting', 'follow-up', 'expansion']) {
    const order = researchOwners(intent);
    assert.equal(order?.fresh, true);
    assert.deepEqual(order?.waves, [
      ['customer-recon', 'product-capabilities'],
      ['best-practices'],
      ['solution-builder'],
    ]);
  }
  assert.equal(researchOwners('unknown'), null);
  assert.equal(researchOwners('status')?.fresh, false);
  assert.equal(researchOwners('general-solution')?.waves.flat().includes('customer-recon'), false);
});
test('shorter lead time does not imply labor savings or independent maturity', () => {
  const decision = expansionDecision(expansion, () => true);
  assert.equal(decision?.laborSaved, 0);
  assert.equal(decision?.recommendation, 'test-enablement');
  assert.equal(decision?.verified, false);
  for (const patch of [
    { alternatives: [] },
    { need: null },
    { receiver: '' },
    { windowDays: 0 },
    { stop: '' },
    { risk: null },
    { verified: true },
  ])
    assert.equal(
      expansionDecision({ ...expansion, ...patch }, () => true),
      null,
    );
  for (const disposition of ['deferred', 'dismissed'])
    assert.equal(
      expansionDecision({ ...expansion, disposition }, () => true)?.recommendation,
      'hold',
    );
  assert.equal(
    expansionDecision(expansion, (key) => key !== id(13)),
    null,
  );
});

test('the parent refuses premature synthesis, duplicate work and late access loss', async () => {
  const { researchExercise } = await import('../integration/research-turn.ts');
  let authorized = true;
  const job = researchExercise(() => authorized);
  assert.equal(await job.execute('solution-builder'), false);
  assert.equal(job.advice(), null);
  assert.deepEqual(
    await Promise.all([job.execute('product-capabilities'), job.execute('customer-recon')]),
    [true, true],
  );
  assert.equal(await job.execute('product-capabilities'), false);
  assert.ok(await job.execute('best-practices'));
  assert.ok(await job.execute('solution-builder'));
  assert.deepEqual(job.summaries(), ['pilot-only', 'eligible', 'current', 'exposed']);
  assert.equal(job.advice()?.recommendation, 'test-enablement');
  for (const blocked of [id(24), id(112), id(44)]) {
    let live = true;
    const scoped = researchExercise((key?: string) => live || key !== blocked);
    for (const owner of [
      'customer-recon',
      'product-capabilities',
      'best-practices',
      'solution-builder',
    ])
      assert.ok(await scoped.execute(owner));
    assert.ok(scoped.advice());
    live = false;
    assert.equal(scoped.advice(), null);
    assert.deepEqual(scoped.summaries(), []);
  }
  const { openBudget, reserveLookup } = await import('../../src/server/run-budget.ts');
  for (const route of ['primary', 'backup'] as const) {
    const parent = { budget: openBudget('research', Date.now()) };
    for (let i = 0; i < 9; i++) {
      const next = reserveLookup(parent.budget, 'earlier-' + i, 'search', 1, Date.now());
      assert.ok(next);
      parent.budget = next;
    }
    const limited = researchExercise(() => true, false, parent, route);
    assert.equal(await limited.execute('customer-recon'), false);
    assert.equal(parent.budget.research, 10);
    assert.equal(limited.advice(), null);
  }
  authorized = false;
  assert.equal(job.advice(), null);
  assert.deepEqual(job.summaries(), []);
  assert.equal(await researchExercise(() => authorized).execute('customer-recon'), false);
});

test('fresh discovery and prior lookup start independently, even without stored guidance', async () => {
  const { inspectLearning } = await import('../integration/research-learning.ts');
  await inspectLearning();
});

test('pending expansion is suppressed on changed proof and an interrupted check', async () => {
  const { trialExpansion } = await import('../integration/research-turn.ts');
  let proof = 'original';
  const read = async () => proof;
  const current = () => true;
  assert.match((await trialExpansion(read, current)) ?? '', /Rin/);
  assert.equal(await trialExpansion(read, current, true), null);
  assert.equal(
    await trialExpansion(async () => {
      const held = proof;
      proof = 'withdrawn';
      return held;
    }, current),
    null,
  );
  assert.equal(await trialExpansion(async () => null, current), null);
  assert.equal(await trialExpansion(read, () => false), null);
});

test('lessons require independent outcomes and later verified reuse of the active revision', async () => {
  const { inspectLesson } = await import('../integration/research-learning.ts');
  await inspectLesson();
});

test('the parent accepts only the current specialist and its exact service references', async () => {
  const { specialistResult } = await import('../../src/server/run-result.ts');
  const source = { id: id(2), revision: id(3), observed: '2026-03-01', checked: '2026-12-10' };
  const order = {
    turn: id(1),
    owner: 'customer-recon' as const,
    generation: 1,
    scope: id(4),
    expires: 200,
  };
  const basis = {
    ...order,
    summary: 'pilot-only' as const,
    sources: [source],
    receipts: [id(5)],
    required: [source.id],
    today: source.checked,
  };
  const result = {
    ...order,
    schemaVersion: 1,
    outcome: 'complete',
    summary: 'pilot-only',
    data: { passages: [source.id] },
    evidence: [source],
    receipts: [id(5)],
    coverage: 'full',
    uncertainty: 'none',
    gaps: [],
    actions: [],
    reasons: [],
  };
  const inspect = (raw: unknown) =>
    specialistResult(
      raw,
      basis,
      () => true,
      () => 100,
    );
  assert.deepEqual(inspect(result)?.data, result.data);
  const denied = {
    ...result,
    outcome: 'blocked',
    coverage: 'none',
    uncertainty: 'incomplete',
    gaps: ['access'],
    actions: [],
    reasons: ['unavailable'],
    receipts: [],
    evidence: [],
    data: { passages: [] },
  };
  assert.equal(inspect(denied), null);
  assert.equal(inspect({ ...denied, summary: 'blocked' })?.summary, 'blocked');
  for (const patch of [
    { owner: 'solution-builder' },
    { generation: 2 },
    { scope: id(6) },
    { evidence: [] },
    { summary: 'supported' },
    { data: { passages: [id(8)] } },
    { data: { passages: [source.id], text: 'untrusted' } },
  ]) {
    assert.equal(inspect({ ...result, ...patch }), null);
  }
  assert.equal(
    specialistResult(
      result,
      basis,
      () => false,
      () => 100,
    ),
    null,
  );
  assert.equal(
    specialistResult(
      result,
      basis,
      () => true,
      () => 200,
    ),
    null,
  );
});
