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
