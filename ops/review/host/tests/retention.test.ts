import assert from 'node:assert/strict';
import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fixture } from '../../tests/ci-fixture.ts';
import { ensureStore } from '../store.ts';
import { makeStore } from './host-fixture.ts';

test('legacy archive is never upgraded into managed proof or overwritten', (t) => {
  const store = makeStore(t);
  const { receipt, boundary } = fixture();
  const { challenge } = receipt;
  store.saveEvidence(challenge, boundary);
  const reopened = ensureStore(store.root);
  assert.throws(() => reopened.loadManagedEvidence(challenge), /legacy/);
  assert.throws(() => reopened.loadObservation(challenge), /legacy/);
  assert.throws(() => reopened.loadResult(challenge), /legacy/);
  assert.throws(() => reopened.saveResult(challenge, { state: 'blocked' }), /legacy/);
  assert.throws(() => reopened.saveEvidence(challenge, { state: 'blocked' }));
  assert.deepEqual(reopened.loadEvidence(challenge), boundary);
});

test('immutable envelopes refuse substitution across challenges and kinds', (t) => {
  const store = makeStore(t);
  const challenge = 'b'.repeat(64);
  const other = 'a'.repeat(64);
  store.saveResult(challenge, { state: 'uncertain' });
  const path = (name: string) => join(store.root, 'evidence', name);
  copyFileSync(path(`${challenge}.result.json`), path(`${other}.result.json`));
  copyFileSync(path(`${challenge}.result.json`), path(`${challenge}.managed.json`));
  assert.throws(() => store.loadResult(other), /mismatch/);
  assert.throws(() => store.loadManagedEvidence(challenge), /mismatch/);
  assert.throws(() => store.saveResult(challenge, { state: 'blocked' }));
  assert.deepEqual(store.loadResult(challenge), { state: 'uncertain' });
});

test('a receipt alone cannot stand in for the pre-removal provider observation', (t) => {
  const store = makeStore(t);
  const {
    receipt,
    provider,
    boundary: { plan },
  } = fixture();
  assert.throws(
    () => store.saveManagedEvidence(receipt.challenge, { plan, receipt, provider }),
    /observation/,
  );
  assert.equal(store.loadManagedEvidence(receipt.challenge), null);
});
