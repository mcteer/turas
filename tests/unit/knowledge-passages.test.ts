import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { hydrate, project, type Source } from '../../src/server/knowledge-passages.ts';

const source: Source = {
  id: randomUUID(),
  workspace: randomUUID(),
  customer: randomUUID(),
  audience: 'delivery',
  generation: randomUUID(),
  epoch: 1,
  policy: 2,
  active: true,
  expires: 2000,
  supported: true,
  units: [
    {
      id: 'one',
      kind: 'text',
      path: ['Operations'],
      warning: 'Keep a second reviewer.',
      text: 'Cafe\u0301',
    },
    { id: 'internal', kind: 'text', path: ['Admin'], text: 'private' },
  ],
  permitted: ['one'],
};
test('only permitted fields enter indexing and citations fail closed on changed originals', () => {
  const seen: string[] = [];
  const [passage] = project(source, 1000, (s) => {
    seen.push(s);
    return s.length;
  });
  assert.ok(seen.length > 0 && seen.every((s) => !s.includes('private')));
  assert.equal(passage.text, 'Café');
  assert.equal(hydrate(passage, source, 1000)?.[0].warning, source.units[0].warning);
  for (const change of [
    { active: false },
    { expires: 1000 },
    { policy: 3 },
    { generation: randomUUID() },
    { workspace: randomUUID() },
    { customer: randomUUID() },
    { permitted: [] },
    { supported: false },
    { epoch: 2 },
    { units: [{ ...source.units[0], text: 'Wrong' }] },
  ])
    assert.equal(hydrate(passage, { ...source, ...change }, 1000), null);
  assert.equal(hydrate(passage, null, 1000), null);
  assert.equal(hydrate({ ...passage, text: 'forged' }, source, 1000), null);
});
