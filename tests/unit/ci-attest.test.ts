import assert from 'node:assert/strict';
import test from 'node:test';
import { sendCiAttestation } from '../../scripts/baseline/ci-attest.ts';

const sha = 'a'.repeat(40);
const projection = 'b'.repeat(64);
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
