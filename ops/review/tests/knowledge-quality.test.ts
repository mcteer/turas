import { test } from 'node:test';
import assert from 'node:assert/strict';
import { score, chooseFloor } from '../knowledge-quality.ts';
const labels = [
  {
    allowed: ['a', 'b'],
    kind: 'literal',
    id: 'one',
    gold: ['a', 'b'],
    keyGold: ['b'],
    forbidden: ['c'],
  },
  { allowed: ['d'], kind: 'text-only', id: 'two', gold: ['d'], keyGold: [], forbidden: [] },
  { allowed: [], kind: 'denied', id: 'three', gold: [], keyGold: [], forbidden: ['b'] },
];
const answers = [
  { id: 'one', passages: ['a', 'b'], keys: ['b'], asserted: false },
  { id: 'two', passages: ['d'], keys: [], asserted: false },
  { id: 'three', passages: [], keys: [], asserted: false },
];
test('distinct per-query recall, explicit keys and hard safety gates', () => {
  const full = score(labels, answers);
  assert.equal(full.pass, true);
  assert.equal(
    score(labels, [{ ...answers[0], passages: ['a', 'b', 'unknown'] }, ...answers.slice(1)]).pass,
    false,
  );
  const missed = score(labels, [answers[0], { ...answers[1], passages: [] }, answers[2]]);
  assert.equal(missed.recall, 0.5);
  assert.equal(missed.pass, false);
  for (const update of [{ keys: [] }, { passages: ['b', 'a', 'c'] }, { passages: ['a', 'a'] }]) {
    assert.equal(score(labels, [{ ...answers[0], ...update }, ...answers.slice(1)]).pass, false);
  }
  assert.equal(
    score(labels, [answers[0], answers[1], { ...answers[2], asserted: true }]).pass,
    false,
  );
  assert.throws(() => score([], []));
  assert.throws(() => score(labels, answers.slice(0, 2)));
  assert.throws(() => score(labels, [answers[0], answers[1], answers[1]]));
  assert.equal(chooseFloor([full, full, full, missed, missed]), 0.25);
  assert.throws(() => chooseFloor([full]));
  assert.throws(() => chooseFloor(Array(5).fill(missed)));
});
