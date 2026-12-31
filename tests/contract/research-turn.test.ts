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

test('the parent refuses premature synthesis, duplicate work and late access loss', async () => {
  const { researchExercise } = await import('../integration/research-turn.ts');
  let authorized = true;
  const job = researchExercise(() => authorized);
  assert.equal(await job.execute('solution-builder'), false);
  assert.deepEqual(
    await Promise.all([job.execute('product-capabilities'), job.execute('customer-recon')]),
    [true, true],
  );
  assert.equal(await job.execute('product-capabilities'), false);
  assert.ok(await job.execute('best-practices'));
  assert.ok(await job.execute('solution-builder'));
  authorized = false;
  assert.equal(await researchExercise(() => authorized).execute('customer-recon'), false);
});

test('fresh discovery and prior lookup start independently, even without stored guidance', async () => {
  const { inspectLearning } = await import('../integration/research-learning.ts');
  await inspectLearning();
});

test('pending expansion is suppressed on changed proof and an interrupted check', async () => {
  const { trialExpansion } = await import('../integration/research-turn.ts');
  let proof = 'original';
  const read = async () => proof;
  const current = () => true;
  assert.match((await trialExpansion(read, current)) ?? '', /Rin/);
  assert.equal(await trialExpansion(read, current, true), null);
  assert.equal(
    await trialExpansion(async () => {
      const held = proof;
      proof = 'withdrawn';
      return held;
    }, current),
    null,
  );
  assert.equal(await trialExpansion(async () => null, current), null);
  assert.equal(await trialExpansion(read, () => false), null);
});

test('lessons require independent outcomes and later verified reuse of the active revision', async () => {
  const { inspectLesson } = await import('../integration/research-learning.ts');
  await inspectLesson();
});
