import { test } from 'node:test';
import { inspectSearch } from '../integration/knowledge-search.ts';

test('exact keys, stable ties, scope reservation, revision and byte limits', inspectSearch);

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { releaseKnowledge } from '../../src/server/knowledge-delivery.ts';

test('solution follow-ups require new discovery and current authority through release', async () => {
  const now = Date.parse('2026-12-30T12:00Z');
  const ref = {
    id: randomUUID(),
    epoch: 1,
    text: 'Approved exception',
    revision: randomUUID(),
    digest: 'f19d07fa152380536376394db017a21a41962dc36e518246186c2efaf6e2d57b',
    version: '1.2.0',
    verified: now - 60000,
    expires: now + 60000,
    conflict: false,
    applicable: true,
    warning: 'Only after the drill.',
  };
  const question = {
    scope: randomUUID(),
    turn: randomUUID(),
    version: '1.2.0',
    solution: true,
    urgent: false,
  };
  let current = true;
  const ports = {
    clock: () => now,
    authorized: () => current,
    discover: async () => ({
      turn: question.turn,
      scope: question.scope,
      complete: true,
      checked: now,
    }),
    load: async () => [ref],
  };
  const first = await releaseKnowledge(question, ports);
  assert.equal(first.status, 'complete');
  assert.equal(
    (await releaseKnowledge({ ...question, turn: randomUUID() }, ports)).status,
    'partial',
  );
  assert.equal((await releaseKnowledge({ ...question, scope: null }, ports)).status, 'general');
  for (const change of [
    { expires: now },
    { text: 'Substituted wording' },
    { digest: '0'.repeat(64) },
    { applicable: false },
    { version: '1.2.1' },
    { conflict: true },
    { verified: now - 8 * 86400000 },
  ])
    assert.equal(
      (await releaseKnowledge(question, { ...ports, load: async () => [{ ...ref, ...change }] }))
        .status,
      'partial',
    );
  // A withdrawal between selection and release invalidates the entire answer.
  const selected = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let removed = false;
  const delivery = releaseKnowledge(question, {
    ...ports,
    load: async () => {
      const found = removed ? [] : [ref];
      selected.resolve();
      await resume.promise;
      return found;
    },
  });
  await selected.promise;
  removed = true;
  resume.resolve();
  assert.deepEqual(await delivery, { status: 'blocked' });
  assert.deepEqual(
    await releaseKnowledge(question, {
      ...ports,
      load: async () => {
        current = false;
        return [ref];
      },
    }),
    { status: 'blocked' },
  );
});

import type { Client } from 'pg';
import { searchKnowledge } from '../../src/server/knowledge-search.ts';

test('a full key window discloses truncation even without a text query', async () => {
  const client = {
    query: async () => ({
      rows: Array.from({ length: 31 }, (_, i) => ({
        id: String(i),
        revision: String(i),
        body: 'match',
        keys: ['exact'],
        lexical: 0,
        semantic: null,
      })),
    }),
  } as unknown as Client;
  const result = await searchKnowledge(client, 'session', 'subject', {
    workspace: 'w',
    generation: 'g',
    scopes: ['delivery'],
    query: '',
    keys: ['exact'],
    floor: 0.45,
  });
  assert.equal(result.keyed.length, 30);
  assert.ok(result.gaps.includes('overflow'));
});
