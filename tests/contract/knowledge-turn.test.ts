import { test } from 'node:test';
import { inspectSearch } from '../integration/knowledge-search.ts';

test('exact keys, stable ties, scope reservation, revision and byte limits', inspectSearch);

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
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
import { rankFixture, searchKnowledge } from '../../src/server/knowledge-search.ts';
import { knowledgeOracle } from '../integration/knowledge-oracle.ts';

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

test('solution turns combine scoped practice and delivery evidence despite stronger excluded matches', async () => {
  const { required, forbidden, text } = knowledgeOracle.question;
  const scope = randomUUID();
  const now = Date.parse('2026-12-30T00:00Z');
  const vector = (second: number) => [1, second, ...Array(1534).fill(0)];
  const docs = [...required, ...forbidden].map((name, i) => ({
    id: randomUUID(),
    name,
    scope: i === 1 ? 'shared' : 'delivery',
    eligible: i < 2,
    keys: [],
    vector: vector(i < 2 ? 1 : 0),
    text:
      i === 0
        ? 'Procurement requires a second approver.'
        : i === 1
          ? 'Rehearse escalation first.'
          : text,
  }));
  const generation = randomUUID();
  const load = async () => {
    const { passages } = rankFixture(
      docs,
      {
        workspace: scope,
        generation,
        scopes: ['delivery', 'shared'],
        query: text,
        keys: [],
        floor: 0.45,
      },
      vector(0),
    );
    return passages.map(({ id, revision, text }) => ({
      id,
      revision,
      text,
      digest: createHash('sha256').update(text).digest('hex'),
      epoch: 1,
      version: '1.2.0',
      verified: now,
      expires: null,
      conflict: false,
      applicable: true,
      warning: '',
    }));
  };
  for (const turn of [randomUUID(), randomUUID()]) {
    const question = { scope, turn, solution: true, version: '1.2.0', urgent: false };
    const ports = {
      clock: () => now,
      authorized: () => true,
      load,
      discover: async () => ({ turn, scope, checked: now, complete: true }),
    };
    const answer = await releaseKnowledge(question, ports);
    assert.equal(answer.status, 'complete');
    assert.deepEqual(
      answer.items.map((item) => docs.find((d) => d.id === item.id)?.name).sort(),
      [...required].sort(),
    );
    assert.deepEqual(await releaseKnowledge({ ...question, scope: null }, ports), {
      status: 'general',
    });
  }
});
