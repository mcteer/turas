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

test('research orders stay in the parent and cannot cross the staged owner ceiling', async () => {
  const { coordinate } = await import('../../src/server/run-children.ts');
  const grant = {
    root: randomUUID(),
    actor: randomUUID(),
    subject: randomUUID(),
    workspace: randomUUID(),
    revision: randomUUID(),
    generation: 1,
    purpose: 'fixture',
    audience: 'internal',
    expires: 1000,
  } as const;
  const order = {
    ...grant,
    owner: 'best-practices',
    intent: 'inspect',
    tools: ['read'],
    output: 'coverage',
    attempts: 1,
  };
  const calls: string[] = [];
  const execute = async (work: { owner: string; revision: string }) => {
    calls.push(work.owner);
    return { owner: work.owner, revision: work.revision, outcome: 'complete', coverage: 'fixture' };
  };
  const malformed = { ...grant, untrusted: () => false };
  const deny = coordinate(
    malformed,
    () => 1,
    () => true,
    execute,
  );
  assert.equal(await deny(order, []), null);
  const admit = (staged: boolean) =>
    coordinate(
      grant,
      () => 10,
      () => true,
      execute,
      undefined,
      staged ? ['best-practices', 'solution-builder'] : [],
    );
  assert.equal(await admit(false)(order, []), null);
  const dispatch = admit(true);
  assert.equal(await dispatch(order, ['customer-recon']), null);
  for (const owner of [
    'customer-recon',
    'product-capabilities',
    'best-practices',
    'solution-builder',
  ])
    assert.equal((await dispatch({ ...order, owner }, []))?.owner, owner);
  assert.equal(await dispatch({ ...order, intent: 'verify' }, []), null);
  assert.equal(calls.length, 4);
});

test('unstaged children cannot acquire a parent binding and stale contexts cannot spawn children', async () => {
  const signal = AbortSignal.timeout(1000);
  const enter = () =>
    withChild(
      'solution-builder',
      signal,
      async () => true,
      async () => true,
    );
  const gate = Promise.withResolvers<void>();
  let late: Promise<boolean> | undefined;
  await withCoordinator(
    randomUUID(),
    signal,
    async () => true,
    async () => {
      late = gate.promise.then(() =>
        withChild(
          'customer-recon',
          signal,
          async () => true,
          async () => true,
        ),
      );
      await assert.rejects(async () => enter());
    },
  );
  gate.resolve();
  assert.ok(late);
  await assert.rejects(late);
});
