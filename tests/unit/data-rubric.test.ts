import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateJourney,
  requirements,
  ruleDigest,
  verifyRubric,
} from '../../src/server/data-rubric.ts';

// Independent expected components, not a traversal of the machine catalog.
const controls: Record<string, string> = {
  'S1.owner': 'accountable operator support',
  'S1.approval': 'access data destination',
  'S1.checks': 'acceptance recovery',
  'S1.use': 'intended live',
  'S1.benefit': 'baseline comparable measured',
  'S2.controls': 'risk identity permissions data entitlements approvals',
  'S2.denial': 'denied',
  'S2.failure': 'caught thresholds',
  'S2.evals': 'evaluated',
  'S2.monitor': 'actionable limits',
  'S2.recovery': 'incident rehearsal operator',
  'S3.path': 'approved shared standard',
  'S3.independent': 'deployed operated owned unassisted',
  'S3.support': 'cost recovery support onboarding',
  'S4.changes': 'attributed assisted',
  'S4.fault': 'independent injected caught',
  'S4.authority': 'review release compliant',
  'S4.comparison': 'improved comparable human quality effort',
  'S5.loop': 'owned demand specification isolated verified authorized released automated',
  'S5.feedback': 'observed reproducible feedback',
  'S5.recovery': 'interrupted escalated recovered separate',
  'S6.functions': 'owner independent recurring',
  'S6.outcomes': 'comparable measured',
  'S6.controls': 'independent approvals',
  'S6.reconcile': 'reconciled routed',
  'S6.fallback': 'rehearsed',
  'S6.improvement': 'identified traced approved released measured',
  'S7.units': 'measured verified',
  'S7.onboard': 'repeatable shared audited',
  'S7.emergency': 'exercised sustained',
  'S7.loop': 'crossUnit measured',
  'S7.portfolio': 'executive evidence lifecycle retirement',
};
const codes = Object.keys(controls);
const source = 'e586a8def1d6e52b5b9dd8dbcfe8928086977c09ecd81c05c1bad0cf7852e37e';
const start = '2026-12-17T00:00:00Z';
const end = '2026-12-19T00:00:00Z';
const middle = '2026-12-18T00:00:00Z';
const members = ['a', 'b'].map((key) => ({
  team: key,
  workload: key,
  functionId: key,
  unit: key,
  usesModel: true,
}));
function scenario(target: number) {
  const track = target < 6 ? ('engineering' as const) : ('business' as const);
  const proofs = codes.flatMap((code) => {
    const stage = Number(code[1]);
    if (stage > target || (track === 'business' && [4, 5].includes(stage))) return [];
    return members.flatMap(({ team, workload }) =>
      (code === 'S7.units' ? [start, middle] : [workload]).flatMap((instance) =>
        controls[code].split(' ').map((component) => ({
          code,
          component,
          team,
          workload,
          instance,
          source: `${workload}-${code}-${component}-${instance}`,
        })),
      ),
    );
  });
  return {
    track,
    target,
    members: structuredClone(members),
    proofs,
    portfolio: target === 7,
    windows: [
      { from: start, to: middle },
      { from: middle, to: end },
    ],
    link: {
      track: 'engineering' as const,
      stage: 5,
      current: true,
      sameRubric: true,
      periodMatches: true,
      authorized: true,
      usedPath: true,
      pairs: members.map(({ team, workload }) => ({ team, workload })),
      ancestry: ['factory'],
    },
    assessment: 'current',
  };
}
test('revision 1 has the exact journey order and fails closed on fingerprint or date drift', () => {
  assert.equal(codes.length, 32);
  assert.deepEqual(
    requirements.map((r) => r.code),
    codes,
  );
  assert.equal(ruleDigest, '4b38797395878d397e066e1bd67a940ee766cd1494562fcc3aff760ba7578e66');
  const pinned = { version: 1, source, rules: ruleDigest, at: start };
  assert.equal(verifyRubric(pinned), true);
  for (const patch of [
    { version: 2 },
    { source: '0'.repeat(64) },
    { rules: '1'.repeat(64) },
    { at: '2026-12-16T23:59:59Z' },
    { at: 'invalid' },
  ])
    assert.equal(verifyRubric({ ...pinned, ...patch }), false);
});
test('M01 no credit for Scale, pipeline, purchases, plans, training or scores', () => {
  const input = {
    ...scenario(1),
    proofs: [],
    history: 'Scale',
    pipeline: true,
    purchased: true,
    planned: true,
    trained: true,
    score: 4,
  };
  const result = evaluateJourney(input);
  assert.equal(result.verifiedStage, null);
  assert.equal(result.firstUnmet, 'S1.owner');
});
for (const [target, previous] of [
  [1, null],
  [2, 1],
  [3, 2],
  [4, 3],
  [5, 4],
  [6, 3],
  [7, 6],
] as const) {
  test(`M0${target + 1} positive and removal of each mandatory component at stage ${target}`, () => {
    const input = scenario(target);
    assert.equal(evaluateJourney(input).verifiedStage, target);
    for (const code of codes.filter((c) => c.startsWith(`S${target}.`)))
      for (const component of controls[code].split(' ')) {
        const result = evaluateJourney({
          ...input,
          proofs: input.proofs.filter((p) => p.code !== code || p.component !== component),
        });
        assert.equal(result.firstUnmet, code, `${code}.${component}`);
        assert.equal(result.verifiedStage, previous);
      }
  });
}
test('M02–04 every claimed workload needs its own proof and the second pair must be distinct', () => {
  for (const field of ['team', 'workload'] as const) {
    const input = scenario(3);
    input.members[1][field] = 'a';
    assert.notEqual(evaluateJourney(input).verifiedStage, 3);
  }
  const input = scenario(3);
  input.proofs = input.proofs.filter((p) => !(p.workload === 'b' && p.code === 'S2.denial'));
  assert.equal(evaluateJourney(input).firstUnmet, 'S2.denial');
});
test('M05–06 deduplicate changes, reject a stopped cycle, unreconciled releases and replayed feedback', () => {
  for (const [code, component] of [
    ['S4.changes', 'attributed'],
    ['S5.loop', 'released'],
    ['S5.feedback', 'observed'],
  ]) {
    const input = scenario(5);
    input.proofs = input.proofs.filter(
      (p) => !(p.instance === 'b' && p.code === code && p.component === component),
    );
    input.proofs.push(...structuredClone(input.proofs));
    assert.equal(evaluateJourney(input).firstUnmet, code);
  }
  const replay = scenario(5);
  for (const p of replay.proofs) if (p.code === 'S5.feedback') p.source = `same-${p.component}`;
  assert.equal(evaluateJourney(replay).firstUnmet, 'S5.feedback');
  const input = scenario(5);
  for (const p of input.proofs) if (p.code === 'S5.feedback') p.instance += '-unrelated';
  assert.equal(evaluateJourney(input).firstUnmet, 'S5.feedback');
});
test('M07 no implicit creation credit, cycles, wrong path or unrelated assessment', () => {
  for (const patch of [
    { stage: 4 },
    { current: false },
    { sameRubric: false },
    { periodMatches: false },
    { authorized: false },
    { usedPath: false },
    { pairs: [{ team: 'outside', workload: 'outside' }] },
    { ancestry: ['current'] },
    { ancestry: ['factory', 'factory'] },
  ]) {
    const input = scenario(6);
    Object.assign(input.link, patch);
    const result = evaluateJourney(input);
    assert.equal(result.verifiedStage, 3);
    assert.equal(result.firstUnmet, 'S5.loop');
  }
  const input = scenario(6);
  input.members[1].functionId = 'a';
  assert.equal(evaluateJourney(input).firstUnmet, 'S6.functions');
  for (const code of ['S6.reconcile', 'S6.fallback']) {
    const partial = scenario(6);
    partial.proofs = partial.proofs.filter((p) => p.workload !== 'b' || p.code !== code);
    assert.equal(evaluateJourney(partial).firstUnmet, code);
  }
});
test('M08 separate units and sustained non-overlapping windows, not just separate functions', () => {
  for (const patch of [
    { portfolio: false },
    { windows: [{ from: start, to: end }] },
    {
      windows: [
        { from: start, to: end },
        { from: middle, to: end },
      ],
    },
  ]) {
    const result = evaluateJourney({ ...scenario(7), ...patch });
    assert.equal(result.verifiedStage, 6);
    assert.equal(result.firstUnmet, 'S7.units');
  }
  const incomplete = scenario(7);
  incomplete.proofs = incomplete.proofs.filter(
    (p) => !(p.code === 'S7.units' && p.instance === middle && p.workload === 'b'),
  );
  assert.equal(evaluateJourney(incomplete).firstUnmet, 'S7.units');
  const input = scenario(7);
  input.members[1].unit = 'a';
  assert.equal(evaluateJourney(input).verifiedStage, 6);
});

