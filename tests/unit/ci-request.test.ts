import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nativeLine } from '../../scripts/baseline/ci-request.ts';
import {
  managedTools,
  tools,
  verifyFailure,
  verifyManagedSummary,
  verifySummary,
} from '../../scripts/baseline/ci-summary.ts';

const projection = 'a'.repeat(64),
  controls = 'b'.repeat(64),
  id = 'tests/unit/page.test.ts';
const pins = { projection, controls, tools, suites: { [id]: 12 } };
const report = {
  steps: ['lint', 'typecheck', 'test', 'security'].map((name) => ({ name, exit: 0 })),
  suites: [{ id, passed: 12, failed: 0, skipped: 0, todo: 0, cancelled: 0 }],
};
const summary = { version: 3, projection, controls, tools, ...report };
const failure = {
  version: 3,
  projection,
  controls,
  tools,
  failure: { step: 'typecheck', status: 1, exit: 2 },
};

test('native checks publish exactly one bounded V3 record without browser or build claims', () => {
  assert.deepEqual(tools, { node: '24.24.0', npm: '11.21.3', turbo: '2.11.17' });
  assert.equal(
    nativeLine(report, { projection, controls, suites: [id] }),
    `TURAS_CI_V3 ${JSON.stringify(summary)}`,
  );
  assert.deepEqual(verifySummary(summary, pins), summary);
});
test('the consumer independently pins both identities and tool versions', () => {
  for (const change of [
    { projection: controls },
    { controls: projection },
    { tools: { ...tools, node: 'other' } },
  ])
    assert.throws(() => verifySummary(summary, { ...pins, ...change }));
});
test('missing, reordered, extra or nonzero native outcomes cannot pass', () => {
  for (const steps of [
    report.steps.slice(1),
    report.steps.toReversed(),
    [...report.steps, { name: 'build', exit: 0 }],
    report.steps.map((s) => ({ ...s, exit: 2 })),
  ])
    assert.throws(() => verifySummary({ ...summary, steps }, pins));
});
test('the publisher rejects disguised child diagnostics and unexpected suites', () => {
  for (const value of [
    { ...report, extra: 'private' },
    { ...report, suites: [{ ...report.suites[0], id: 'tests/unit/other.test.ts' }] },
  ])
    assert.throws(() => nativeLine(value, { projection, controls, suites: [id] }));
});
test('a green total cannot conceal suite drift or skipped assertions', () => {
  for (const change of [
    { passed: 11 },
    { skipped: 1 },
    { todo: 1 },
    { cancelled: 1 },
    { failed: 1 },
  ])
    assert.throws(() =>
      verifySummary({ ...summary, suites: [{ ...report.suites[0], ...change }] }, pins),
    );
  assert.throws(() => verifySummary({ ...summary, suites: [] }, pins));
});
test('a compiler exit 2 means failure, not unavailable infrastructure', () => {
  assert.deepEqual(verifyFailure(failure, pins), failure.failure);
  assert.throws(() =>
    verifyFailure({ ...failure, failure: { ...failure.failure, status: 2 } }, pins),
  );
});
test('failure records reject leaks, unexecuted steps and invalid exits', () => {
  for (const change of [
    { step: 'build' },
    { step: 'smoke' },
    { step: 'input' },
    { exit: 256 },
    { diagnostic: 'private' },
  ])
    assert.throws(() =>
      verifyFailure({ ...failure, failure: { ...failure.failure, ...change } }, pins),
    );
});
test('native input drift reports unavailable without claiming an exit', () => {
  const input = { step: 'input', status: 2, exit: null };
  assert.equal(
    nativeLine(input, { projection, controls, suites: [id] }),
    `TURAS_CI_V3 ${JSON.stringify({ ...failure, failure: input })}`,
  );
});
test('historical managed summaries remain verifiable but never count as native checks', () => {
  const managed = {
    ...summary,
    version: 2,
    tools: managedTools,
    steps: [...report.steps, { name: 'build', exit: 0 }, { name: 'smoke', exit: 0 }],
    build: projection,
    smoke: projection,
    cleanup: true,
  };
  assert.deepEqual(verifyManagedSummary(managed, { ...pins, tools: managedTools }), managed);
  assert.throws(() => verifySummary(managed, pins));
  assert.throws(() => verifySummary({ ...summary, cleanup: true }, pins));
});
