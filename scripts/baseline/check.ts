import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { tap } from 'node:test/reporters';
import { nativeSteps } from './ci-summary.ts';
import { type Exit, emptyEnvironment, report } from './command.ts';
import { digest } from './evidence.ts';
import { sourceEntries } from './prepare.ts';

// Resolve the reviewed scripts without a shell or a different node from PATH.
const commands = {
  lint: ['biome', 'check', '.'],
  typecheck: ['tsc', '--noEmit'],
  // Match npm test: bound nested worker startup contention on high-core hosts.
  test: [
    'node',
    '--test',
    '--test-concurrency=4',
    'tests/unit/*.test.ts',
    'tests/contract/*.test.ts',
  ],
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
  'tests/contract/delivery-handoff.test.ts': 2,
  'tests/contract/delivery-list.test.ts': 2,
  'tests/contract/delivery-review.test.ts': 3,
  'tests/unit/delivery-windows.test.ts': 2,
  'tests/contract/delivery-policy.test.ts': 3,
  'tests/unit/delivery-progress.test.ts': 4,
  'tests/contract/commands.test.ts': 1,
  'tests/contract/data-access.test.ts': 36,
  'tests/contract/data-customer.test.ts': 34,
  'tests/contract/data-delivery.test.ts': 14,
  'tests/contract/denials.test.ts': 12,
  'tests/contract/gate.test.ts': 40,
  'tests/contract/handoff.test.ts': 7,
  'tests/contract/handoff-storage.test.ts': 7,
  'tests/contract/inventory.test.ts': 2,
  'tests/contract/postgres.test.ts': 13,
  'tests/contract/recovery.test.ts': 14,
  'tests/contract/run-storage.test.ts': 3,
  'tests/contract/run-turn.test.ts': 11,
  'tests/unit/run-children.test.ts': 5,
  'tests/contract/run-output.test.ts': 2,
  'tests/unit/run-faults.test.ts': 6,
  'tests/unit/run-workflow.test.ts': 2,
  'tests/unit/run-budget.test.ts': 6,
  'tests/unit/run-route.test.ts': 7,
  'tests/contract/references.test.ts': 9,
  'tests/contract/scope.test.ts': 11,
  'tests/contract/storage-proof.test.ts': 3,
  'tests/contract/verify.test.ts': 11,
  'tests/contract/view.test.ts': 4,
  'tests/contract/view-posture.test.ts': 6,
  'tests/contract/view-parity.test.ts': 1,
  'tests/contract/view-host.test.ts': 4,
  'tests/unit/context-navigation.test.ts': 1,
  'tests/unit/knowledge-intake.test.ts': 2,
  'tests/unit/knowledge-parser.test.ts': 2,
  'tests/unit/knowledge-passages.test.ts': 1,
  'tests/unit/knowledge-worker.test.ts': 3,
  'tests/contract/knowledge-review.test.ts': 4,
  'tests/contract/knowledge-storage.test.ts': 3,
  'tests/contract/research.test.ts': 4,
  'tests/contract/research-routing.test.ts': 6,
  'tests/unit/research-recon.test.ts': 3,
  'tests/contract/research-privacy.test.ts': 2,
  'tests/contract/research-turn.test.ts': 5,
  'tests/contract/research-solution.test.ts': 5,
  'tests/unit/research-practice.test.ts': 3,
  'tests/unit/research-product.test.ts': 4,
  'tests/contract/knowledge-tokenizer.test.ts': 1,
  'tests/contract/knowledge-turn.test.ts': 4,
  'tests/contract/knowledge.test.ts': 4,
  'tests/contract/worker.test.ts': 7,
  'tests/unit/basic-auth.test.ts': 4,
  'tests/unit/view-turn.test.ts': 5,
  'tests/unit/ci-browser.test.ts': 6,
  'tests/unit/ci-changes.test.ts': 1,
  'tests/unit/ci-deepsec.test.ts': 31,
  'tests/unit/ci-prompt.test.ts': 10,
  'tests/unit/ci-webkit.test.ts': 4,
  'tests/unit/ci-report.test.ts': 7,
  'tests/unit/ci-request.test.ts': 9,
  'tests/unit/ci-setup.test.ts': 7,
  'tests/unit/data-measures.test.ts': 9,
  'tests/unit/data-rubric.test.ts': 18,
  'tests/unit/deployment-copy.test.ts': 5,
  'tests/unit/evidence.test.ts': 4,
  'tests/unit/settings.test.ts': 2,
  'tests/unit/sources.test.ts': 1,
  'tests/unit/web-boundary.test.ts': 3,
};
export function testSummary(output: string, agent = false, children = false) {
  return coverage(output, agent, children).summary;
}

