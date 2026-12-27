import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import * as main from '../main.ts';
import * as managed from '../managed.ts';
import { candidateId, initializeRecords, openRecords, preflightId } from '../records.ts';
import { attemptId, dispatchBinding } from '../release.ts';
import { fixture } from './ci-fixture.ts';

function ledger(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'managed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = [join(root, 'ledger'), join(root, 'checkpoint')] as const;
  initializeRecords(...paths);
  return () => openRecords(...paths);
}

test('review and accounting expose no Sandbox execution or cleanup entry points', () => {
  assert.equal('runManagedTask' in main, false);
  assert.equal('runManaged' in managed, false);
  assert.equal('recoverManaged' in managed, false);
});

test('first push spends one per-head slot; retry scopes bind the exact invocation and attempt', (t) => {
  const reopen = ledger(t);
  const { approved } = fixture();
  const budget = managed.managedAttemptBudget(approved);
  assert.deepEqual(budget, {
    scope: `managed.${approved.candidate.head}`,
    unit: 'attempts',
    limit: 1,
  });
  const binding = dispatchBinding(approved, candidateId(approved.candidate));
  reopen().reserveNative('1'.repeat(64), binding, 1, budget);
  assert.equal(reopen().remaining(budget.scope), 0);
  assert.throws(() => reopen().reserveNative('2'.repeat(64), binding, 1, budget));
  const retry = { ...approved, attempt: 2 };
  const second = managed.managedAttemptBudget(retry);
  assert.deepEqual(second, { ...budget, scope: `managed.retry.${attemptId(retry)}` });
  assert.notEqual(
    managed.managedAttemptBudget({ ...retry, invocationId: 'inv_other' }).scope,
    second.scope,
  );
  assert.notEqual(managed.managedAttemptBudget({ ...retry, attempt: 3 }).scope, second.scope);
});

test('retry replay needs both exact prior outcomes and unwithdrawn shutdown evidence', (t) => {
  const reopen = ledger(t);
  const { approved } = fixture();
  const prior = attemptId(approved);
  const binding = dispatchBinding(approved, candidateId(approved.candidate));
  const retry = { ...approved, attempt: 2 };
  const operation = '1'.repeat(64);
  const shutdown = '5'.repeat(64);
  const records = reopen();
  records.reserveNative(operation, binding, 1, managed.managedAttemptBudget(approved));
  records.reserve(prior, 'managed', 0);
  records.settleNative(operation, binding, '3'.repeat(64), null, '4'.repeat(64), shutdown);
  assert.equal(managed.priorManagedSettled(retry, reopen()), false);
  records.confirm(prior, 'managed', '7'.repeat(64), 0, () => true);
  assert.equal(managed.priorManagedSettled(retry, reopen()), true);
  assert.equal(
    managed.priorManagedSettled({ ...retry, invocationId: 'inv_other' }, reopen()),
    false,
  );
  assert.equal(managed.priorManagedSettled({ ...retry, attempt: 3 }, reopen()), false);
  records.withdraw(shutdown);
  assert.equal(managed.priorManagedSettled(retry, reopen()), false);
});

test('only the original pre-PR base can reconcile the first recorded push', (t) => {
  const reopen = ledger(t);
  const { approved } = fixture();
  const {
    invocationId: _,
    candidate: { pr: __, ...candidate },
    ...pin
  } = approved;
  const base = '0'.repeat(40);
  const first = { ...candidate, base };
  const binding = dispatchBinding({ ...pin, candidate: first }, preflightId(first));
  const prior = attemptId(approved);
  const retry = { ...approved, attempt: 2 };
  const operation = '1'.repeat(64);
  const records = reopen();
  records.reserveNative(operation, binding, 1, managed.managedAttemptBudget(approved));
  records.reserve(prior, 'managed', 0);
  records.confirm(prior, 'managed', '7'.repeat(64), 0, () => true);
  assert.equal(managed.priorManagedSettled(retry, reopen(), base), false);
  records.settleNative(operation, binding, '3'.repeat(64), null, '4'.repeat(64), '5'.repeat(64));
  assert.equal(managed.priorManagedSettled(retry, reopen(), base), true);
  assert.equal(managed.priorManagedSettled(retry, reopen()), false);
  assert.equal(managed.priorManagedSettled(retry, reopen(), '9'.repeat(40)), false);
  assert.equal(managed.priorManagedSettled({ ...retry, attempt: 3 }, reopen(), base), false);
});
