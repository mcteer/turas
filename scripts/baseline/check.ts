import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { tap } from 'node:test/reporters';
import { type Exit, emptyEnvironment, report } from './command.ts';
import { digest } from './evidence.ts';
import { sourceEntries } from './prepare.ts';

// Resolve the reviewed scripts without a shell or a different node from PATH.
const commands = {
  lint: ['biome', 'check', 'src', 'scripts', 'tests', 'next.config.ts'],
  typecheck: ['tsc', '--noEmit'],
  test: ['node', '--test', 'tests/unit/*.test.ts', 'tests/contract/*.test.ts'],
  security: ['node', 'scripts/baseline/security.ts'],
  build: ['next', 'build'],
  smoke: ['node', 'scripts/baseline/smoke.ts'],
} as const;
type Name = keyof typeof commands;
const steps = Object.keys(commands) as Name[];
const binaries = {
  biome: '@biomejs/biome/bin/biome',
  tsc: 'typescript/bin/tsc',
  next: 'next/dist/bin/next',
};
type Step = {
  name: string;
  code: number | null;
  tests?: number;
  failures?: number;
  skipped?: number;
  deliberate?: boolean;
  elapsed?: number;
};
export type Check = { input: string; steps: Step[] };

type HostedReport = {
  steps: { name: string; exit: number }[];
  suites: {
    id: string;
    passed: number;
    failed: number;
    skipped: number;
    todo: number;
    cancelled: number;
  }[];
  build: string;
  smoke: string;
};

/** Only fixed step names and numeric outcomes cross the launcher boundary.
 * A null exit means no native exit was observed. Never attach a child error. */
export class HostedCheckError extends Error {
  readonly step: Name | 'input';
  readonly status: 1 | 2;
  readonly exit: number | null;

  constructor(step: Name | 'input', status: 1 | 2, exit: number | null) {
    super(`CI ${step} ${status === 1 ? 'failed' : 'unavailable'}`);
    this.name = 'HostedCheckError';
    this.step = step;
    this.status = status;
    this.exit = exit;
  }
}

// Only smoke defines native exit 2 as a missing prerequisite. Compiler and
// other tool exits must not be mistaken for the aggregate gate protocol.
function unavailable(name: Step['name'], code: number | null) {
  return name === 'smoke' && code === 2;
}

export function aggregate(results: Step[]): Exit {
  if (results.length !== steps.length || !steps.every((name, i) => results[i].name === name))
    return 1;
  const tests = results.find((s) => s.name === 'test');
  if (
    !tests?.tests ||
    !Number.isSafeInteger(tests.tests) ||
    tests.tests < 1 ||
    tests.skipped !== 0 ||
    tests.failures !== 0 ||
    tests.deliberate
  )
    return 1;
  if (results.some((s) => s.code !== 0 && !unavailable(s.name, s.code))) return 1;
  return results.some((s) => s.code === 2) ? 2 : 0;
}

// Reporter for the pinned node --test run. Ignore stdout from test files; only
// structured events can establish an assertion or per-file coverage.
export default async function* reporter(events: Parameters<typeof tap>[0]) {
  const passed: [string, number][] = [];
  let deliberate = false;
  for await (const event of events) {
    if (event.type === 'test:fail') {
      const { details, name, file } = event.data;
      const cause = details.error.cause as NodeJS.ErrnoException | undefined;
      if (
        file &&
        relative(process.cwd(), file) === 'tests/unit/deliberate.test.ts' &&
        name === 'drill: isolated baseline assertion' &&
        cause?.code === 'ERR_ASSERTION' &&
        cause.message === 'BASE04_DELIBERATE_FAILURE'
      )
        deliberate = true;
    }
    if (event.type === 'test:summary') {
      const { file, counts } = event.data;
      if (file) passed.push([relative(process.cwd(), file), counts.passed]);
      else yield JSON.stringify({ counts, passed, deliberate });
    }
  }
}

