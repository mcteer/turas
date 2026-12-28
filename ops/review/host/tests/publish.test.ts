/** Historical publication records remain independently verifiable after host execution retires. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { type ManagedEvidence, managedReceiptDigest } from '../../ci.ts';
import { fixture } from '../../tests/ci-fixture.ts';
import { ensureStore, type PreRemovalObservation } from '../store.ts';
import { buildRequest, FIXED_NOW, makeStore } from './host-fixture.ts';

function observationFor(evidence: ManagedEvidence): PreRemovalObservation {
  const { plan, provider, receipt } = structuredClone(evidence);
  return {
    challenge: receipt.challenge,
    session: receipt.session,
    commands: receipt.commands,
    stoppedAt: receipt.retirement.stoppedAt,
    preparation: provider.preparation,
    verification: provider.verification,
    mounts: [],
    ports: [],
    credentials: [],
    snapshots: [],
    summary: receipt.summary,
    audit: {
      scope: {
        teamId: receipt.teamId,
        projectId: plan.projectId,
        invocationId: receipt.invocationId,
        attempt: receipt.attempt,
        challenge: receipt.challenge,
        name: receipt.session.name,
        sessionId: receipt.session.id,
        phase: 'stopped',
      },
      complete: true,
      writers: provider.writers,
      environment: {},
      resumed: false,
      canceled: false,
      commands: receipt.commands.map(({ id, sessionId, writer, sudo, name, args, cwd }) => ({
        id,
        sessionId,
        writer,
        sudo,
        name,
        args,
        cwd,
      })),
      uploadIds: [],
      transferredAt: receipt.session.transferredAt,
      denyAt: receipt.session.denyAt,
    },
  };
}

function archived() {
  const {
    receipt,
    provider,
    boundary: { plan },
  } = fixture();
  const evidence = { plan, receipt, provider };
  return { challenge: receipt.challenge, evidence, observation: observationFor(evidence) };
}

test('historical grant, observation, evidence and terminal result survive reopening without execution', (t) => {
  const store = makeStore(t);
  const { challenge, evidence, observation } = archived();
  const grant = { version: 1 as const, savedAt: FIXED_NOW, request: buildRequest() };
  store.saveGrant(grant);
  store.saveObservation(challenge, observation);
  store.saveManagedEvidence(challenge, evidence);
  const result = {
    state: 'published',
    status: 0,
    digest: managedReceiptDigest(evidence.receipt),
  } as const;
  store.saveResult(challenge, result);
  const reopened = ensureStore(store.root);
  assert.deepEqual(reopened.loadGrant(), grant);
  assert.deepEqual(reopened.loadObservation(challenge), observation);
  const retained = reopened.loadManagedEvidence(challenge);
  assert.deepEqual(retained, evidence);
  assert.equal(managedReceiptDigest(retained.receipt), result.digest);
  assert.throws(() => reopened.saveObservation(challenge, observation));
  assert.throws(() => reopened.saveManagedEvidence(challenge, retained));
  assert.throws(() => reopened.saveResult(challenge, { state: 'blocked' }));
  assert.deepEqual(reopened.loadResult(challenge), result);
  assert.deepEqual(reopened.loadManagedEvidence(challenge), retained);
});

test('historical publication rejects substituted observations, sessions, commands and provider facts', (t) => {
  const { challenge, evidence: retained, observation } = archived();
  const store = makeStore(t);
  assert.throws(() => store.saveObservation('f'.repeat(64), observation), /observation mismatch/);
  assert.throws(
    () =>
      store.saveObservation(challenge, {
        ...observation,
        audit: { ...observation.audit, scope: { ...observation.audit.scope, phase: 'running' } },
      }),
    /observation mismatch/,
  );
  assert.equal(store.loadObservation(challenge), null);
  for (const source of ['receipt', 'provider'] as const) {
    for (const field of ['commands', 'session']) {
      const changed = structuredClone(retained);
      const session = source === 'receipt' ? changed.receipt.session : changed.provider.sessions[0];
      if (field === 'commands') changed[source].commands[1].output = 'a'.repeat(64);
      else session.id = 'sbx_other123456789';
      const other = makeStore(t);
      other.saveObservation(challenge, observation);
      assert.throws(() => other.saveManagedEvidence(challenge, changed), /observation mismatch/);
    }
  }
  for (const difference of [
    { mounts: ['extra'] },
    { credentials: ['extra'] },
    { ports: [8080] },
    { snapshots: ['extra'] },
    { resumed: true },
    { canceled: true },
    { writers: ['other'] },
    { preparation: { mode: 'deny-all' } },
    { verification: { mode: 'custom' } },
  ]) {
    const changed = structuredClone(retained);
    Object.assign(changed.provider, difference);
    const other = makeStore(t);
    other.saveObservation(challenge, observation);
    assert.throws(() => other.saveManagedEvidence(challenge, changed), /observation mismatch/);
  }
});
