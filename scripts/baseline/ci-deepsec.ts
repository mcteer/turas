import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { changedPathsForCi } from './ci-changes.ts';
import { inventoryForCi } from './ci-setup.ts';
import { fingerprint } from './evidence.ts';
import { buildInput } from './prepare.ts';

// DeepSec is the independent security gate for this repository (FR-002). Vercel
// CI runs it as its own task after checks, so a finding fails the attempt before
// any Preview is exercised. Only a bounded verdict crosses the boundary: the
// selected paths, the reviewed input digests and a bounded summary.
//
// The scan is bound to changed files within the same public projection the
// check task pins. Every selected file is investigated (`--no-ignore`); the
// native record accounts for unchanged and owner-excluded projection files.
export const deepsecProject = 'turas';
export const deepsecAgent = 'pi';
export const deepsecModel = 'zai/glm-5.2';
export const deepsecContextPath = 'scripts/baseline/deepsec-info.md';
// This file instructs the scanner. A PR must update the reviewed pin as a CI
// control change before any altered context can reach the model.
export const deepsecContextDigest =
  '2aff0e71fc6e3973e60509b2ff2e9ec02feaf4a6634b4715628d92d88e24c090';
// Owner-approved build/test exception. The guarded migration cannot install on
// Neon; remove this exception before enabling a production domain connection.
export const rehearsalSqlException = 'tests/integration/migrations/002-customer.sql';
// Freeze the exact owner-reviewed rehearsal migration while the AI exception
// is active. Any future SQL edit blocks CI until this decision is revisited.
export const rehearsalSqlDigest =
  '2096d6b6342e35838d2f9eca4c2a41d5dcef6bc16576d038ef0565a2580292da';