// Reviewed minimum passing cases for each mandatory suite. A new file or more
// passing tests cannot compensate for an omitted suite or a skipped assertion.
const minimum = {
  'tests/contract/commands.test.ts': 1,
  'tests/contract/data-access.test.ts': 33,
  'tests/contract/data-customer.test.ts': 33,
  'tests/contract/data-delivery.test.ts': 14,
  'tests/contract/denials.test.ts': 12,
  'tests/contract/gate.test.ts': 37,
  'tests/contract/handoff.test.ts': 7,
  'tests/contract/handoff-storage.test.ts': 7,
  'tests/contract/inventory.test.ts': 1,
  'tests/contract/postgres.test.ts': 13,
  'tests/contract/recovery.test.ts': 13,
  'tests/contract/references.test.ts': 7,
  'tests/contract/scope.test.ts': 11,
  'tests/contract/storage-proof.test.ts': 3,
  'tests/contract/verify.test.ts': 9,
  'tests/contract/worker.test.ts': 7,
  'tests/unit/ci-isolation.test.ts': 14,
  'tests/unit/ci-report.test.ts': 7,
  'tests/unit/ci-request.test.ts': 7,
  'tests/unit/ci-setup.test.ts': 6,
  'tests/unit/data-measures.test.ts': 9,
  'tests/unit/data-rubric.test.ts': 18,
  'tests/unit/evidence.test.ts': 4,
  'tests/unit/settings.test.ts': 2,
  'tests/unit/sources.test.ts': 1,
  'tests/unit/web-boundary.test.ts': 2,
};
export function testSummary(output: string) {
  return coverage(output).summary;
}

function coverage(output: string) {
  const { counts, passed, deliberate } = JSON.parse(output);
  const { tests, failed: failures, skipped, todo, cancelled } = counts;
  const byFile = new Map<string, number>(passed);
  const numbers = [tests, failures, skipped, todo, cancelled, counts.passed, ...byFile.values()];
  if (
    !Array.isArray(passed) ||
    byFile.size !== passed.length ||
    typeof deliberate !== 'boolean' ||
    !numbers.every((n) => Number.isSafeInteger(n) && n >= 0) ||
    tests !== counts.passed + failures + skipped + todo + cancelled ||
    counts.passed !== [...byFile.values()].reduce((a, b) => a + b, 0) ||
    Object.entries(minimum).some(([file, n]) => (byFile.get(file) ?? 0) < n)
  )
    throw Error('missing mandatory test coverage');
  return { byFile, summary: { tests, failures, skipped: skipped + todo + cancelled, deliberate } };
}

// Capture only bounded stdout for parsing. No child inherits trusted CI stdin.
export async function invoke(
  cwd: string,
  args: string[],
  limit = 120_000,
  executable?: '/bin/bash' | '/bin/chmod' | 'clean-node',
) {
  const clean = executable === 'clean-node';
  // Node can propagate coverage settings even with an explicit empty env.
  const binary = clean ? '/usr/bin/env' : (executable ?? process.execPath);
  const child = spawn(binary, clean ? ['-i', process.execPath, ...args] : args, {
    env: clean ? emptyEnvironment() : undefined,
    cwd,
    stdio: ['ignore', 'pipe', 'ignore'],
    detached: true,
  });
  let output = '';
  let bytes = 0;
  let stopped = false;
  const killGroup = () => {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
    }
  };
  const stop = () => {
    stopped = true;
    killGroup();
  };
  child.stdout.setEncoding('utf8').on('data', (text: string) => {
    if (stopped) return;
    bytes += Buffer.byteLength(text);
    if (bytes > 4 * 1024 * 1024) stop();
    else output += text;
  });
  const deadline = setTimeout(stop, limit);
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try {
    const [code] = await once(child, 'close');
    return { code: stopped ? null : (code as number | null), output };
  } finally {
    clearTimeout(deadline);
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
    // Descendants can outlive a successful parent even after closing stdout.
    killGroup();
  }
}

// Unlike a local rerun, the hosted launcher mounts only fresh writable outputs.
function freshOutputs(cwd: string) {
  const next = join(cwd, '.next');
  const dir = lstatSync(next, { throwIfNoEntry: false });
  const env = lstatSync(join(cwd, 'next-env.d.ts'), { throwIfNoEntry: false });
  if (
    (dir && (!dir.isDirectory() || readdirSync(next).length)) ||
    (env && (!env.isFile() || env.nlink !== 1 || env.size !== 0)) ||
    lstatSync(join(cwd, '.turbo'), { throwIfNoEntry: false })
  )
    throw new HostedCheckError('build', 2, null);
}

