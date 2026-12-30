import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { parseKnowledge } from '../../src/server/knowledge-contract.ts';
import { canDecide, reviewPage } from '../../src/server/knowledge-review.ts';

const actor = randomUUID(),
  subject = randomUUID(),
  revision = randomUUID();
const decision = {
  version: 1,
  subject,
  key: randomUUID(),
  action: 'decide',
  decision: 'approve',
  revision,
  expected: null,
  digest: 'a'.repeat(64),
  audience: 'delivery',
  note: '',
} as const;
const row = {
  revision,
  subject,
  expected: null,
  digest: decision.digest,
  audience: 'delivery',
  state: 'pending',
  author: randomUUID(),
  category: 'Process',
  observed: '2026-03-01T00:00:00.000Z',
  body: 'Procurement',
  number: 1,
  history: [],
  prior: null,
} as const;
test('exact Admin review blocks changed heads, altered content and self review', () => {
  assert.ok(canDecide(actor, row, decision));
  for (const change of [
    { author: actor },
    { expected: randomUUID() },
    { digest: 'b'.repeat(64) },
    { audience: 'shared' },
    { subject: randomUUID() },
    { state: 'active' },
  ])
    assert.ok(!canDecide(actor, { ...row, ...change }, decision));
  for (const action of ['return', 'remove'] as const) {
    for (const note of ['', '  ', 'x'.repeat(801)])
      assert.equal(parseKnowledge({ ...decision, decision: action, note }), null);
    const reason = { ...decision, decision: action, note: 'Incomplete source' };
    assert.ok(!canDecide(actor, { ...row, author: actor }, reason));
    assert.equal(
      canDecide(actor, { ...row, author: actor, state: 'active' }, reason),
      action === 'remove',
    );
  }
});
test('review filters preserve the unfiltered authorized pending total', () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({
    ...row,
    revision: randomUUID(),
    category: i ? 'Process' : 'Other',
  }));
  const list = {
    version: 1,
    subject,
    action: 'list',
    tab: 'pending',
    page: 0,
    filters: { category: 'Process' },
  } as const;
  assert.deepEqual(reviewPage(rows, list), { pending: 10, total: 9, items: rows.slice(1, 9) });
  assert.equal(reviewPage(rows, { ...list, page: 1 }).items.length, 1);
  assert.throws(() => reviewPage(rows, { ...list, filters: { from: '2026-02-31' } }));
  assert.throws(() =>
    reviewPage(rows, { ...list, filters: { from: '2026-03-02', to: '2026-03-01' } }),
  );
});

import { verifyReplay } from '../../src/server/knowledge-generation.ts';

test('a shadow cannot cut over after missed, duplicated or out-of-order events', () => {
  assert.deepEqual(
    verifyReplay(3, 6, [
      { sequence: 4, source: 'a' },
      { sequence: 5, source: 'b' },
      { sequence: 6, source: 'a' },
    ]),
    ['a', 'b'],
  );
  for (const changes of [[4, 6], [4, 4, 6], [4, 6, 5], []])
    assert.throws(() =>
      verifyReplay(
        3,
        6,
        changes.map((sequence) => ({ sequence, source: 'a' })),
      ),
    );
  assert.throws(() => verifyReplay(6, 5, []));
});

import { preparePractice } from '../../src/server/knowledge-review.ts';
import { countTokens } from '../../src/worker/knowledge-tokenizer.ts';

test('approval preparation preserves every grapheme in multi-passage text', () => {
  const body = 'Check the cafe\u0301 owner. '.repeat(450);
  const points = Array.from(body);
  const spans = preparePractice({ revision, body });
  assert.ok(spans.length > 1);
  assert.equal(spans.map(([start, end]) => points.slice(start, end).join('')).join(''), body);
  for (const [start, end] of spans) {
    const normalized = points.slice(start, end).join('').normalize('NFC');
    assert.ok(
      start < end && Array.from(normalized).length <= 2000 && countTokens(normalized) <= 512,
    );
    assert.ok(!normalized.startsWith('\u0301'));
  }
});
