import assert from 'node:assert/strict';
import test from 'node:test';
import { matchingEvidence } from '../integration/view-scope.ts';

test('a shared denial, missing fact or different observation cannot establish channel parity', () => {
  const fact = {
    status: 'recovery-closed',
    observedAt: '2026-02-02T12:00:00Z',
    proofNeeded: 'Rollback',
  } as const;
  const card = { status: 'complete', delivery: [fact] } as const;
  const denied = { status: 'unavailable' } as const;
  assert.equal(matchingEvidence(card, structuredClone(card)), true);
  assert.equal(matchingEvidence(denied, denied), false);
  assert.equal(matchingEvidence(card, denied), false);
  assert.equal(
    matchingEvidence(card, {
      ...card,
      delivery: [{ ...fact, observedAt: '2026-02-03T12:00:00Z' }],
    }),
    false,
  );
  assert.equal(matchingEvidence({ ...card, delivery: [] }, { ...card, delivery: [] }), false);
});
