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
