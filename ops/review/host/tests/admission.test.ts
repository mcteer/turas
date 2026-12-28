import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { hostCommand } from '../cli.ts';
import { admissionFor, saveGrant } from '../admission.ts';
import { FIXED_NOW, buildRequest, makeStore } from './host-fixture.ts';
import { nativeRequest } from './native-fixture.ts';

test('a missing grant admits nothing', async (t) => {
  const admission = admissionFor(makeStore(t), () => FIXED_NOW);
  assert.equal(await admission(AbortSignal.timeout(1_000)), null);
});

test('an active grant returns the same stored request', async (t) => {
  const store = makeStore(t);
  const request = nativeRequest();
  saveGrant(store, request, () => FIXED_NOW);
  const admitted = await admissionFor(store, () => FIXED_NOW)(AbortSignal.timeout(1_000));
  assert.deepEqual(admitted, request);
});

test('an expired grant admits nothing', async (t) => {
  const store = makeStore(t);
  const request = nativeRequest({ expires: FIXED_NOW });
  saveGrant(store, request, () => FIXED_NOW - 1);
  assert.equal(await admissionFor(store, () => FIXED_NOW)(AbortSignal.timeout(1_000)), null);
});

test('a request outside its issuance window admits nothing', async (t) => {
  for (const request of [
    nativeRequest({ issued: FIXED_NOW - 1000, requestedAt: FIXED_NOW - 5000 }),
    nativeRequest({ expires: FIXED_NOW - 1000, requestedAt: FIXED_NOW - 1000 }),
    nativeRequest({ requestedAt: FIXED_NOW + 1 }),
  ]) {
    const store = makeStore(t);
    assert.throws(() => saveGrant(store, request, () => FIXED_NOW));
    store.saveGrant({ version: 1, savedAt: FIXED_NOW, request });
    assert.equal(await admissionFor(store, () => FIXED_NOW)(AbortSignal.timeout(1000)), null);
  }
});

test('an aborted signal fails closed', async (t) => {
  const store = makeStore(t);
  saveGrant(store, nativeRequest(), () => FIXED_NOW);
  await assert.rejects(admissionFor(store, () => FIXED_NOW)(AbortSignal.abort()));
});

test('issue admits a native grant without execution settings and rejects historical or incomplete plans', async (t) => {
  const now = Date.now();
  const request = nativeRequest({ issued: now - 5000, requestedAt: now, expires: now + 60000 });
  const store = makeStore(t);
  const file = join(store.root, 'request.json');
  const issue = (data: unknown) => {
    writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
    return hostCommand(['issue', '--store', store.root, '--request', file]);
  };
  for (const plan of [
    buildRequest().plan,
    { ...request.plan, image: 'retired' },
    { ...request.plan, reference: 'invalid' },
    { ...request.plan, projectId: 'other' },
    { projectId: request.plan.projectId },
  ]) await assert.rejects(issue({ ...request, plan }));
  await assert.rejects(issue({ ...request, approved: { ...request.approved, controls: '' } }));
  assert.equal(store.loadGrant(), null);
  assert.equal(await issue(request), 0);
  assert.deepEqual(store.loadGrant()?.request, request);
});

test('historical grants remain readable but cannot be admitted or reissued', async (t) => {
  const store = makeStore(t);
  const request = buildRequest();
  store.saveGrant({ version: 1, savedAt: FIXED_NOW, request });
  assert.deepEqual(store.loadGrant()?.request, request);
  assert.equal(await admissionFor(store, () => FIXED_NOW)(AbortSignal.timeout(1000)), null);
  assert.throws(() => saveGrant(store, request, () => FIXED_NOW));
});
