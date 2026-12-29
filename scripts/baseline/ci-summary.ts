import assert from 'node:assert/strict';
import { fingerprint } from './evidence.ts';

export const tools = Object.freeze({ node: '24.24.0', npm: '11.21.3', turbo: '2.11.17' });
export const nativeSteps = ['lint', 'typecheck', 'test', 'security'] as const;
export const managedTools = Object.freeze({ ...tools, playwright: '1.66.1', webkit: '27.2-r2413' });
const managedSteps = [...nativeSteps, 'build', 'smoke'];
export type SummaryPins = {
  projection: string;
  controls: string;
  tools: Record<string, string>;
  suites: Record<string, number>;
};
type Identity = Omit<SummaryPins, 'suites'>;

function identity(pins: Identity, expected: Identity['tools']) {
  const { projection, controls } = pins;
  assert.ok(fingerprint(projection) && fingerprint(controls));
  assert.deepEqual(pins.tools, expected);
  return { projection, controls, tools: expected };
}

// The task knows suite paths; only the independent verifier approves the counts.
function results(
  value: unknown,
  expected: string[] | Record<string, number>,
  names: readonly string[],
) {
  const { suites } = value as { suites: unknown[] };
  assert.ok(Array.isArray(suites) && suites.length > 0);
  const missing = new Set(Array.isArray(expected) ? expected : Object.keys(expected));
  assert.equal(missing.size, suites.length);
  return {
    steps: names.map((name) => ({ name, exit: 0 })),
    suites: suites.map((row) => {
      const { id, passed } = row as { id: string; passed: number };
      assert.ok(
        typeof id === 'string' &&
          /^tests\/(unit|contract)\/[a-zA-Z0-9][\w.-]*\.test\.ts$/.test(id) &&
          missing.delete(id),
      );
      assert.ok(Number.isSafeInteger(passed) && passed > 0);
      if (!Array.isArray(expected)) assert.equal(passed, expected[id]);
      return { id, passed, failed: 0, skipped: 0, todo: 0, cancelled: 0 };
    }),
  };
}
export function checkedResults(value: unknown, expected: string[]) {
  const checked = results(value, expected, nativeSteps);
  assert.deepEqual(value, checked);
  return checked;
}
function complete<T extends { version: number }>(value: unknown, summary: T, pins: SummaryPins) {
  assert.ok(pins.suites && !Array.isArray(pins.suites) && typeof pins.suites === 'object');
  assert.deepEqual(value, summary);
  assert.ok(Buffer.byteLength(JSON.stringify(summary)) + 'TURAS_CI_V3 '.length < 65536);
  return summary;
}
export function verifySummary(value: unknown, pins: SummaryPins) {
  return complete(
    value,
    { version: 3 as const, ...identity(pins, tools), ...results(value, pins.suites, nativeSteps) },
    pins,
  );
}
export type NativeSummary = ReturnType<typeof verifySummary>;

function failureOf(value: unknown, steps: readonly string[]) {
  const { step, status, exit } = (
    value as { failure: { step: string; status: 1 | 2; exit: number | null } }
  ).failure;
  assert.ok(step === 'input' || steps.includes(step));
  assert.ok(exit === null || (Number.isInteger(exit) && exit >= 0 && exit <= 255));
  assert.equal(status, exit === null || (step === 'smoke' && exit === 2) ? 2 : 1);
  if (step === 'input') assert.equal(exit, null);
  return { step, status, exit };
}
export function verifyFailure(value: unknown, pins: Identity) {
  const failure = failureOf(value, nativeSteps);
  assert.deepEqual(value, { version: 3, ...identity(pins, tools), failure });
  return failure;
}

/** Historical replay only. V2 required guest cleanup and a matched smoke build. */
export function verifyManagedSummary(value: unknown, pins: SummaryPins) {
  const { build } = value as { build: string };
  assert.ok(fingerprint(build));
  return complete(
    value,
    {
      version: 2 as const,
      ...identity(pins, managedTools),
      ...results(value, pins.suites, managedSteps),
      build,
      smoke: build,
      cleanup: true as const,
    },
    pins,
  );
}
export type ManagedSummary = ReturnType<typeof verifyManagedSummary>;
export function verifyManagedFailure(value: unknown, pins: Identity) {
  const failure = failureOf(value, managedSteps);
  assert.deepEqual(value, { version: 2, ...identity(pins, managedTools), failure, cleanup: true });
  return failure;
}
