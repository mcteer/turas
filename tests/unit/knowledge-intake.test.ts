import assert from 'node:assert/strict';
import test from 'node:test';
import { eligibleOrigin } from '../../src/server/knowledge-context.ts';

test('user content relayed through research never skips pending review', () => {
  assert.equal(eligibleOrigin('User', 'relayed', true, 'delivery'), 'pending');
  assert.equal(eligibleOrigin('Partner', 'original', false, 'delivery'), 'pending');
  assert.equal(eligibleOrigin('Admin', 'original', false, 'internal'), 'exempt');
  assert.equal(eligibleOrigin('User', 'research', false, 'internal'), 'pending');
  assert.equal(eligibleOrigin('User', 'research', true, 'internal'), 'exempt');
  assert.equal(eligibleOrigin('Admin', 'original', true, 'shared'), 'pending');
});

import { randomUUID } from 'node:crypto';
import { intake } from '../../src/server/knowledge-context.ts';
import type { KnowledgeGrant } from '../../src/server/knowledge-policy.ts';

const now = Date.parse('2026-12-30T00:00:00Z');
const user: KnowledgeGrant = {
  workspace: randomUUID(),
  actor: randomUUID(),
  principal: randomUUID(),
  subject: randomUUID(),
  role: 'User',
  policy: 1,
  access: 1,
  expires: now + 1000,
  audiences: ['delivery', 'internal'],
  permissions: ['contribute', 'receipt'],
};
const note = {
  action: 'contribute',
  version: 1,
  key: randomUUID(),
  subject: user.subject,
  audience: 'delivery',
  category: 'process',
  observed: '2026-12-20T08:30:00.000Z',
  text: 'Outage drill',
};
test('only a current authorized contribution reaches storage and replays its own receipt', async () => {
  let current: KnowledgeGrant | null = user;
  const receipt = randomUUID();
  const writes = new Map<string, string>();
  const submit = intake(
    user,
    () => now,
    async (work) =>
      work({
        lock: async () => current,
        apply: async (command) => {
          if (writes.has(command.key) && writes.get(command.key) !== command.digest) return null;
          writes.set(command.key, command.digest);
          return { receipt, audience: 'delivery', policy: 1, access: 1 };
        },
        receipt: async (key) =>
          writes.has(key) ? { receipt, audience: 'delivery', policy: 1, access: 1 } : null,
      }),
  );
  const expected = { status: 'partial', coverage: 'pending', receipt };
  const denied = { status: 'blocked' };
  assert.deepEqual(await submit({ ...note, origin: 'research' }), denied);
  assert.deepEqual(await submit({ ...note, subject: randomUUID() }), denied);
  assert.deepEqual(await submit({ ...note, observed: '2027-01-01T00:00:00.000Z' }), denied);
  assert.equal(writes.size, 0);
  assert.deepEqual(await submit(note), expected);
  assert.deepEqual(await submit({ ...note }), expected);
  assert.deepEqual(await submit({ ...note, audience: 'internal' }), denied);
  assert.equal(writes.size, 1);
  const poll = { action: 'receipt', version: 1, key: note.key, subject: user.subject };
  assert.deepEqual(await submit(poll), expected);
  for (current of [
    { ...user, access: 2 },
    { ...user, policy: 2 },
    { ...user, expires: now },
    null,
  ]) {
    assert.deepEqual(await submit(note), denied);
    assert.deepEqual(await submit(poll), denied);
  }
});
