import assert from 'node:assert/strict';
import test from 'node:test';
import {
  openBudget,
  primaryDeadline,
  remaining,
  reserve,
  settle,
  waiting,
} from '../../src/server/run-budget.ts';

for (const [kind, attempts, research, price, ms] of [
  ['account', 4, 0, 250000, 20000],
  ['research', 12, 10, 2000000, 100000],
  ['plan', 20, 16, 5000000, 180000],
] as const)
  test(kind + ' reserves every dimension up front without increasing the envelope', () => {
    const initial = openBudget(kind, 100);
    assert.deepEqual(remaining(initial, 100), { attempts, research, micros: price, ms });
    assert.equal(reserve(initial, 's', [price + 1], 0, 101), null);
    assert.equal(reserve(initial, 's', [price], research + 1, 101), null);
    assert.equal(reserve(initial, 's', [price], 0, 100 + ms), null);
    assert.equal(reserve(initial, 's', [1, 1, 1], 0, 100), null);
    assert.equal(reserve(initial, 's', [-1], 0, 100), null);
    const full = reserve(initial, 's', [price - 1, 1], research, 100);
    assert.ok(full);
    assert.equal(reserve(full, 's', [1], 0, 100), null);
    assert.equal(reserve(full, 'other', [1], 0, 100), null);
    const held = settle(full, 's', 1, 'unknown');
    assert.ok(held);
    assert.equal(remaining(held, 101).micros, 0);
    const paid = settle(structuredClone(held), 's', 1, 10);
    assert.ok(paid);
    assert.equal(remaining(paid, 102).micros, price - 11);
    assert.equal(settle(paid, 's', 1, 2), null);
    assert.equal(settle(paid, 's', 2, 2), null);
    assert.equal(remaining(paid, 100 + ms).ms, 0);
    let current = initial;
    for (let i = 0; i < attempts; i++) {
      const next = reserve(current, 's' + i, [1], 0, 101);
      assert.ok(next);
      current = next;
    }
    assert.equal(reserve(current, 'over', [1], 0, 102), null);
  });
test('human wait uses wall time, never extends the original deadline', () => {
  const initial = openBudget('account', 0);
  const paused = waiting(initial, 100, true);
  assert.ok(paused);
  assert.equal(reserve(paused, 's', [1], 0, 101), null);
  const resumed = waiting(paused, 5100, false);
  assert.ok(resumed);
  assert.equal(remaining(resumed, 5101).ms, 14899);
  assert.equal(resumed.humanMs, 5000);
  assert.equal(waiting(paused, 20000, false), null);
  assert.equal(reserve(resumed, 's', [1], 0, 5099), null);
});
test('protect final validation and the greater of backup time and one third', () => {
  assert.equal(primaryDeadline(100, 1050, 50, 100), 700);
  assert.equal(primaryDeadline(100, 1050, 50, 500), 500);
  assert.equal(primaryDeadline(100, 1050, 50, 900), null);
  assert.equal(primaryDeadline(100, 1050, -1, 10), null);
});
