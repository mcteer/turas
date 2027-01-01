import assert from 'node:assert/strict';
import test from 'node:test';
import { engagementList, type ListCandidate } from '../../src/server/delivery-list.ts';

const id = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const request = {
  workspace: id(1),
  customer: id(2),
  workload: id(3),
  actor: id(4),
  engagement: id(5),
  epoch: 1,
  action: 'read',
  audience: 'delivery',
} as const;
const a: ListCandidate = {
  request,
  grant: {
    ...request,
    role: 'User',
    active: true,
    assigned: true,
    from: 1,
    until: 20,
    actions: ['read'],
    audiences: ['delivery'],
  },
  row: {
    selection: id(9),
    customer: 'Example',
    title: 'Release',
    team: 'FDE',
    lead: 'Alex',
    health: 'Blocked',
    percent: 45,
    day: '2026-12-10',
    summary: 'Recovery open',
  },
};
const b: ListCandidate = {
  request: { ...request, engagement: id(6) },
  grant: { ...a.grant, assigned: false, engagement: id(6) },
  row: {
    ...a.row,
    selection: id(10),
    title: 'Operations',
    team: 'Partner',
    percent: null,
    health: null,
    day: '2026-12-12',
  },
};
const filter = { search: '', team: 'All', tab: 'All', sort: 'date', direction: -1 } as const;
test('hidden rows cannot change the as-of date, search, rows or counts', () => {
  const hidden = {
    ...b,
    grant: { ...b.grant, active: false },
    row: { ...b.row, customer: 'Secret', day: '2026-12-31' },
  };
  assert.deepEqual(engagementList([a, b, hidden], filter, 2), engagementList([a, b], filter, 2));
  assert.deepEqual(engagementList([hidden], filter, 2), engagementList([], filter, 2));
  assert.deepEqual(engagementList([a, b], filter, 20), engagementList([], filter, 2));
  assert.equal(engagementList([a, b], filter, 2).rows[0].selection, b.row.selection);
});
test('assignment, trimmed search, health and team filters use the permitted population', () => {
  const secondWorkload = {
    ...a,
    request: { ...a.request, workload: id(15) },
    grant: { ...a.grant, assigned: false, workload: id(15) },
  };
  assert.deepEqual(engagementList([secondWorkload, a], filter, 2), engagementList([a], filter, 2));
  assert.deepEqual(
    engagementList([a, { ...secondWorkload, row: { ...a.row, percent: 90 } }], filter, 2),
    engagementList([], filter, 2),
  );
  const mine = engagementList([a, b], { ...filter, tab: 'My Engagements' }, 2);
  assert.deepEqual(mine.rows, [a.row]);
  assert.equal(mine.asOf, b.row.day);
  assert.equal(mine.counts.All, 2);
  assert.equal(mine.counts['On Track'], 0);
  assert.equal(mine.counts.Blocked, 1);
  assert.equal(
    engagementList([a, b], { ...filter, team: 'Partner', search: '  ALEX  ' }, 2).counts.All,
    1,
  );
  for (const direction of [1, -1] as const)
    assert.equal(
      engagementList([b, a], { ...filter, sort: 'progress', direction }, 2).rows[0].selection,
      a.row.selection,
    );
});

test('100 admitted engagements retain identical projections when restricted rows are interleaved', () => {
  const visible = Array.from({ length: 100 }, (_, index) => {
    const engagement = id(100 + index);
    const customer = id(1000 + (index % 5));
    return {
      request: { ...request, engagement, customer },
      grant: { ...a.grant, engagement, customer },
      row: { ...a.row, selection: id(300 + index), title: 'Release ' + index },
    };
  });
  const mixed = visible.flatMap((item, index) => [
    {
      ...item,
      request: { ...item.request, customer: id(2000 + index) },
      grant: { ...item.grant, customer: id(2000 + index), until: 2 },
      row: { ...item.row, summary: 'Restricted ' + index, day: '2026-12-31' },
    },
    item,
    {
      ...item,
      request: { ...item.request, workload: id(3000 + index) },
      grant: { ...item.grant, workload: id(3000 + index) },
    },
  ]);
  for (const sort of ['date', 'progress', 'customer', 'status'] as const) {
    const criteria = { ...filter, sort };
    const expected = engagementList(visible, criteria, 2);
    assert.equal(expected.rows.length, 100);
    assert.deepEqual(engagementList(mixed, criteria, 2), expected);
    assert.deepEqual(engagementList(mixed, { ...criteria, search: 'Restricted' }, 2).rows, []);
    assert.deepEqual(engagementList(mixed, criteria, 20), engagementList([], criteria, 20));
  }
});
