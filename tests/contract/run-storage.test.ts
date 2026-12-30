import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyRuntimeStorage } from '../integration/run-storage.ts';

const digest = '2'.repeat(64);
const pin = { migration: digest, input: '3'.repeat(64), target: '4'.repeat(64) };
const exercise = {
  ...pin,
  version: 'run-v1',
  alias: 'a',
  sessions: [132, 133],
  claims: [
    { session: 132, expected: 1, generation: 2, result: 'resumed' },
    { session: 133, expected: 1, generation: null, result: 'stale' },
  ],
  active: 1,
  conflictingIntent: 'conflict',
  duplicate: 'replay',
  otherOwner: 'unavailable',
  otherWorkspace: 'unavailable',
  expired: 'unavailable',
  fixtureWrite: 'denied',
  directTableWrite: 'denied',
};
const verify = (value: unknown) => verifyRuntimeStorage('a', pin, value);
test('run evidence needs two distinct sessions and one successful continuation from the same generation', () => {
  verify(exercise);
  verify({ ...exercise, claims: exercise.claims.toReversed() });
  const [won, lost] = exercise.claims;
  verifyRuntimeStorage('b', pin, {
    ...exercise,
    alias: 'b',
    claims: [
      { ...won, session: 133 },
      { ...lost, session: 132 },
    ],
  });
  for (const claims of [
    [won],
    [lost, lost],
    [won, { ...won, session: 133 }],
    [won, { ...lost, session: 132 }],
    [won, { ...lost, expected: 2 }],
    [{ ...won, generation: 3 }, lost],
  ]) {
    assert.throws(() => verify({ ...exercise, claims }));
  }
});
test('a base proof, shared destination, stale pins or unauthorized access cannot certify runtime storage', () => {
  for (const change of [
    { version: 'DATA-v1' },
    { alias: 'production' },
    { target: '5'.repeat(64) },
    { input: digest },
    { migration: pin.input },
    { otherOwner: 'resumed' },
    { otherWorkspace: 'resumed' },
    { expired: 'active' },
    { fixtureWrite: 'allowed' },
    { directTableWrite: 'allowed' },
    { active: 2 },
    { duplicate: 'created' },
    { conflictingIntent: 'replay' },
    { sessions: [132, 132] },
    { extra: true },
  ]) {
    assert.throws(() => verify({ ...exercise, ...change }));
  }
});
test('rollback requires the untouched previous schema and no runtime records', () => {
  const rollback = {
    ...pin,
    version: 'run-v1',
    alias: 'rollback',
    priorReader: 'passed',
    runtimeSchema: false,
    priorRevision: 1,
  };
  verifyRuntimeStorage('rollback', pin, rollback);
  for (const change of [
    { priorReader: 'skipped' },
    { runtimeSchema: true },
    { priorRevision: 2 },
    { alias: 'a' },
  ]) {
    assert.throws(() => verifyRuntimeStorage('rollback', pin, { ...rollback, ...change }));
  }
  assert.throws(() => verify(rollback));
});
