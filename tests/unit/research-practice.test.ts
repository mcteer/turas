import assert from 'node:assert/strict';
import test from 'node:test';
import { practiceReview } from '../../src/server/research-practice.ts';
import { id } from '../integration/research-oracle.ts';

const now = Date.parse('2026-12-10T00:00:00Z');
const routine = {
  turn: id(9),
  subject: id(6),
  version: '1.2.0',
  topic: id(1),
  urgency: 'routine',
} as const;
const source = {
  subject: null,
  topic: id(1),
  version: '1.2.0',
  source: id(2),
  revision: id(3),
  state: 'active',
  observed: now - 604800000,
  checked: null,
  reviewAfter: null,
  position: 'use',
} as const;
const visible = () => true;
test('exactly seven days remains usable and a due review cannot reset observation time', () => {
  const review = (patch: object) =>
    practiceReview(routine, [{ ...source, ...patch }], now, visible);
  assert.deepEqual(review({})?.shared, [source.revision]);
  for (const patch of [
    { observed: source.observed - 1 },
    { reviewAfter: now },
    { observed: null },
    { observed: now + 1 },
    { version: '1.2.1' },
    { state: 'pending' },
  ])
    assert.equal(review(patch)?.research, true);
  assert.equal(review({ observed: 1, checked: now - 1 })?.research, false);
  assert.equal(source.checked, null);
});
test('urgent checks cannot inherit prior verification and overdue references deduplicate', () => {
  for (const urgency of ['security', 'latest', 'breaking', 'deprecated', 'failure'] as const) {
    const result = practiceReview({ ...routine, urgency }, [source], now, visible);
    assert.equal(result?.research, true);
  }
  const overdue = { ...source, reviewAfter: now - 1 };
  assert.equal(practiceReview(routine, [overdue, overdue], now, visible)?.due.length, 1);
});
test('preserve a scoped exception without exposing a sibling or a withdrawn source', () => {
  const exception = { ...source, subject: id(6), revision: id(4), position: 'avoid' };
  const result = practiceReview(
    routine,
    [source, exception, { ...exception, subject: id(7), revision: id(5) }],
    now,
    visible,
  );
  assert.deepEqual(result?.customer, [id(4)]);
  assert.equal(result?.conflict, true);
  assert.equal(result?.research, true);
  assert.deepEqual(
    practiceReview({ ...routine, subject: null }, [source, exception], now, visible)?.customer,
    [],
  );
  assert.equal(
    practiceReview(routine, [source, exception], now, (k) => k === id(3))?.conflict,
    false,
  );
  assert.equal(practiceReview(routine, [], now, visible)?.research, true);
});
