import assert from 'node:assert/strict';
import test from 'node:test';
import { assembleCapabilityReport } from '../../src/server/research-product.ts';
import { id } from '../integration/research-oracle.ts';
import { entitlement, history, workflow } from '../integration/research-product.ts';

const day = '2026-04-15T00:00:00Z';
const allowed = (key: string) => history.some((row) => row.revision === key);
const report = (rows: unknown[], account: unknown = entitlement, asOf = day) =>
  assembleCapabilityReport(id(103), rows, account, asOf, allowed);
test('evaluate release evidence at the requested instant, retaining preview terms', () => {
  for (const [index, row] of history.entries()) {
    const result = report(history.toReversed(), entitlement, row.effective);
    assert.equal(result?.state, row.state);
    assert.equal(result?.eligible, index === 2);
  }
  const forecast = { ...history[2], state: 'roadmap' };
  assert.equal(report([forecast])?.eligible, false);
  assert.equal(report([{ ...history[2], state: 'retired' }])?.eligible, false);
});
test('GA alone cannot qualify a team or resolve conflicting evidence', () => {
  for (const patch of [
    { plan: 'basic' },
    { region: 'us' },
    { enabled: false },
    { version: '1.2.01' },
    { dependencies: null },
  ])
    assert.equal(report(history, { ...entitlement, ...patch })?.eligible, false);
  assert.equal(report([...history, { ...history[2], state: 'retired' }])?.state, 'unknown');
  assert.equal(report([{ ...history[2], revision: id(300) }])?.eligible, false);
});
test('preserve the six sections and give competing options the same recovery test', () => {
  const result = report(history);
  assert.deepEqual(
    result?.sections.map((section) => section.title),
    [
      'Decision and customer impact',
      'Available capabilities',
      'Changes and retirements',
      'Prerelease and roadmap',
      'Gaps and next checks',
      'Evidence and coverage',
    ],
  );
  assert.equal(workflow.candidates.length, 4);
});

test('a better competing beta remains a trial and an unverified integration cannot win', async () => {
  const { compareWorkflow } = await import('../../src/server/research-product.ts');
  const { trials } = await import('../integration/research-product.ts');
  const compare = (rows: unknown[]) =>
    compareWorkflow(workflow.id, rows, (key) => key !== id(132), {
      attempts: 10,
      checks: 1,
      recoverySeconds: 300,
    });
  const result = compare(trials);
  assert.deepEqual(
    result?.map((x) => x.result),
    ['fails', 'passes', 'unknown', 'trial'],
  );
  assert.equal(result?.[3].checks, 0);
  assert.equal(result?.[2].checks, null);
  assert.equal(compare([...trials, trials[0]]), null);
  assert.equal(compare(trials.map((t) => ({ ...t, workflow: id(201) }))), null);
  assert.equal(compare(trials.map((t) => ({ ...t, tool: 'invent proof' }))), null);
  assert.equal(compare(trials.map((t) => ({ ...t, recoverySeconds: 301 })))?.[1].result, 'fails');
  assert.equal(compare(trials.map((t) => ({ ...t, denied: 9 })))?.[1].result, 'fails');
});
