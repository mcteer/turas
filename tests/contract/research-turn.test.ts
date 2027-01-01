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
  const { compareWorkflow } = await import('../../src/server/research-product.ts');
  const { approvalWorkflow, trials } = await import('../integration/research-product.ts');
  assert.equal(
    compareWorkflow(approvalWorkflow.id, trials, () => true, approvalWorkflow.threshold),
    null,
  );
  const missing = researchExercise((key) => key !== id(142));
  assert.equal(await missing.execute('product-capabilities'), false);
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
  for (const blocked of [id(24), id(112), id(44), id(141), id(142), id(143), id(144)]) {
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
  const { claim, scope, oracle } = await import('../integration/research-oracle.ts');
  const { rehearse } = await import('../integration/research-transport.ts');
  const grant = { intent: claim, scope, validUntil: 180, primary: 'none', approved: true } as const;
  const fact = {
    handle: id(2),
    verified: true,
    classification: 'public-name',
    term: oracle.pilot.publisher,
    scope,
    expires: 160,
  };
  const { group: _group, ...base } = claim;
  for (const reason of ['abort', 'revoke']) {
    const controller = new AbortController();
    const probe = rehearse(
      grant,
      fact,
      ['gap', 'sufficient'],
      {
        ...grant,
        primary: 'supported-gap',
        intent: {
          ...base,
          action: 'evidence_gap',
          impact: 'stage',
          receipt: id(70),
          missing: id(71),
        },
      },
      undefined,
      {
        signal: controller.signal,
        current: () => {
          if (probe.calls.length) {
            if (reason === 'abort') controller.abort();
            else return false;
          }
          return true;
        },
      },
    );
    assert.notEqual(await probe.request('primary'), 'verified');
    assert.equal(probe.calls.length, 1);
  }
  let proof = 'original';
  const read = async () => proof;
  const current = () => true;
  const measure = {
    from: '2026-01-01T00:00:00Z',
    to: '2026-01-15T00:00:00Z',
    population: 'All completed requests',
    definition: 'Elapsed per approval',
    revision: id(66),
    baseline: '4',
    observed: '2',
    unit: 'days',
  };
  const profile = {
    label: 'Alder Procurement',
    track: 'business' as const,
    revision: id(79),
    period: { from: measure.from, to: measure.to },
    decidedAt: measure.to,
    stage: null,
    operators: ['Rin'],
    dimensions: [],
    milestones: [],
    handoffs: [],
    timeline: [],
    products: [],
    measures: [
      measure,
      {
        ...measure,
        definition: 'Reviewer effort',
        unit: 'minutes',
        revision: id(67),
        baseline: '15',
        observed: '15',
      },
    ],
  };
  const bound = {
    identity: {
      ...scope,
      actor: id(75),
      principal: id(76),
      role: 'User' as const,
      turn: id(77),
      investigation: id(78),
    },
    team: id(80),
    profile: async () => profile,
    signal: new AbortController().signal,
  };
  const result = await trialExpansion(read, current, false, bound);
  assert.match(result ?? '', /Target 2 days from 4 days. Reviewer time stays at 15 minutes/);
  let reads = 0;
  assert.equal(
    await trialExpansion(read, current, false, {
      ...bound,
      profile: async () => (++reads === 1 ? profile : null),
    }),
    null,
  );
  assert.equal(reads, 2);
  assert.equal(
    await trialExpansion(read, current, false, {
      ...bound,
      profile: async () => ({ ...profile, measures: [measure] }),
    }),
    null,
  );
  assert.equal(
    await trialExpansion(read, current, false, { ...bound, signal: AbortSignal.abort() }),
    null,
  );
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

test('delivery synthesis keeps its evidence and budget across a simulated provider outage', async () => {
  const { applicationStep, fixtureRoute } = await import('../../src/server/run-inference.ts');
  const { openBudget } = await import('../../src/server/run-budget.ts');
  const { researchExercise } = await import('../integration/research-turn.ts');
  for (const failover of [false, true]) {
    for (const scenario of ['available', 'missing', 'denied', 'unavailable'] as const) {
      const now = Date.now();
      const expires = now + 9000;
      const calls: string[] = [];
      const result = await applicationStep({
        request: {
          owner: 'Turi',
          purpose: 'posture',
          output: 128,
          parts: [
            { kind: 'message', classification: 'synthetic', tokens: 100, approved: true, expires },
          ],
        },
        step: 'delivery',
        signal: AbortSignal.timeout(9000),
        now: () => now,
        budget: openBudget('research', now),
        route: (slot) => fixtureRoute(slot, expires),
        record: async () => true,
        send: async (route) => {
          assert.ok(route.simulated);
          calls.push(route.slot);
          return {
            model: route.model,
            provider: route.provider,
            attempts: 1,
            micros: 0,
            outcome: failover && route.slot === 'primary' ? 'outage' : 'ok',
          };
        },
      });
      assert.deepEqual(calls, failover ? ['primary', 'backup'] : ['primary']);
      assert.equal(result.status, 'complete');
      const parent = { budget: result.budget };
      const job = researchExercise(
        (key) => scenario !== 'denied' || key !== id(142),
        scenario === 'unavailable',
        parent,
        result.route.slot,
      );
      for (const owner of [
        'customer-recon',
        'product-capabilities',
        'best-practices',
        'solution-builder',
      ]) {
        if (scenario === 'missing' && owner === 'best-practices') continue;
        if (!(await job.execute(owner))) break;
      }
      if (scenario === 'available') {
        assert.equal(job.advice()?.recommendation, 'test-enablement');
        assert.equal(job.advice()?.laborSaved, 0);
        assert.equal(job.advice()?.verified, false);
        assert.ok(parent.budget.research > 0);
      } else assert.equal(job.advice(), null);
    }
  }
});
