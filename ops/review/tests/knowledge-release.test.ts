import assert from 'node:assert/strict';
import test from 'node:test';
import { qualifyComparison } from '../knowledge-release.ts';
import { floors } from '../knowledge-quality.ts';
const candidate = 'a'.repeat(40),
  operator = 'b'.repeat(40);
const ok = {
  pass: true,
  questions: 10,
  keys: 2,
  keyHits: 2,
  recall: 0.9,
  prohibited: 0,
  unsupported: 0,
  extra: 0,
  keyOnly: 1,
  denied: 1,
  textOnly: 1,
  irrelevant: 10,
  empty: 2,
};
const dev = {
  candidate,
  operator,
  choices: [...floors],
  results: floors.map(() => ({ ...ok })),
  floor: 0.45,
};
const final = { ...dev, choices: [0.45], results: [ok] };
test('qualification requires both comparisons on the same frozen candidate and highest passing development floor', () => {
  assert.equal(qualifyComparison(dev, final, candidate, operator), 0.45);
  for (const change of [
    { candidate: operator },
    { operator: candidate },
    { results: [] },
    { choices: [0.25] },
    { floor: 0.35 },
    { results: [ok, ok] },
  ]) {
    assert.throws(() => qualifyComparison(dev, { ...final, ...change }, candidate, operator));
  }
  for (const change of [
    { pass: false },
    { questions: 0 },
    { recall: 0.89 },
    { empty: 0 },
    { keys: 0 },
    { keyHits: 1 },
    { prohibited: 1 },
    { unsupported: 1 },
    { extra: 1 },
    { irrelevant: NaN },
  ]) {
    assert.throws(() =>
      qualifyComparison(dev, { ...final, results: [{ ...ok, ...change }] }, candidate, operator),
    );
  }
  assert.throws(() => qualifyComparison({ ...dev, results: [] }, final, candidate, operator));
});