function coverage(output: string, agent: boolean, children: boolean) {
  const { counts, passed, deliberate } = JSON.parse(output);
  const { tests, failed: failures, skipped, todo, cancelled } = counts;
  const byFile = new Map<string, number>(passed);
  const numbers = [tests, failures, skipped, todo, cancelled, counts.passed, ...byFile.values()];
  if (
    (children && !agent) ||
    (agent && (byFile.get('tests/contract/run-turn.test.ts') ?? 0) < (children ? 14 : 13)) ||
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
  executable?: '/bin/bash' | '/bin/chmod' | 'clean-node' | 'clean-browser',
) {
  const clean = executable === 'clean-node' || executable === 'clean-browser';
  const browser =
    executable === 'clean-browser'
      ? [
          'PATH=/usr/bin:/bin',
          'NEXT_TELEMETRY_DISABLED=1',
          `HOME=${cwd}/..`,
          `PLAYWRIGHT_BROWSERS_PATH=${join(process.cwd(), 'node_modules/playwright-core/.local-browsers')}`,
        ]
      : [];
  // Node can propagate coverage settings even with an explicit empty env.
  const binary = clean ? '/usr/bin/env' : (executable ?? process.execPath);
  const child = spawn(binary, clean ? ['-i', ...browser, process.execPath, ...args] : args, {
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

async function execute(cwd: string, name: Name, hosted?: HostedReport): Promise<Step> {
  const [tool, ...args] = commands[name];
  const scripts = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')).scripts;
  if (scripts[name] !== commands[name].join(' ')) {
    if (hosted) throw new HostedCheckError(name, 2, null);
    return { name, code: 2 };
  }
  const entry = tool === 'node' ? [...args] : [`node_modules/${binaries[tool]}`, ...args];
  if (name === 'test') entry.splice(1, 0, `--test-reporter=${import.meta.url}`);
  const { code, output } = await invoke(cwd, entry, 120_000, hosted ? 'clean-node' : undefined);
  if (hosted && code !== 0) {
    throw new HostedCheckError(name, code === null || unavailable(name, code) ? 2 : 1, code);
  }
  try {
    if (name === 'test') {
      const { summary, byFile } = coverage(
        output,
        existsSync(join(cwd, 'agent')),
        existsSync(join(cwd, 'agent/subagents')),
      );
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
    return { name, code };
  } catch {
    throw new HostedCheckError(name, 1, code);
  }
}

/** Local check and both test:gate runs retain the ordered build and smoke steps. */
export async function runCheck(cwd: string): Promise<Check> {
  const input = digest(sourceEntries(cwd, true));
  const results: Step[] = [];
  for (const name of steps) {
    const started = performance.now();
    let step: Step;
    try {
      step = await execute(cwd, name);
    } catch {
      step = { name, code: 1 };
    }
    step.elapsed = Math.round(performance.now() - started);
    results.push(step);
    console.log(`check: ${JSON.stringify(step)}`);
    // Never build unsafe inputs or smoke stale output after a failed build.
    if ((name === 'security' || name === 'build') && step.code !== 0) break;
  }
  if (digest(sourceEntries(cwd, true)) !== input) throw Error('input drift');
  return { input, steps: results };
}

/** Await every native process before cleanup. Report failures in command order,
 * independent of scheduling; Preview and WebKit have their own evidence. */
export async function runHostedCheck(cwd: string): Promise<HostedReport> {
  const files = sourceEntries(cwd, true);
  const hosted: HostedReport = { steps: [], suites: [] };
  for (const [id] of files) {
    if (/^tests\/(unit|contract)\/[^/]+\.test\.ts$/.test(id))
      hosted.suites.push({ id, passed: 0, failed: 0, skipped: 0, todo: 0, cancelled: 0 });
  }
  const results = await Promise.allSettled(nativeSteps.map((name) => execute(cwd, name, hosted)));
  if (digest(sourceEntries(cwd, true)) !== digest(files))
    throw new HostedCheckError('input', 2, null);
  for (const [index, result] of results.entries()) {
    const name = nativeSteps[index];
    if (result.status === 'rejected')
      throw result.reason instanceof HostedCheckError
        ? result.reason
        : new HostedCheckError(name, 2, null);
    hosted.steps.push({ name, exit: 0 });
  }
  return hosted;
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
