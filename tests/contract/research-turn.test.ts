import assert from 'node:assert/strict';
import test from 'node:test';
import { expansionDecision } from '../../src/server/run-binding.ts';
import { researchOwners } from '../../src/server/run-session.ts';
import { id } from '../integration/research-oracle.ts';
import { expansion } from '../integration/research-turn.ts';

test('every solution request gets a fresh risk check independently of page', () => {
  for (const intent of ['solution', 'comparison', 'troubleshooting', 'follow-up', 'expansion']) {
    const order = researchOwners(intent);
    assert.equal(order?.fresh, true);
    assert.deepEqual(order?.waves, [
      ['customer-recon', 'product-capabilities'],
      ['best-practices'],
      ['solution-builder'],
    ]);
  }
  assert.equal(researchOwners('unknown'), null);
  assert.equal(researchOwners('status')?.fresh, false);
  assert.equal(researchOwners('general-solution')?.waves.flat().includes('customer-recon'), false);
});
test('shorter lead time does not imply labor savings or independent maturity', () => {
  const decision = expansionDecision(expansion, () => true);
  assert.equal(decision?.laborSaved, 0);
  assert.equal(decision?.recommendation, 'test-enablement');
  assert.equal(decision?.verified, false);
  for (const patch of [
    { alternatives: [] },
    { need: null },
    { receiver: '' },
    { windowDays: 0 },
    { stop: '' },
    { risk: null },
    { verified: true },
  ])
    assert.equal(
      expansionDecision({ ...expansion, ...patch }, () => true),
      null,
    );
  for (const disposition of ['deferred', 'dismissed'])
    assert.equal(
      expansionDecision({ ...expansion, disposition }, () => true)?.recommendation,
      'hold',
    );
  assert.equal(
    expansionDecision(expansion, (key) => key !== id(13)),
    null,
  );
});
