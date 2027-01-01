import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { directory, type Scope } from '../../src/server/view-directory.ts';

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
    measures: [],
    handoffs: [],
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
