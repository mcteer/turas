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

test('cancellation fences a pending coordinator and both outstanding children', async () => {
  const { randomUUID } = await import('node:crypto');
  const { withCoordinator, requestCoverage, withChild, childReply } = await import(
    '../../src/server/run-children.ts'
  );
  const controller = new AbortController();
  const session = randomUUID();
  const gate = Promise.withResolvers<boolean>();
  let claims = 0;
  const pending = withCoordinator(
    session,
    controller.signal,
    async () => {
      const tasks = (['customer-recon', 'product-capabilities'] as const).map((owner) =>
        withChild(
          owner,
          controller.signal,
          async () => {
            claims++;
            return gate.promise;
          },
          () => childReply(owner, 'Inspect synthetic coverage.'),
        ),
      );
      const results = await Promise.all(tasks);
      assert.deepEqual(results, ['blocked', 'blocked']);
      return true;
    },
    () => requestCoverage(session),
  );
  assert.equal(claims, 2);
  controller.abort();
  gate.resolve(true);
  assert.equal(await pending, 'blocked');
});
