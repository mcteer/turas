import test from 'node:test';
import { inspectChildren } from '../integration/run-children.ts';

test('only the parent dispatches current, distinct and bounded child work', inspectChildren);

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  childReply,
  requestCoverage,
  withChild,
  withCoordinator,
} from '../../src/server/run-children.ts';

test('child and parent cannot impersonate one another or reuse a settled order', async () => {
  const id = randomUUID();
  const signal = AbortSignal.timeout(1000);
  assert.equal(await requestCoverage(id), 'blocked');
  await withCoordinator(
    id,
    signal,
    async () => true,
    async () => {
      assert.equal(await requestCoverage(randomUUID()), 'blocked');
      await withChild(
        'customer-recon',
        signal,
        async () => true,
        async () => {
          assert.equal(await requestCoverage(id), 'blocked');
          assert.equal(
            await childReply('product-capabilities', 'Inspect synthetic coverage.'),
            'blocked',
          );
          assert.equal(
            await childReply('customer-recon', 'Inspect synthetic coverage.'),
            'fixture',
          );
          assert.equal(
            await childReply('customer-recon', 'Inspect synthetic coverage.'),
            'blocked',
          );
        },
      );
      assert.equal(await requestCoverage(id), 'verified');
      assert.equal(await requestCoverage(id), 'blocked');
    },
  );
});
test('the replacement coordinator reuses only a current verified child checkpoint', async () => {
  const { inspectRestart } = await import('../integration/run-children.ts');
  await inspectRestart();
});
