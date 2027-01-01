import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { directory, type Scope } from '../../src/server/view-directory.ts';
import { workloadBrief } from '../../src/view/contracts.ts';

function subject(label: string): Scope {
  return {
    label,
    customer: label,
    customerId: randomUUID(),
    scope: { id: randomUUID(), revisionId: randomUUID() },
    track: 'business',
  };
}
const alder = subject('Alder'),
  birch = subject('Birch');
const access = {
  workspace: randomUUID(),
  principal: randomUUID(),
  actor: randomUUID(),
  policy: 1,
  access: 1,
  expires: Date.now() + 60000,
  audience: 'internal',
  subjects: [birch, alder],
} as const;

test('only current scoped entries resolve, without revealing database keys or global totals', () => {
  const list = directory(1);
  const first = list.page(access);
  assert.ok(first?.cursor);
  assert.deepEqual(
    first.items.map((i) => i.label),
    ['Alder'],
  );
  assert.equal(JSON.stringify(first).includes(alder.customerId), false);
  assert.deepEqual(list.resolve(access, first.items[0].selection), alder);
  assert.equal(list.page(access, first.cursor)?.items[0].label, 'Birch');
  assert.equal(list.page(access, randomUUID()), null);
  assert.equal(list.resolve(access, first.cursor), null);
  assert.equal(directory().resolve(access, first.items[0].selection), null);
});
test('revocation, workspace collisions and changed scope invalidate both page and selection', () => {
  for (const patch of [
    { workspace: randomUUID() },
    { actor: randomUUID() },
    { principal: randomUUID() },
    { access: 2 },
    { expires: 0 },
    { policy: 0 },
    { subjects: [birch] },
    { audience: 'delivery' as const },
  ]) {
    const list = directory(1);
    const first = list.page(access);
    assert.ok(first?.cursor);
    const changed = { ...access, ...patch };
    assert.equal(list.page(changed, first.cursor), null);
    assert.equal(list.resolve(changed, first.items[0].selection), null);
  }
});

import { postureMeasure } from '../../src/server/data-records.ts';
import { allowedViewResult, usablePosture } from '../../src/server/view-contract.ts';
import { subjectOf } from '../../src/server/view-directory.ts';
import { directoryStage, projectProfile } from '../../src/server/view-profile.ts';

const period = { from: '2026-01-01T00:00:00Z', to: '2026-04-01T00:00:00Z' };
const fact = {
  status: 'recovery-open',
  observedAt: '2026-02-01T00:00:00Z',
  proofNeeded: 'Test recovery',
};
const delivery = {
  status: 'complete',
  items: [{ subject: subjectOf(alder), delivery: [fact] }],
  coverage: { total: 1, complete: 1 },
};

test('delivery projection binds the exact subject and period and never forwards internal facts', () => {
  const project = (result: typeof delivery) => projectProfile(result, alder, 'delivery', period);
  assert.deepEqual(project(delivery), { status: 'complete', delivery: [fact] });
  const utc = { ...fact, observedAt: '2026-02-01T00:00:00+00:00' };
  assert.deepEqual(project({ ...delivery, items: [{ ...delivery.items[0], delivery: [utc] }] }), {
    status: 'complete',
    delivery: [fact],
  });
  for (const item of [
    { subject: subjectOf(birch), delivery: [fact] },
    { ...delivery.items[0], assessment: 'hidden' },
    { ...delivery.items[0], delivery: [{ ...fact, observedAt: period.to }] },
  ]) {
    assert.deepEqual(project({ ...delivery, items: [item] }), { status: 'unavailable' });
  }
  assert.deepEqual(project({ ...delivery, coverage: { total: 2, complete: 1 } }), {
    status: 'unavailable',
  });
});

