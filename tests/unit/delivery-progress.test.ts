import assert from 'node:assert/strict';
import test from 'node:test';
import { completion, deliveryContext, effort } from '../../src/server/delivery-progress.ts';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const objectives = [20, 25, 15, 20, 20].map((weight, i) => ({
  id: id(i),
  weight,
  complete: i < 2,
}));
const rule = { kind: 'weighted', denominator: 100 } as const;
test('reviewed weights remain independent from counts and objective order', () => {
  assert.deepEqual(completion(objectives, rule), { completed: 2, remaining: 3, percent: 45 });
  assert.equal(completion(objectives.toReversed(), rule)?.percent, 45);
  assert.equal(completion(objectives, { kind: 'equal' })?.percent, 40);
  assert.equal(
    completion(
      objectives.map((o, i) => ({ ...o, complete: i === 0 })),
      rule,
    )?.percent,
    20,
  );
});
test('withheld objective set, duplicated IDs or invalid weights never invent progress', () => {
  assert.equal(completion(null, rule), null);
  const unsupported = JSON.parse('{"kind":"absent","denominator":500}');
  assert.equal(completion(objectives, unsupported)?.percent, null);
  assert.equal(completion([...objectives, objectives[0]], rule), null);
  assert.deepEqual(completion(objectives, null), { completed: 2, remaining: 3, percent: null });
  assert.equal(completion(objectives.slice(1), rule)?.percent, null);
  assert.equal(completion([], rule)?.percent, null);
  assert.equal(
    completion(
      objectives.map((o) => ({ ...o, weight: -1 })),
      rule,
    )?.percent,
    null,
  );
});
test('rounding cannot close the last open objective', () => {
  const rows = objectives
    .slice(0, 2)
    .map((o, i) => ({ ...o, complete: i === 0, weight: i === 0 ? 999 : 1 }));
  assert.equal(completion(rows, { kind: 'weighted', denominator: 1000 })?.percent, 99);
  assert.equal(
    completion(
      rows.map((o) => ({ ...o, complete: true })),
      { kind: 'weighted', denominator: 1000 },
    )?.percent,
    100,
  );
});
test('effort counts each current activity once within inclusive calendar days', () => {
  const logs = [
    { id: id(1), day: '2026-12-01', minutes: 100 },
    { id: id(2), day: '2026-12-21', minutes: 380 },
    { id: id(3), day: '2026-11-30', minutes: 60 },
  ];
  const measure = (rows: typeof logs | null) => effort(rows, '2026-12-01', '2026-12-21');
  assert.deepEqual(measure(logs), { period: 480, lifetime: 540 });
  assert.equal(measure(null), null);
  assert.equal(measure([...logs, logs[1]]), null);
  assert.equal(measure([{ ...logs[0], day: '2026-02-29' }]), null);
});

test('dated delivery context keeps proof, measurable outcome and forecast separate from logged effort', () => {
  const basis = {
    day: '2026-12-21',
    startPeriod: '2026-01-01',
    endPeriod: '2027-03-31',
    initial: 60,
    targetValue: 15,
    unit: 'minutes',
    proof: 'Observation · revision 2',
    observed: '2026-12-01',
    recoveryTest: 'Restore and reconcile',
    verified: false,
    forecast: 540,
    forecastDay: '2026-12-15',
  };
  const reviewed = deliveryContext(basis);
  assert.deepEqual(reviewed, {
    outcome: '60 → 15 minutes',
    source: 'Observation · revision 2 · observed 2026-12-01',
    test: 'Restore and reconcile',
    verified: false,
    forecast: '540 min forecast for 2026-01-01 – 2027-03-31 as of 2026-12-15',
  });
  assert.equal(deliveryContext({ ...basis, day: null }), null);
  assert.equal(deliveryContext({ ...basis, proof: null }), null);
  assert.equal(deliveryContext({ ...basis, observed: '2027-01-01' }), null);
  assert.equal(deliveryContext({ ...basis, forecastDay: '2026-12-22' })?.forecast, null);
  assert.equal(deliveryContext({ ...basis, forecast: -1 })?.forecast, null);
  assert.equal(deliveryContext({ ...basis, verified: true })?.verified, true);
});
