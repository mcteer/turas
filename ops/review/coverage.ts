import { fstatSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

// Pinned Node 24 reporter, independently reconciled against the reviewed suite
// inventory. Keep worker cases separate: only their stage has the offline pins.
const core = {
  acceptance: 46,
  aggregate: 7,
  baseline: 4,
  catchup: 5,
  'ci-dependencies': 10,
  ci: 171,
  decision: 46,
  'deepsec-integration': 3,
  deepsec: 13,
  evaluation: 33,
  export: 14,
  'factory-feedback': 5,
  'factory-recovery': 4,
  'factory-status': 4,
  'factory-trial': 7,
  factory: 5,
  gateway: 12,
  inventory: 30,
  issues: 22,
  main: 2,
  managed: 4,
  meter: 25,
  readiness: 65,
  recommendations: 52,
  records: 45,
  release: 13,
  repairs: 14,
  smoke: 11,
  storage: 7,
  't042-cutover': 7,
};
const workers = { 'worker-calibration': 4, 'worker-review': 5, worker: 6 };

function verify(text: string, suites: Record<string, number>) {
  const passed = Object.entries(suites).map(([name, n]) => [`ops/review/tests/${name}.test.ts`, n]);
  const tests = Object.values(suites).reduce((a, b) => a + b, 0);
  const counts = {
    tests,
    passed: tests,
    topLevel: tests,
    suites: 0,
    failed: 0,
    skipped: 0,
    todo: 0,
    cancelled: 0,
  };
  const report = JSON.parse(text);
  if (!isDeepStrictEqual(report, { counts, passed, deliberate: false }))
    throw Error('Operator coverage mismatch');
  return tests;
}

/** Verify both trusted reporter streams in pinned file order. The host also
 * requires both process exit codes and authenticates the staged sources. */
export function operatorCoverage(ordinary: string, isolated: string) {
  return verify(ordinary, core) + verify(isolated, workers);
}

if (import.meta.main) {
  try {
    const read = (fd: number) => {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 16384) throw Error();
      return readFileSync(fd, 'utf8');
    };
    const tests = operatorCoverage(read(3), read(4));
    console.log(JSON.stringify({ tests, passed: tests }));
  } catch {
    console.error('Missing or inconsistent operator coverage');
    process.exitCode = 1;
  }
}
