import assert from 'node:assert/strict';
import { type Candidate, rank } from '../../src/server/knowledge-search.ts';
export function inspectSearch() {
  const passage = (id: string, scope: string, revision = id): Candidate => ({
    id,
    scope,
    revision,
    workspace: 'w',
    generation: 'g',
    eligible: true,
    text: 'outage response',
    keys: [],
    semantic: 0.91,
    lexical: 2,
  });
  const near = { ...passage('near', 'A'), keys: ['product-v1.2.1'] };
  const exact = {
    ...passage('exact', 'A'),
    text: 'unrelated',
    keys: ['product-v1.2.0'],
    lexical: 0,
    semantic: -1,
  };
  const rows = [
    near,
    exact,
    ...Array.from({ length: 14 }, (_, i) => passage('p' + i, 'A', i < 4 ? 'revision' : 'x' + i)),
    passage('shared', 'B'),
    passage('wrong', 'C'),
    { ...passage('blocked', 'A'), eligible: false },
    { ...passage('stale', 'A'), generation: 'old' },
  ];
  const input = {
    workspace: 'w',
    generation: 'g',
    scopes: ['A', 'B'],
    keys: ['product-v1.2.0'],
    query: 'outage',
    floor: 0.25,
  };
  const result = rank(rows, input);
  assert.deepEqual(result, rank([...rows].reverse(), input));
  assert.deepEqual(
    result.keyed.map((x) => x.id),
    ['exact'],
  );
  assert.equal(result.passages.length, 10);
  assert.ok(result.passages.some((p) => p.scope === 'B'));
  assert.ok(result.passages.every((p) => !['stale', 'blocked', 'wrong', 'exact'].includes(p.id)));
  assert.ok(result.passages.filter((p) => p.revision === 'revision').length <= 2);
  assert.ok(result.gaps.includes('overflow'));
  const huge = rank([{ ...near, text: '🧭'.repeat(7000) }], input);
  assert.ok(Buffer.byteLength(JSON.stringify(huge)) <= 24576 && huge.gaps.includes('overflow'));
  assert.throws(() => rank(rows, { ...input, query: 'x'.repeat(501) }));
}
