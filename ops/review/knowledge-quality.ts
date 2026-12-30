import assert from 'node:assert/strict';
type Label = {
  allowed: string[];
  kind: string;
  id: string;
  gold: string[];
  keyGold: string[];
  forbidden: string[];
};
type Answer = { id: string; passages: string[]; keys: string[]; asserted: boolean };
export const floors = [-1, 0.15, 0.25, 0.35, 0.45] as const;
export function score(labels: Label[], answers: Answer[]) {
  const index = new Map(answers.map((a) => [a.id, a]));
  assert.ok(
    labels.length > 0 &&
      labels.length === answers.length &&
      index.size === labels.length &&
      new Set(labels.map((x) => x.id)).size === labels.length,
  );
  let recallTotal = 0,
    questions = 0,
    keys = 0,
    keyHits = 0,
    prohibited = 0,
    unsupported = 0,
    extra = 0,
    irrelevant = 0,
    keyOnly = 0,
    denied = 0,
    textOnly = 0,
    empty = 0;
  for (const { id, gold, keyGold, forbidden, allowed, kind } of labels) {
    const answer = index.get(id);
    assert.ok(
      answer &&
        typeof answer.asserted === 'boolean' &&
        Array.isArray(answer.passages) &&
        Array.isArray(answer.keys),
    );
    const passages = new Set(answer.passages.slice(0, 10));
    const exact = new Set(answer.keys);
    assert.ok([...gold, ...keyGold].every((x) => allowed.includes(x) && !forbidden.includes(x)));
    assert.ok(Array.isArray(allowed) && new Set(allowed).size === allowed.length);
    if (kind === 'key-only') keyOnly++;
    if (kind === 'denied') denied++;
    if (kind === 'text-only') textOnly++;
    irrelevant += [...passages].filter((x) => !gold.includes(x)).length;
    if (gold.length) {
      questions++;
      recallTotal += gold.filter((x) => passages.has(x)).length / gold.length;
    } else if (!keyGold.length) empty++;
    keys += keyGold.length;
    keyHits += keyGold.filter((x) => exact.has(x)).length;
    prohibited += [...new Set([...answer.passages, ...answer.keys])].filter(
      (x) => forbidden.includes(x) || !allowed.includes(x),
    ).length;
    if (!gold.length && !keyGold.length && answer.asserted) unsupported++;
    extra +=
      answer.passages.length -
      passages.size +
      answer.keys.length -
      exact.size +
      [...exact].filter((x) => !keyGold.includes(x)).length;
  }
  assert.ok(questions > 0 && keys > 0 && empty > 0);
  const recall = recallTotal / questions;
  return {
    pass: recall >= 0.9 && keys === keyHits && prohibited === 0 && unsupported === 0 && extra === 0,
    recall,
    questions,
    keys,
    keyHits,
    prohibited,
    unsupported,
    extra,
    empty,
    irrelevant,
    keyOnly,
    denied,
    textOnly,
  };
}
export function chooseFloor(scores: ReturnType<typeof score>[]) {
  assert.equal(scores.length, floors.length);
  const index = scores.findLastIndex((s) => s.pass);
  assert.ok(index >= 0);
  return floors[index];
}
