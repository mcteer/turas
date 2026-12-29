import assert from 'node:assert/strict';
import test from 'node:test';
import { measure, receive } from '../factory-feedback.ts';

const binding = { project: 'prj_turas', revision: 'a'.repeat(40), deployment: 'dpl_demo' };
const source = {
  ...binding,
  target: 'production',
  assigned: true,
  ready: true,
  main: true,
  observedAt: 200,
};
test('only a stable assigned deployment with independent smoke yields success', async () => {
  const host = { current: async () => source, smoke: async () => true, authorized: () => true };
  assert.equal((await receive(binding, host)).state, 'passed');
  assert.equal((await receive(binding, { ...host, authorized: () => false })).state, 'unavailable');
  let reads = 0;
  assert.equal(
    (
      await receive(binding, {
        ...host,
        current: async () => (++reads === 1 ? source : { ...source, project: 'other' }),
      })
    ).state,
    'unavailable',
  );
  assert.equal((await receive(binding, { ...host, smoke: async () => null })).state, 'unverified');
});
test('private metrics count each event once, reject unexpected payloads and preserve unknowns', () => {
  const event = {
    id: 'b'.repeat(64),
    manual: true,
    interrupted: 1000,
    recovered: 2500,
    effects: 2,
    injected: 2,
    denied: 1,
    unchangedCalls: 0,
  };
  assert.equal(measure([]).interventionRate, null);
  assert.deepEqual(measure([event, event]), {
    cycles: 1,
    interventionRate: 1,
    recoverySeconds: [1.5],
    duplicates: 1,
    containment: 0.5,
    unchangedCalls: 0,
  });
  assert.throws(() => measure([event, { ...event, manual: false }]));
  const dirty = { ...event, marker: 'SENSITIVE_TEST' };
  assert.throws(() => measure([dirty]), /^Error: Invalid measurement$/);
});
