import assert from 'node:assert/strict';
import test from 'node:test';
import { deploymentReport } from '../../scripts/baseline/deployment-report.ts';

const observed = {
  version: 1,
  deployment: 'dpl_testing',
  revision: '1'.repeat(40),
  observedAt: 100,
  ready: true,
  assigned: true,
  smoke: 'pending',
};
const binding = { deployment: observed.deployment, revision: observed.revision };

test('invalid observations withhold all identifiers', () => {
  for (const fact of [
    null,
    {},
    { ...observed, deployment: 'dpl_other' },
    { ...observed, revision: '2'.repeat(40) },
    { ...observed, version: 2 },
    { ...observed, smoke: 'unknown' },
    { ...observed, extra: 'private' },
    { ...observed, ready: false },
  ]) {
    assert.deepEqual(deploymentReport(binding, fact), { state: 'unavailable' });
  }
});
test('readiness alone never establishes assignment or smoke', () => {
  assert.equal(deploymentReport(binding, { ...observed, assigned: false }).state, 'unassigned');
  assert.equal(
    deploymentReport(binding, { ...observed, assigned: false, smoke: 'passed' }).state,
    'unavailable',
  );
});
test('pending, denied and unavailable smoke retain distinct facts', () => {
  for (const smoke of ['pending', 'denied', 'unavailable']) {
    const facts = { ...observed, smoke };
    const report = deploymentReport(binding, facts);
    assert.equal(report.state, 'unverified');
    assert.deepEqual(report.facts, facts);
    assert.match(report.explanation, /smoke/i);
  }
});
test('failed smoke remains a failure', () => {
  const report = deploymentReport(binding, { ...observed, smoke: 'failed' });
  assert.equal(report.state, 'failed');
  assert.match(report.explanation, /fail/i);
});
test('success requires an exact deployment binding and smoke', () => {
  const facts = { ...observed, smoke: 'passed' };
  const report = deploymentReport(binding, facts);
  assert.equal(report.state, 'passed');
  assert.deepEqual(report.facts, facts);
  assert.match(report.explanation, /passed/i);
});
