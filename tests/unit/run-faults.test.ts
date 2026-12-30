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
