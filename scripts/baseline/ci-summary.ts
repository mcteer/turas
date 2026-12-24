import assert from 'node:assert/strict';
import { fingerprint } from './evidence.ts';

export const tools = Object.freeze({
  node: '24.24.0',
  npm: '11.21.3',
  turbo: '2.11.17',
  playwright: '1.66.1',
  webkit: '27.2-r2413',
});
export type SummaryPins = {
  projection: string;
  controls: string;
  tools: Record<string, string>;
  suites: Record<string, number>;
};
const steps = ['lint', 'typecheck', 'test', 'security', 'build', 'smoke'];

// The launcher knows the suite paths; only the independent verifier supplies
// the approved counts. Reject unexpected fields before retaining any report.
export function checkedResults(value: unknown, expected: string[] | Record<string, number>) {
  const { build, suites } = value as { build: string; suites: unknown[] };
  assert.ok(fingerprint(build) && Array.isArray(suites) && suites.length > 0);
  const missing = new Set(Array.isArray(expected) ? expected : Object.keys(expected));
  assert.equal(missing.size, suites.length);
  const results = {
    steps: steps.map((name) => ({ name, exit: 0 })),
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
    build,
    smoke: build,
  };
  assert.deepEqual(value, results);
  return results;
}

/** Match the complete public record against independently installed pins. */
export function verifySummary(value: unknown, pins: SummaryPins) {
  const { projection, controls } = pins;
  assert.ok(fingerprint(projection) && fingerprint(controls));
  assert.deepEqual(pins.tools, tools);
  assert.ok(pins.suites && !Array.isArray(pins.suites) && typeof pins.suites === 'object');
  const { steps, suites, build, smoke } = value as Record<string, unknown>;
  const results = checkedResults({ steps, suites, build, smoke }, pins.suites);
  const summary = {
    version: 2 as const,
    projection,
    controls,
    tools,
    ...results,
    cleanup: true as const,
  };
  assert.deepEqual(value, summary);
  assert.ok(Buffer.byteLength(JSON.stringify(summary)) + 'TURAS_CI_V2 '.length < 65536);
  return summary;
}
export type NativeSummary = ReturnType<typeof verifySummary>;

/** Reject claims of missing prerequisites that contradict a native tool exit. */
export function verifyFailure(value: unknown, pins: Omit<SummaryPins, 'suites'>) {
  const { projection, controls } = pins;
  assert.ok(fingerprint(projection) && fingerprint(controls));
  assert.deepEqual(pins.tools, tools);
  const { step, status, exit } = (
    value as { failure: { step: string; status: 1 | 2; exit: number | null } }
  ).failure;
  assert.ok(step === 'input' || steps.includes(step));
  assert.ok(exit === null || (Number.isInteger(exit) && exit >= 0 && exit <= 255));
  assert.equal(status, exit === null || (step === 'smoke' && exit === 2) ? 2 : 1);
  if (step === 'input') assert.equal(exit, null);
  const failure = { step, status, exit };
  assert.deepEqual(value, { version: 2, projection, controls, tools, failure, cleanup: true });
  return failure;
}
