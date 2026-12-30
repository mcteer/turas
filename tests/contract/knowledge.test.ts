import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { parseKnowledge, validKnowledgeReply } from '../../src/server/knowledge-contract.ts';

const subject = randomUUID();
const key = randomUUID();
const note = {
  version: 1,
  action: 'contribute',
  key,
  subject,
  audience: 'delivery',
  category: 'process',
  text: 'Outage drill',
  observed: '2026-12-20T08:30:00.000Z',
};
const query = {
  version: 1,
  action: 'search',
  subject,
  query: 'Approval outage',
  keys: ['SYN-OUTAGE-7'],
};
test('knowledge requests never accept caller authority or attachment payloads', () => {
  for (const input of [note, query]) {
    assert.deepEqual(parseKnowledge(input), input);
    for (const field of [
      'role',
      'actor',
      'workspace',
      'origin',
      'approval',
      'grant',
      'sourceIds',
      'url',
      'attachment',
      '__proto__',
    ])
      assert.equal(parseKnowledge({ ...input, [field]: 'injected' }), null);
  }
  for (const text of ['', '   ', '\ud800', 'x'.repeat(65537)])
    assert.equal(parseKnowledge({ ...note, text }), null);
  assert.equal(parseKnowledge({ ...query, keys: [''] }), null);
  assert.equal(parseKnowledge({ ...query, query: 'a'.repeat(501) }), null);
});
test('a decision identifies the displayed revision, digest and predecessor', () => {
  const decision = {
    version: 1,
    action: 'decide',
    key,
    subject,
    revision: randomUUID(),
    digest: '1'.repeat(64),
    expected: null,
    audience: 'delivery',
    decision: 'return',
    note: 'Verify the date.',
  };
  assert.deepEqual(parseKnowledge(decision), decision);
  for (const change of [
    { digest: '' },
    { expected: 'stale' },
    { note: '  ' },
    { note: 'x'.repeat(801) },
    { decision: 'publish' },
  ])
    assert.equal(parseKnowledge({ ...decision, ...change }), null);
});
test('receipt replies distinguish pending work from completion and contain no history', () => {
  const result = { status: 'partial', coverage: 'pending', receipt: key };
  assert.ok(validKnowledgeReply(result));
  for (const bad of [
    { ...result, status: 'complete' },
    { ...result, history: [] },
    { status: 'blocked', receipt: key },
    { status: 'complete' },
  ])
    assert.equal(validKnowledgeReply(bad), false);
});

test('replays require the same live server-derived purpose and customer grants', async () => {
  const { authorizeKnowledge } = await import('../../src/server/knowledge-policy.ts');
  const binding = {
    principal: randomUUID(),
    actor: randomUUID(),
    workspace: randomUUID(),
    role: 'Partner',
    policy: 1,
    access: 2,
    expires: 1000,
    subject,
    audiences: ['delivery'],
    permissions: ['contribute', 'search', 'receipt'],
  } as const;
  const input = parseKnowledge(note);
  assert.ok(input);
  assert.equal(authorizeKnowledge(input, binding, binding, 900), true);
  for (const changed of [
    { subject: randomUUID() },
    { workspace: randomUUID() },
    { actor: randomUUID() },
    { principal: randomUUID() },
    { access: 3 },
    { policy: 2 },
    { expires: 899 },
    { permissions: [] },
    { audiences: [] },
  ]) {
    assert.equal(authorizeKnowledge(input, binding, { ...binding, ...changed }, 900), false);
  }
  const search = parseKnowledge(query);
  assert.ok(search);
  assert.equal(
    authorizeKnowledge(search, binding, { ...binding, audiences: ['internal'] }, 900),
    false,
  );
  const inspect = parseKnowledge({
    version: 1,
    action: 'inspect',
    subject,
    revision: randomUUID(),
  });
  assert.ok(inspect);
  const elevated = { ...binding, permissions: ['inspect'] as const };
  assert.equal(authorizeKnowledge(inspect, elevated, elevated, 900), false);
});
