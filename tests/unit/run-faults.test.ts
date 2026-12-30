import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectFaults } from '../integration/run-faults.ts';

test('faults preserve attempt order, authority and unspent budget', async () => {
  await inspectFaults();
});

test('model route never expands search or embedding permissions', async () => {
  const { inspectRetrieval } = await import('../integration/run-retrieval.ts');
  await inspectRetrieval();
});
test('a lost review acknowledgement permits only current receipt reconciliation', async () => {
  const { inspectReview } = await import('../integration/run-review.ts');
  await inspectReview();
});
test('Gateway owns one pure request and must attest every model and provider attempt', async () => {
  const { inspectGateway } = await import('../integration/run-faults.ts');
  await inspectGateway();
});

test('the evidence oracle rejects omitted, added and reordered observations', async () => {
  const { verifyFaults } = await import('../integration/run-faults.ts');
  const report = await inspectFaults();
  verifyFaults(report);
  assert.throws(() => verifyFaults(report.slice(1)));
  assert.throws(() => verifyFaults([...report, report[0]]));
  assert.throws(() => verifyFaults(report.toReversed()));
});