for (const [target, code] of [
  [4, 'S4.fault'],
  [6, 'S6.improvement'],
] as const)
  test(`reject ${code} pooled from unrelated instances`, () => {
    const input = scenario(target);
    for (const p of input.proofs) if (p.code === code) p.instance += p.component;
    assert.equal(evaluateJourney(input).firstUnmet, code);
  });
test('two jointly traceable cycles, not two different qualifying pairs', () => {
  const input = scenario(5);
  const third = input.proofs
    .filter((p) => p.instance === 'a' && p.code === 'S5.loop')
    .map((p) => ({ ...p, instance: 'c', source: `third-${p.component}` }));
  for (const p of input.proofs) if (p.code === 'S5.loop') p.source = `common-${p.component}`;
  input.proofs.push(...third);
  assert.equal(evaluateJourney(input).firstUnmet, 'S5.feedback');
});
test('shared workload does not attest a third team', () => {
  const input = scenario(3);
  input.members.push({ ...input.members[0], team: 'other' });
  assert.equal(evaluateJourney(input).firstUnmet, 'S1.owner');
});
test('creation path pins teams as well as workloads', () => {
  const input = scenario(6);
  input.link.pairs[0].team = 'other';
  assert.equal(evaluateJourney(input).firstUnmet, 'S5.loop');
});