test('missing assessment withholds maturity and claims even if other data is present', () => {
  const workload = randomUUID();
  const assessment = {
    scopeId: alder.scope.id,
    scopeRevisionId: alder.scope.revisionId,
    track: alder.track,
    historical: false,
    needsReview: false,
    coverage: 'complete',
    period,
    approvedRevision: randomUUID(),
    decidedAt: period.to,
    verifiedStage: 2,
    dimensions: Object.fromEntries(
      Array.from('ABCDEFG', (key) => [key, { score: 1, basis: 'measured' }]),
    ),
    members: [{ workloadRevisionId: workload }],
    findings: [],
  };
  function metric(outcome: string, value: string) {
    return {
      id: randomUUID(),
      ...postureMeasure(
        {
          current_head: true,
          parent_id: randomUUID(),
          number: 1,
          scope_revision_id: alder.scope.revisionId,
          outcome,
          definition: 'Reported measurement',
          population: 'Assigned workload',
          unit: 'percent',
          aggregation: 'reported',
          direction: 'higher',
          window_rule: 'day',
          points: ['baseline', 'observed'].map((kind, i) => ({
            kind,
            value: i ? value : '10',
            missing_reason: null,
            evidence_revision_id: randomUUID(),
            locator: 'p.1',
            period_from: `2026-02-0${1 + i}T00:00:00Z`,
            period_to: `2026-02-0${2 + i}T00:00:00Z`,
          })),
        },
        period,
      ),
    };
  }
  const sample = {
    subject: subjectOf(alder),
    profile: {
      data: {
        lifecycle: 'active',
        footprint: 'mixed',
        entry_motion: 'gateway-first',
        effective_from: period.from,
      },
    },
    assessment,
    measures: [] as ReturnType<typeof metric>[],
    handoffs: [] as import('../../src/server/data-records.ts').DatedRecord[],
    operators: [],
    observations: [],
    products: [workload, randomUUID()].map((workload_revision_id, index) => ({
      id: randomUUID(),
      data: {
        workload_revision_id,
        observed_from: period.from,
        reported_name: index ? 'restricted' : 'Framework',
        kind: 'observed-use',
        feature: 'Preview',
        environment: 'production',
      },
    })),
  };
  const read = (item: typeof sample) =>
    projectProfile(
      { status: 'complete', items: [item], coverage: { total: 1, complete: 1 } },
      alder,
      'internal',
      period,
    );
  const batch = { status: 'complete', items: [sample], coverage: { total: 1, complete: 1 } };
  assert.equal(directoryStage(batch, alder, period), 2);
  assert.equal(directoryStage(batch, birch, period), undefined);
  assert.equal(directoryStage(batch, { ...alder, deliveryOnly: true }, period), undefined);
  assert.equal(directoryStage({ ...batch, status: 'partial' }, alder, period), undefined);
  const projected = read(sample);
  assert.ok('profile' in projected && projected.profile);
  assert.equal(projected.profile.account?.entryMotion, 'gateway-first');
  assert.equal(projected.profile.products.length, 1);
  assert.equal(projected.profile.products[0].feature, 'Preview');
  assert.equal(projected.profile.products[0].adoption, undefined);
  const operator = randomUUID();
  const handoff = {
    scope_revision_id: alder.scope.revisionId,
    acceptance_test: 'Rehearse rollback',
    delivery_state: 'complete',
    operator_id: operator,
    performer_id: operator,
    exercise_kind: 'recovery',
    result: 'passed',
    fde_intervention: false,
    accepted_at: '2026-02-01T00:00:00Z',
    exercised_at: '2026-02-02T00:00:00Z',
  };
  const reviewed = read({
    ...sample,
    assessment: {
      ...assessment,
      period: { from: handoff.accepted_at, to: '2026-03-01T00:00:00Z' },
    },
    handoffs: [
      { ...handoff, accepted_at: null },
      { ...handoff, accepted_at: '2025-12-31T23:59:59Z' },
      { ...handoff, accepted_at: period.from },
      { ...handoff, accepted_at: period.to },
      { ...handoff, scope_revision_id: randomUUID() },
      { ...handoff, exercised_at: '2026-03-01T00:00:00Z' },
      handoff,
    ].map((data) => ({ kind: 'handoff', id: randomUUID(), stamp: period.from, data })),
  });
  assert.ok('profile' in reviewed && reviewed.profile);
  assert.deepEqual(
    reviewed.profile.handoffs.map((h) => h.independent),
    [false, true],
  );
  const ordinary = metric('duration', '95');
  const current = read({ ...sample, measures: [ordinary] });
  assert.ok('profile' in current && current.profile);
  assert.match(workloadBrief(current.profile), /95 percent/);
  const unknownHead = { ...ordinary };
  delete unknownHead.currentHead;
  for (const candidate of [
    unknownHead,
    { ...ordinary, currentHead: false },
    { ...ordinary, scope_revision_id: randomUUID() },
    { ...ordinary, points: ordinary.points.map((point) => ({ ...point, locator: null })) },
    {
      ...ordinary,
      points: ordinary.points.map((point) => ({ ...point, evidence_revision_id: null })),
    },
  ]) {
    const hidden = read({ ...sample, measures: [candidate] });
    assert.ok('profile' in hidden && hidden.profile);
    assert.deepEqual(hidden.profile.measures, []);
    assert.doesNotMatch(workloadBrief(hidden.profile), /95 percent/);
  }
  const narrower = read({
    ...sample,
    measures: [ordinary],
    assessment: { ...assessment, period: { ...period, from: '2026-02-02T00:00:00Z' } },
  });
  assert.ok('profile' in narrower && narrower.profile);
  assert.deepEqual(narrower.profile.measures, []);
  const health = metric('profile.health.v1', '0');
  const adoption = metric('product.adoption.v1/' + sample.products[0].id, '76.5');
  const measured = read({ ...sample, measures: [health, adoption] });
  assert.ok('profile' in measured && measured.profile);
  assert.deepEqual(measured.profile.healthHistory, [{ date: '2026-02-02T00:00:00Z', score: 0 }]);
  assert.equal(measured.profile.products[0].adoption, 76.5);
  assert.equal(measured.profile.stage, 2);
  const gap = (code: string) => ({
    code,
    result: 'missing',
    reason: null,
    next: 'Show proof',
    proof: [],
  });
  const brief = workloadBrief({
    ...measured.profile,
    milestones: [gap('S7.test'), gap('S3.test'), gap('S3.independent')],
  });
  assert.match(brief, /Stage 2/);
  assert.match(brief, /Health · 0% · 2026-02-02/);
  assert.match(brief, /Framework adoption · 76.5%/);
  assert.match(brief, /S3.test · Show proof/);
  assert.match(brief, /S3.independent · Show proof/);
  assert.doesNotMatch(brief, /S7.test|restricted/);
  assert.ok(usablePosture(measured));
  assert.ok(
    !usablePosture({
      ...measured,
      profile: { ...measured.profile, healthHistory: [{ date: period.from, score: 101 }] },
    }),
  );
  const superseded = { ...health, currentHead: false, id: randomUUID() };
  const revised = read({ ...sample, measures: [superseded, { ...health, number: 2 }] });
  assert.ok('profile' in revised && revised.profile);
  assert.deepEqual(revised.profile.healthHistory, measured.profile.healthHistory);
  for (const candidate of [superseded, { ...health, direction: 'lower' as const }]) {
    const missing = read({ ...sample, measures: [candidate] });
    assert.ok('profile' in missing && missing.profile);
    assert.equal(missing.profile.healthHistory, undefined);
  }
  const late = read({
    ...sample,
    products: sample.products.map((product) => ({
      ...product,
      data: { ...product.data, observed_from: '2026-02-05T00:00:00Z' },
    })),
    measures: [adoption],
  });
  assert.ok('profile' in late && late.profile);
  assert.equal(late.profile.products[0].adoption, undefined);
  for (const dates of [
    ['2030-01-01T00:00:00Z'],
    [period.from, period.from],
    ['2026-02-03T00:00:00Z', period.from],
  ]) {
    assert.ok(
      !usablePosture({
        ...measured,
        profile: { ...measured.profile, healthHistory: dates.map((date) => ({ date, score: 90 })) },
      }),
    );
  }
  const unknown = read({
    ...sample,
    measures: [
      health,
      metric('profile.health.v1', '94'),
      { ...adoption, scope_revision_id: randomUUID() },
    ],
  });
  assert.ok('profile' in unknown && unknown.profile);
  assert.equal(unknown.profile.healthHistory, undefined);
  // A rejected chart must not reappear as an unqualified measurement in chat.
  assert.deepEqual(unknown.profile.measures, []);
  assert.doesNotMatch(workloadBrief(unknown.profile), /Reported measurement|94 percent/);
  assert.deepEqual(late.profile.measures, []);
  assert.equal(unknown.profile.products[0].adoption, undefined);
  const item = {
    selection: randomUUID(),
    group: randomUUID(),
    label: 'Work',
    customer: 'Customer',
    stage: 2,
  };
  for (const score of [0, 100, 101, -1])
    assert.equal(
      allowedViewResult(
        { action: 'directory', version: 1 },
        { status: 'complete', items: [{ ...item, health: score }] },
      ),
      score >= 0 && score <= 100,
    );
  assert.ok(!JSON.stringify(projected).includes('restricted'));
  assert.equal(
    read({ ...sample, assessment: { ...assessment, needsReview: true } }).status,
    'partial',
  );
  const result = {
    status: 'partial',
    items: [{ subject: subjectOf(alder), assessment: null, measures: [{ definition: 'hidden' }] }],
    coverage: { total: 1, complete: 0 },
  };
  assert.deepEqual(projectProfile(result, alder, 'internal', period), {
    status: 'partial',
    profile: null,
  });
  assert.deepEqual(projectProfile(delivery, alder, 'internal', period), { status: 'unavailable' });
});

test('workload groups are opaque, stable across pages and never join by display name', () => {
  const first = { ...alder, customerId: 'abcdefff-1111-4222-8333-111111111111' };
  const other = {
    ...subject('Alder Operations'),
    customer: 'Alder',
    customerId: first.customerId.toUpperCase(),
  };
  const namesake = subject('Alder');
  const list = directory(1);
  const input = { ...access, subjects: [first, other, namesake] };
  const rows = [];
  let cursor: string | undefined;
  do {
    const page = list.page(input, cursor);
    assert.ok(page);
    rows.push(...page.items);
    cursor = page.cursor;
  } while (cursor);
  assert.equal(new Set(rows.map((r) => r.group)).size, 2);
  assert.ok(!JSON.stringify(rows).toLowerCase().includes(first.customerId));
});

test('health boundaries use only reported scores, independently of verified stages', async () => {
  const { healthBand } = await import('../../src/view/contracts.ts');
  assert.deepEqual([undefined, -1, 0, 59, 60, 79, 80, 100, 101].map(healthBand), [
    'Health unknown',
    'Health unknown',
    'At Risk',
    'At Risk',
    'Watch',
    'Watch',
    'Healthy',
    'Healthy',
    'Health unknown',
  ]);
});