function buildDigest(cwd: string) {
  const path = join(cwd, '.next/BUILD_ID');
  const file = lstatSync(path);
  if (
    !lstatSync(join(cwd, '.next')).isDirectory() ||
    !file.isFile() ||
    file.nlink !== 1 ||
    file.size < 1 ||
    file.size > 256
  )
    throw Error('invalid build marker');
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

async function execute(cwd: string, name: Name, hosted?: HostedReport): Promise<Step> {
  const [tool, ...args] = commands[name];
  const scripts = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')).scripts;
  if (scripts[name] !== commands[name].join(' ')) {
    if (hosted) throw new HostedCheckError(name, 2, null);
    return { name, code: 2 };
  }
  if (hosted && name === 'build') freshOutputs(cwd);
  if (hosted && name === 'smoke' && buildDigest(cwd) !== hosted.build)
    throw new HostedCheckError(name, 2, null);
  const entry = tool === 'node' ? [...args] : [`node_modules/${binaries[tool]}`, ...args];
  if (name === 'test') entry.splice(1, 0, `--test-reporter=${import.meta.url}`);
  const { code, output } = await invoke(cwd, entry);
  if (hosted && code !== 0) {
    throw new HostedCheckError(name, code === null || unavailable(name, code) ? 2 : 1, code);
  }
  try {
    if (name === 'test') {
      const { summary, byFile } = coverage(output);
      if (hosted) {
        // On a verified all-pass run every per-file non-pass counter is zero.
        if (
          summary.failures ||
          summary.skipped ||
          summary.deliberate ||
          byFile.size !== hosted.suites.length
        )
          throw Error('incomplete tests');
        for (const suite of hosted.suites) {
          const passed = byFile.get(suite.id);
          if (!passed) throw Error('missing suite');
          suite.passed = passed;
        }
      }
      return { name, code, ...summary };
    }
    if (code === 0 && (name === 'security' || name === 'smoke')) {
      const result = JSON.parse(output.trim().split('\n').at(-1) ?? '');
      if (result.command !== name || result.status !== 'pass') throw Error('missing pass');
    }
    if (hosted && name === 'build') hosted.build = buildDigest(cwd);
    if (hosted && name === 'smoke') {
      hosted.smoke = buildDigest(cwd);
      if (hosted.smoke !== hosted.build) throw Error('build drift');
    }
    return { name, code };
  } catch {
    throw new HostedCheckError(name, 1, code);
  }
}

async function sequence(cwd: string, hosted?: HostedReport): Promise<Check> {
  const files = sourceEntries(cwd, true);
  const input = digest(files);
  if (hosted) {
    for (const [id] of files) {
      if (/^tests\/(unit|contract)\/[^/]+\.test\.ts$/.test(id))
        hosted.suites.push({ id, passed: 0, failed: 0, skipped: 0, todo: 0, cancelled: 0 });
    }
  }
  const results: Step[] = [];
  for (const name of steps) {
    const started = performance.now();
    let step: Step;
    try {
      step = await execute(cwd, name, hosted);
    } catch (error) {
      if (hosted)
        throw error instanceof HostedCheckError ? error : new HostedCheckError(name, 2, null);
      step = { name, code: 1 };
    }
    step.elapsed = Math.round(performance.now() - started);
    results.push(step);
    if (!hosted) console.log(`check: ${JSON.stringify(step)}`);
    // Never build unsafe inputs or smoke stale output after a failed build.
    if ((name === 'security' || name === 'build') && step.code !== 0) break;
  }
  if (digest(sourceEntries(cwd, true)) !== input) throw Error('input drift');
  return { input, steps: results };
}

/** Uncached and identical for check, both test:gate runs, and the CI gate. */
export async function runCheck(cwd: string): Promise<Check> {
  return sequence(cwd);
}

/** The trusted launcher alone emits the bounded report, never the children. */
export async function runHostedCheck(cwd: string): Promise<HostedReport> {
  const hosted: HostedReport = { steps: [], suites: [], build: '', smoke: '' };
  try {
    freshOutputs(cwd);
    const result = await sequence(cwd, hosted);
    if (aggregate(result.steps) !== 0) throw new HostedCheckError('test', 1, 0);
    for (const { name, code } of result.steps) {
      if (code === null) throw new HostedCheckError('input', 2, null);
      hosted.steps.push({ name, exit: code });
    }
    return hosted;
  } catch (error) {
    throw error instanceof HostedCheckError ? error : new HostedCheckError('input', 2, null);
  }
}

if (import.meta.main) {
  try {
    const result = await runCheck(process.cwd());
    report(
      'BASE04',
      'check',
      aggregate(result.steps),
      'maintainer: inspect failed or missing checks',
    );
  } catch {
    report('BASE04', 'check', 2, 'runner: supply a stable clean package and reviewed tools');
  }
}
