import assert from 'node:assert/strict';
import test from 'node:test';
import { admissionFor, saveGrant } from '../admission.ts';
import { FIXED_NOW, buildRequest, makeStore } from './host-fixture.ts';

test('a missing grant admits nothing', async (t) => {
  const admission = admissionFor(makeStore(t), () => FIXED_NOW);
  assert.equal(await admission(AbortSignal.timeout(1_000)), null);
});

test('an active grant returns the same stored request', async (t) => {
  const store = makeStore(t);
  const request = buildRequest();
  saveGrant(store, request, () => FIXED_NOW);
  const admitted = await admissionFor(store, () => FIXED_NOW)(AbortSignal.timeout(1_000));
  assert.deepEqual(admitted, request);
});

test('an expired grant admits nothing', async (t) => {
  const store = makeStore(t);
  const request = buildRequest({ expires: FIXED_NOW });
  saveGrant(store, request, () => FIXED_NOW - 1);
  assert.equal(await admissionFor(store, () => FIXED_NOW)(AbortSignal.timeout(1_000)), null);
});

test('a request outside its issuance window admits nothing', async (t) => {
  const store = makeStore(t);
  // requestedAt before issuance
  saveGrant(
    store,
    buildRequest({ issued: FIXED_NOW - 1_000, requestedAt: FIXED_NOW - 5_000 }),
    () => FIXED_NOW,
  );
  assert.equal(await admissionFor(store, () => FIXED_NOW)(AbortSignal.timeout(1_000)), null);
  // requestedAt at or beyond expiry
  const other = makeStore(t);
  saveGrant(
    other,
    buildRequest({ issued: FIXED_NOW - 10_000, expires: FIXED_NOW - 1_000, requestedAt: FIXED_NOW - 1_000 }),
    () => FIXED_NOW,
  );
  assert.equal(await admissionFor(other, () => FIXED_NOW)(AbortSignal.timeout(1_000)), null);
});

test('an aborted signal fails closed', async (t) => {
  const store = makeStore(t);
  saveGrant(store, buildRequest(), () => FIXED_NOW);
  await assert.rejects(admissionFor(store, () => FIXED_NOW)(AbortSignal.abort()));
});