const gateway = 'https://ai-gateway.vercel.sh/v1';
const keyVariable = 'AI_GATEWAY_API_KEY';
const maxCommentBytes = 65_536;
const processTimeoutMs = 600_000;
// Reserve time for revalidation and reporting inside Vercel CI's task window.
const processDeadlineMs = 610_000;
const maxRecoveryMs = 180_000;
const taskDeadlineMs = 850_000;
const maxRevalidationMs = 400_000;
// Control characters and absolute local paths must never reach the repair
// notification, even though DeepSec's own summary is already redacted.
function hasControlChars(text: string) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127) return true;
  }
  return false;
}
// Match a path shape rather than guessing which root a CI provider mounts.
const absolute = /(^|[\s`"'(:=])\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+/;
const timedOut = (error: Error | undefined) =>
  error && 'code' in error && error.code === 'ETIMEDOUT';
const exitLabel = (status: number | null) =>
  Number.isSafeInteger(status) && status !== null && status >= 0 && status <= 255
    ? String(status)
    : 'none';
/** Classify private child diagnostics without relaying any of their text. */
export function cliFailureCategory(output: unknown) {
  if (typeof output !== 'string') return 'unknown';
  if (/quota_for_entity_exceeded|quota limit exceeded for/i.test(output)) return 'budget';
  if (/429|rate.?limit/i.test(output)) return 'rate-limit';
  if (/quota|credits|billing/i.test(output)) return 'quota';
  if (/401|403|unauthorized|forbidden|invalid.{0,20}key/i.test(output)) return 'credential';
  if (/model.{0,40}(?:not found|unavailable|unsupported)|unsupported.{0,40}model/i.test(output))
    return 'model';
  if (/timeout|timed out|ETIMEDOUT/i.test(output)) return 'timeout';
  if (/ECONN|ENOTFOUND|fetch failed|network/i.test(output)) return 'network';
  if (/errored batches:|batch\(es\) errored/i.test(output)) return 'batch-errors';
  return 'unknown';
}

/** Retry only an incomplete, plausibly transient scan in the same isolated data root. */
export function scannerRecoveryMs(
  status: number | null,
  reportPresent: boolean,
  category: string,
  elapsedMs: number,
) {
  if (
    status !== 1 ||
    reportPresent ||
    !['rate-limit', 'network', 'batch-errors'].includes(category) ||
    !Number.isFinite(elapsedMs) ||
    elapsedMs < 0
  )
    return 0;
  const remaining = Math.min(maxRecoveryMs, processDeadlineMs - elapsedMs);
  return remaining >= 45_000 ? remaining : 0;
}

/** Use available task time for slow GLM revalidation without crossing the CI limit. */
export function revalidationBudgetMs(elapsedMs: number) {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return 0;
  const remaining = Math.min(maxRevalidationMs, taskDeadlineMs - elapsedMs);
  return remaining >= 45_000 ? remaining : 0;
}

/** A resumed process reports only new findings, so inspect the entire
 * isolated project before treating its zero exit as clean. */
export function scanReportHasFindings(report: unknown, paths: string[]): boolean | null {
  if (
    !report ||
    typeof report !== 'object' ||
    !('projectId' in report) ||
    report.projectId !== deepsecProject ||
    !('files' in report) ||
    !Array.isArray(report.files) ||
    report.files.length !== paths.length
  )
    return null;
  const allowed = new Set(paths);
  const seen = new Set<string>();
  let hasFindings = false;
  for (const file of report.files) {
    if (
      !file ||
      typeof file !== 'object' ||
      typeof file.filePath !== 'string' ||
      !allowed.has(file.filePath) ||
      seen.has(file.filePath) ||
      !Array.isArray(file.findings)
    )
      return null;
    seen.add(file.filePath);
    if (file.findings.length > 0) hasFindings = true;
  }
  return hasFindings;
}

/** Recover only a well-formed strict subset; malformed or foreign reports fail closed. */
export function partialScanReport(report: unknown, paths: string[]): boolean {
  if (
    !report ||
    typeof report !== 'object' ||
    !('projectId' in report) ||
    report.projectId !== deepsecProject ||
    !('files' in report) ||
    !Array.isArray(report.files) ||
    report.files.length >= paths.length
  )
    return false;
  const allowed = new Set(paths);
  const seen = new Set<string>();
  for (const file of report.files) {
    if (
      !file ||
      typeof file !== 'object' ||
      typeof file.filePath !== 'string' ||
      !allowed.has(file.filePath) ||
      seen.has(file.filePath) ||
      !Array.isArray(file.findings)
    )
      return false;
    seen.add(file.filePath);
  }
  return true;
}

/** The resumed checkpoint may add results, never erase earlier findings. */
export function retainedPartialFindings(before: unknown, after: unknown): boolean {
  if (
    !before ||
    typeof before !== 'object' ||
    !('files' in before) ||
    !Array.isArray(before.files) ||
    !after ||
    typeof after !== 'object' ||
    !('files' in after) ||
    !Array.isArray(after.files)
  )
    return false;
  for (const file of before.files) {
    if (!file || typeof file !== 'object' || !Array.isArray(file.findings)) return false;
    const next = after.files.find(
      (item: unknown) =>
        item && typeof item === 'object' && 'filePath' in item && item.filePath === file.filePath,
    );
    if (!next || !Array.isArray(next.findings)) return false;
    for (const finding of file.findings) {
      if (
        !finding ||
        typeof finding !== 'object' ||
        typeof finding.findingId !== 'string' ||
        !next.findings.some(
          (item: unknown) =>
            item &&
            typeof item === 'object' &&
            'findingId' in item &&
            item.findingId === finding.findingId &&
            'vulnSlug' in item &&
            item.vulnSlug === finding.vulnSlug &&
            'lineNumbers' in item &&
            JSON.stringify(item.lineNumbers) === JSON.stringify(finding.lineNumbers),
        )
      )
        return false;
    }
  }
  return true;
}

export type DeepsecNative = {
  code: number | null;
  projectId: string;
  scanned: string[];
  ignored: string[];
  comment: string;
  evidence: [string, string][];
};

export type DeepsecLaunch = { code: number | null; comment: string };

/** Reduce DeepSec's own revalidation report. Unknown verdicts stay unavailable. */
export function revalidatedSummary(report: unknown, paths: string[]): DeepsecLaunch {
  if (
    !report ||
    typeof report !== 'object' ||
    !('projectId' in report) ||
    report.projectId !== deepsecProject ||
    !('files' in report) ||
    !Array.isArray(report.files)
  )
    return { code: null, comment: 'revalidation unavailable' };
  const allowed = new Set(paths);
  const outstanding: string[] = [];
  let count = 0;
  for (const file of report.files) {
    if (
      !file ||
      typeof file !== 'object' ||
      typeof file.filePath !== 'string' ||
      !allowed.has(file.filePath) ||
      !Array.isArray(file.findings)
    )
      return { code: null, comment: 'revalidation unavailable' };
    for (const finding of file.findings) {
      const verdict = finding?.revalidation?.verdict;
      if (
        typeof verdict !== 'string' ||
        ![
          'true-positive',
          'false-positive',
          'fixed',
          'duplicate',
          'uncertain',
          'accepted-risk',
        ].includes(verdict)
      )
        return { code: null, comment: 'revalidation unavailable' };
      count += 1;
      if (!['false-positive', 'fixed', 'duplicate'].includes(verdict)) {
        const line =
          Array.isArray(finding.lineNumbers) &&
          Number.isSafeInteger(finding.lineNumbers[0]) &&
          finding.lineNumbers[0] > 0
            ? `:L${finding.lineNumbers[0]}`
            : '';
        const slug = [
          'missing-auth',
          'other-info-disclosure',
          'other-ci-gate-bypass',
          'sql-injection',
          'xss',
          'ssrf',
          'path-traversal',
          'command-injection',
        ].includes(finding.vulnSlug)
          ? finding.vulnSlug
          : 'unknown';
        // Publish only the selected source location, category and verdict.
        // Free-form titles can contain sensitive text even without punctuation.
        outstanding.push(`${file.filePath}${line} (${slug}, ${verdict})`);
      }
    }
  }
  if (count === 0) return { code: null, comment: 'revalidation unavailable' };
  return outstanding.length
    ? {
        code: 1,
        comment: `${outstanding.length} unresolved DeepSec findings: ${outstanding.join(', ')}`,
      }
    : { code: 0, comment: `${count} DeepSec findings cleared by revalidation` };
}

// The Git diff includes deletions and both sides of moves. Require an
// unchanged tracked file even if a candidate also edits the local pin.
export function verifyRehearsalException(files: [string, string][], changed: readonly string[]) {
  assert.ok(!changed.includes(rehearsalSqlException), 'rehearsal exception requires review');
  assert.equal(files.find(([path]) => path === rehearsalSqlException)?.[1], rehearsalSqlDigest);
}

/** Run the pinned scanner over the projection and reduce it to a bounded verdict. */
export function deepsecScan(
  files: [string, string][],
  changed: string[],
  launch: (paths: string[]) => DeepsecLaunch,
): DeepsecNative {
  assert.ok(
    files.length > 0 && files.every(([path, digest]) => buildInput(path) && fingerprint(digest)),
  );
  assert.equal(new Set(files.map(([path]) => path)).size, files.length);
  assert.equal(new Set(changed).size, changed.length);
  const all = new Set(files.map(([path]) => path));
  if (all.has(rehearsalSqlException))
    assert.equal(
      files.find(([path]) => path === rehearsalSqlException)?.[1],
      rehearsalSqlDigest,
      'owner-excluded SQL changed; review the exception before scanning',
    );
  const rehearsalExcluded =
    changed.includes(rehearsalSqlException) && all.has(rehearsalSqlException);
  const paths = changed.filter((path) => all.has(path) && path !== rehearsalSqlException);
  const selected = new Set(paths);
  const ignored = files.map(([path]) => path).filter((path) => !selected.has(path));
  const result = paths.length
    ? launch(paths)
    : { code: 0, comment: 'no changed files in DeepSec scope' };
  const { code } = result;
  const comment = `${result.comment}${rehearsalExcluded ? '; rehearsal-only SQL excluded by owner decision' : ''}`;
  // Exit 0 is clean, 1 is a finding; anything else is an unobserved run.
  assert.ok(code === 0 || code === 1, `deepsec exit ${String(code)}`);
  assert.ok(typeof comment === 'string' && !hasControlChars(comment) && !absolute.test(comment));
  assert.ok(Buffer.byteLength(comment) <= maxCommentBytes);
  return {
    code,
    projectId: deepsecProject,
    scanned: paths,
    ignored,
    comment,
    evidence: files,
  };
}

/** Publish the machine-readable native verdict. Never relay a
 * child stream: even a tool failure can carry private paths and values. */
export function nativeDeepsecLine(scan: DeepsecNative) {
  const line = `TURAS_DEEPSEC_V1 ${JSON.stringify(scan)}`;
  assert.ok(Buffer.byteLength(line) < 65_536);
  return line;
}

/** Validate the reviewed context even when this PR changes no application file. */
export function readDeepsecContext(sourceRoot: string) {
  const bytes = readFileSync(join(sourceRoot, deepsecContextPath));
  assert.ok(bytes.length > 0 && bytes.length <= 14_000);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), deepsecContextDigest);
  const context = bytes.toString('utf8');
  for (const heading of [
    '## What this codebase does',
    '## Auth shape',
    '## Threat model',
    '## Known false-positives',
  ])
    assert.ok(context.includes(heading));
  return context;
}

/** Give each isolated direct-mode scan the same reviewed project context. */
export function stageDeepsecContext(sourceRoot: string, dataRoot: string) {
  const context = readDeepsecContext(sourceRoot);
  const projectData = join(dataRoot, deepsecProject);
  mkdirSync(projectData, { recursive: true, mode: 0o700 });
  writeFileSync(join(projectData, 'INFO.md'), context, { flag: 'wx', mode: 0o600 });
}

export function launchCli(
  paths: string[],
  cli = 'node_modules/deepsec/dist/cli.mjs',
): DeepsecLaunch {
  // The scanner reads the key itself; the task never sees or relays its value.
  const key = process.env[keyVariable];
  assert.ok(typeof key === 'string' && key.length > 0);
  const directory = mkdtempSync(join(tmpdir(), 'turas-deepsec-'));
  const list = join(directory, 'files.txt');
  const manifest = join(directory, 'manifest.json');
  const comment = join(directory, 'comment.md');
  const data = join(directory, 'data');
  writeFileSync(list, `${paths.join('\n')}\n`, { mode: 0o600 });
  writeFileSync(manifest, JSON.stringify(paths), { mode: 0o600 });
  try {
    stageDeepsecContext(process.cwd(), data);
    // The model-driven scanner can run tools. Give it only its own scratch home,
    // a trusted executable path and the single Gateway credential it needs.
    const env = {
      NODE_ENV: 'production' as const,
      PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: directory,
      DEEPSEC_DATA_ROOT: data,
      [keyVariable]: key,
    };
    const modelOptions = [
      '--project-id',
      deepsecProject,
      '--agent',
      deepsecAgent,
      '--model',
      deepsecModel,
      '--ai-provider',
      'openai',
      '--ai-base-url',
      gateway,
      '--ai-api-key-env',
      keyVariable,
    ];
    const processArgs = (concurrency: number, recovery: boolean) => [
      cli,
      'process',
      ...modelOptions,
      '--thinking-level',
      'medium',
      '--concurrency',
      String(concurrency),
      // The scanner runs the complete reviewed partition in parallel batches.
      // Leave time for revalidation inside Vercel's 900-second task window.
      ...(recovery
        ? ['--manifest', manifest]
        : ['--no-ignore', '--files-from', list, '--comment-out', comment]),
    ];
    const runProcess = (timeout: number, concurrency: number, recovery: boolean) =>
      spawnSync(process.execPath, processArgs(concurrency, recovery), {
        cwd: process.cwd(),
        encoding: 'utf8',
        env,
        timeout,
        killSignal: 'SIGKILL',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 1_048_576,
      });
    const started = Date.now();
    let result = runProcess(processTimeoutMs, 8, false);
    const findingExit = result.status === 1 && existsSync(comment);
    const firstCategory = cliFailureCategory(`${result.stdout}\n${result.stderr}`);
    const recoveryMs = scannerRecoveryMs(
      result.status,
      existsSync(comment),
      firstCategory,
      Date.now() - started,
    );
    let recovered = false;
    if (recoveryMs > 0) {
      // DeepSec keeps completed file checkpoints and retries errored/pending
      // files. Lower parallelism reduces another burst against the gateway.
      console.error(`DeepSec recovering incomplete scan (${firstCategory})`);
      result = runProcess(recoveryMs, 2, true);
      recovered = true;
    }
    // Direct mode writes a summary for findings. Recovery mode does not, and
    // its zero exit describes only work done on that invocation.
    if (result.status !== 0 && (result.status !== 1 || !existsSync(comment)))
      return {
        code: null,
        comment: timedOut(result.error)
          ? 'scanner timed out'
          : `scanner unavailable (exit ${exitLabel(result.status)}, report ${existsSync(comment) ? 'yes' : 'no'}, cause ${cliFailureCategory(`${result.stdout}\n${result.stderr}`)})`,
      };
    const reportProject = () =>
      spawnSync(process.execPath, [cli, 'report', '--project-id', deepsecProject], {
        cwd: process.cwd(),
        env,
        encoding: 'utf8',
        timeout: 15_000,
        killSignal: 'SIGKILL',
        stdio: ['ignore', 'ignore', 'ignore'],
      });
    const path = join(data, deepsecProject, 'reports', 'report.json');
    if (reportProject().status !== 0 || !existsSync(path))
      return { code: null, comment: 'scanner report unavailable' };
    let report = JSON.parse(readFileSync(path, 'utf8'));
    let hasFindings = scanReportHasFindings(report, paths);
    if (hasFindings === null && !recovered && partialScanReport(report, paths)) {
      const firstReport = report;
      // A strict subset is itself evidence of unfinished work. DeepSec may
      // return exit 1 with a finding summary but no recognizable error text.
      // Resume missing entries once; the complete report must retain findings.
      const transient = result.status === 0 || result.status === 1;
      const elapsed = Date.now() - started;
      const remaining = Math.min(maxRecoveryMs, processDeadlineMs - elapsed);
      if (transient && remaining >= 45_000) {
        // A zero exit can leave pending files in DeepSec's project checkpoint.
        // Resume only those entries once, then re-read the entire project report.
        console.error('DeepSec recovering incomplete report');
        result = runProcess(remaining, 2, true);
        recovered = true;
        if (result.status !== 0 && result.status !== 1)
          return { code: null, comment: 'scanner recovery unavailable' };
        if (reportProject().status !== 0 || !existsSync(path))
          return { code: null, comment: 'scanner report unavailable' };
        report = JSON.parse(readFileSync(path, 'utf8'));
        hasFindings = scanReportHasFindings(report, paths);
        if (!retainedPartialFindings(firstReport, report))
          return { code: null, comment: 'scanner report incomplete' };
      }
    }
    if (hasFindings === null || ((result.status === 1 || findingExit) && !hasFindings)) {
      // The report itself is private. Counts and fixed categories are enough
      // to distinguish a partial checkpoint from a contradictory CLI exit.
      console.error(
        `DeepSec report diagnostic: exit=${exitLabel(result.status)} cause=${cliFailureCategory(`${result.stdout}\n${result.stderr}`)} entries=${Array.isArray(report?.files) ? report.files.length : 'invalid'} expected=${paths.length} partial=${partialScanReport(report, paths)} verdict=${hasFindings === null ? 'invalid' : 'clean'} summary=${existsSync(comment)} recovered=${recovered}`,
      );
      return { code: null, comment: 'scanner report incomplete' };
    }
    if (!hasFindings) return { code: 0, comment: 'no findings' };
    const revalidateTimeoutMs = revalidationBudgetMs(Date.now() - started);
    if (revalidateTimeoutMs === 0) return { code: null, comment: 'revalidation time unavailable' };
    const revalidated = spawnSync(
      process.execPath,
      [
        cli,
        'revalidate',
        ...modelOptions,
        // Recheck candidate findings with more reasoning before failing the gate.
        '--thinking-level',
        'high',
        '--concurrency',
        '8',
        '--manifest',
        manifest,
      ],
      {
        cwd: process.cwd(),
        env,
        encoding: 'utf8',
        timeout: revalidateTimeoutMs,
        killSignal: 'SIGKILL',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 1_048_576,
      },
    );
    if (revalidated.status !== 0)
      return {
        code: null,
        comment: timedOut(revalidated.error)
          ? 'revalidation timed out'
          : `revalidation unavailable (exit ${exitLabel(revalidated.status)}, cause ${cliFailureCategory(`${revalidated.stdout}\n${revalidated.stderr}`)})`,
      };
    const finalReport = spawnSync(
      process.execPath,
      [cli, 'report', '--project-id', deepsecProject],
      {
        cwd: process.cwd(),
        env,
        encoding: 'utf8',
        timeout: 15_000,
        killSignal: 'SIGKILL',
        stdio: ['ignore', 'ignore', 'ignore'],
      },
    );
    if (finalReport.status !== 0 || !existsSync(path))
      return { code: null, comment: 'revalidation unavailable' };
    const final = JSON.parse(readFileSync(path, 'utf8'));
    if (scanReportHasFindings(final, paths) !== true)
      return { code: null, comment: 'revalidation report incomplete' };
    return revalidatedSummary(final, paths);
  } catch {
    return { code: null, comment: 'scanner unavailable' };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  let stage = 'prerequisites';
  try {
    assert.equal(process.argv.length, 2);
    const { application } = inventoryForCi(process.cwd());
    readDeepsecContext(process.cwd());
    stage = 'DeepSec';
    const changed = changedPathsForCi(process.cwd(), application);
    verifyRehearsalException(application, changed);
    const scan = deepsecScan(application, changed, (paths) => {
      const result = launchCli(paths);
      if (result.code === null) console.error(`DeepSec unavailable: ${result.comment}`);
      return result;
    });
    console.log(nativeDeepsecLine(scan));
    // A finding fails the gate; a clean projection passes it.
    process.exitCode = scan.code === 1 ? 1 : 0;
  } catch {
    console.error(`DeepSec check failed: ${stage}`);
    // An unobserved or malformed run is unavailable, never a pass.
    process.exitCode = 2;
  }
}
