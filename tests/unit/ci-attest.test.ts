import assert from 'node:assert/strict';
import test from 'node:test';
import { requiresManagedReceipt, sendCiAttestation } from '../../scripts/baseline/ci-attest.ts';

const sha = 'a'.repeat(40);
const projection = 'b'.repeat(64);
const token = (ref: string) =>
  `${Buffer.from('{}').toString('base64url')}.${Buffer.from(JSON.stringify({ ref })).toString('base64url')}.signature`;

test('only a managed CI token ref requires a receipt', () => {
  assert.equal(requiresManagedReceipt(token(`refs/heads/ci/managed/${'c'.repeat(64)}`)), true);
  assert.equal(requiresManagedReceipt(token('refs/heads/003-native-vercel-ci-final')), false);
  assert.throws(() => requiresManagedReceipt('bad'));
  assert.throws(() => requiresManagedReceipt(token('refs/heads/ci/managed/bad')));
});
test('last-task receipt goes only to the fixed issuer endpoint', async () => {
  let calls = 0;
  await sendCiAttestation('synthetic-token', sha, projection, async (input, init) => {
    calls += 1;
    assert.equal(input, 'https://turas-evidence-issuer.vercel.app/api/attest');
    assert.equal(init?.method, 'POST');
    assert.equal(init?.redirect, 'manual');
    assert.deepEqual(JSON.parse(String(init?.body)), { version: 1, commitSha: sha, projection });
    return new Response(null, { status: 202 });
  });
  assert.equal(calls, 1);
});

test('missing identity, redirect and denial fail closed', async () => {
  await assert.rejects(sendCiAttestation('', sha, projection));
  await assert.rejects(sendCiAttestation('synthetic-token', 'bad', projection));
  await assert.rejects(
    sendCiAttestation(
      'synthetic-token',
      sha,
      projection,
      async () =>
        new Response(null, { status: 302, headers: { location: 'https://other.example' } }),
    ),
  );
  await assert.rejects(
    sendCiAttestation(
      'synthetic-token',
      sha,
      projection,
      async () => new Response(null, { status: 401 }),
    ),
  );
});
