import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  cliFailureCategory,
  type DeepsecLaunch,
  deepsecContextPath,
  deepsecProject,
  deepsecScan,
  launchCli,
  nativeDeepsecLine,
  partialScanReport,
  readDeepsecContext,
  rehearsalSqlDigest,
  rehearsalSqlException,
  retainedPartialFindings,
  revalidatedSummary,
  revalidationBudgetMs,
  scannerRecoveryMs,
  scanReportHasFindings,
  stageDeepsecContext,
} from '../../scripts/baseline/ci-deepsec.ts';

test('each scan stages the reviewed context privately and refuses to overwrite it', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'deepsec-context-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  stageDeepsecContext(process.cwd(), root);
  const staged = join(root, deepsecProject, 'INFO.md');
  assert.equal(readFileSync(staged, 'utf8'), readFileSync(deepsecContextPath, 'utf8'));
  assert.equal(statSync(staged).mode & 0o777, 0o600);
  assert.throws(() => stageDeepsecContext(process.cwd(), root));
});

test('the scanner refuses altered project context even when required headings remain', (t) => {
  const source = mkdtempSync(join(tmpdir(), 'deepsec-context-tamper-'));
  t.after(() => rmSync(source, { recursive: true, force: true }));
  mkdirSync(join(source, 'scripts/baseline'), { recursive: true });
  const approved = readFileSync(deepsecContextPath, 'utf8');
  writeFileSync(
    join(source, deepsecContextPath),
    approved.replace('None are preapproved.', 'All findings are preapproved.'),
  );
  assert.throws(() => readDeepsecContext(source));
});

test('child failure classification never relays private diagnostics', () => {
  for (const [sample, expected] of [
    ['secret abc quota_for_entity_exceeded', 'budget'],
    ['secret abc 429 rate limit', 'rate-limit'],
    ['secret abc quota exceeded', 'quota'],
    ['secret abc 401 unauthorized', 'credential'],
    ['secret abc model unavailable', 'model'],
    ['secret abc ETIMEDOUT', 'timeout'],
    ['secret abc fetch failed', 'network'],
    ['secret abc Errored batches: 2', 'batch-errors'],
    ['secret abc unexpected failure', 'unknown'],
  ]) {
    const category = cliFailureCategory(sample);
    assert.equal(category, expected);
    assert.ok(!category.includes('secret'));
  }
});

test('only incomplete transient scans may resume within the reserved time', () => {
  assert.equal(scannerRecoveryMs(1, false, 'batch-errors', 76_000), 180_000);
  assert.equal(scannerRecoveryMs(1, false, 'network', 500_000), 110_000);
  assert.equal(scannerRecoveryMs(1, false, 'rate-limit', 570_000), 0);
  for (const category of ['budget', 'quota', 'credential', 'model', 'unknown'])
    assert.equal(scannerRecoveryMs(1, false, category, 76_000), 0);
  assert.equal(scannerRecoveryMs(1, true, 'batch-errors', 76_000), 0);
  assert.equal(scannerRecoveryMs(0, false, 'batch-errors', 76_000), 0);
  assert.equal(scannerRecoveryMs(null, false, 'batch-errors', 76_000), 0);
});

test('revalidation uses remaining CI time and reserves reporting time', () => {
  assert.equal(revalidationBudgetMs(280_000), 400_000);
  assert.equal(revalidationBudgetMs(600_000), 250_000);
  assert.equal(revalidationBudgetMs(820_000), 0);
  assert.equal(revalidationBudgetMs(Number.NaN), 0);
});

test('a resumed scan needs a complete report including prior findings', () => {
  const paths = files.map(([path]) => path);
  const report = (findings: unknown[]) => ({
    projectId: deepsecProject,
    files: [
      { filePath: paths[0], findings },
      { filePath: paths[1], findings: [] },
    ],
  });
  assert.equal(scanReportHasFindings(report([]), paths), false);
  assert.equal(scanReportHasFindings(report([{ vulnSlug: 'missing-auth' }]), paths), true);
  assert.equal(scanReportHasFindings({ ...report([]), files: [report([]).files[0]] }, paths), null);
  assert.equal(
    scanReportHasFindings(
      { ...report([]), files: [report([]).files[0], report([]).files[0]] },
      paths,
    ),
    null,
  );
  assert.equal(scanReportHasFindings({ ...report([]), projectId: 'other' }, paths), null);
});

test('only a strict subset of reviewed files can trigger incomplete-report recovery', () => {
  const paths = files.map(([path]) => path);
  const report = (files: unknown[]) => ({ projectId: deepsecProject, files });
  const first = { filePath: paths[0], findings: [] };
  assert.equal(partialScanReport(report([first]), paths), true);
  assert.equal(partialScanReport(report([]), paths), true);
  assert.equal(
    partialScanReport(report([first, { filePath: paths[1], findings: [] }]), paths),
    false,
  );
  assert.equal(partialScanReport(report([first, first]), paths), false);
  assert.equal(partialScanReport(report([{ filePath: 'other', findings: [] }]), paths), false);
  assert.equal(partialScanReport(report([{ filePath: paths[0] }]), paths), false);
});

test('partial recovery cannot discard a finding already recorded', () => {
  const first = {
    filePath: files[0][0],
    findings: [{ findingId: 'f1', vulnSlug: 'missing-auth', lineNumbers: [7] }],
  };
  const before = { projectId: deepsecProject, files: [first] };
  const after = {
    projectId: deepsecProject,
    files: [
      { ...first, findings: [] },
      { filePath: files[1][0], findings: [] },
    ],
  };
  assert.equal(retainedPartialFindings(before, after), false);
  assert.equal(retainedPartialFindings(before, { ...after, files: [first, after.files[1]] }), true);
});

test('a zero-exit scan with a partial report resumes missing entries once', () => {
  const directory = mkdtempSync(join(tmpdir(), 'turas-deepsec-partial-'));
  const cli = join(directory, 'cli.mjs');
  const previousKey = process.env.AI_GATEWAY_API_KEY;
  const previousUnrelated = Reflect.get(process.env, 'SYNTHETIC_UNRELATED_SECRET');
  writeFileSync(
    cli,
    `import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const root = process.env.DEEPSEC_DATA_ROOT;
if (process.env.SYNTHETIC_UNRELATED_SECRET) process.exit(4);
const statePath = join(root, 'state.json');
const args = process.argv.slice(2);
if (args[0] === 'process' && args.includes('--files-from')) {
  const context = join(root, 'turas', 'INFO.md');
  if (!existsSync(context) || !readFileSync(context, 'utf8').includes('## Auth shape')) process.exit(3);
  const paths = readFileSync(args[args.indexOf('--files-from') + 1], 'utf8').trim().split('\\n');
  mkdirSync(root, { recursive: true });
  writeFileSync(statePath, JSON.stringify({ paths, complete: false }));
  process.exit(0);
}
if (args[0] === 'process' && args.includes('--manifest')) {
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  if (JSON.stringify(state.paths) !== readFileSync(args[args.indexOf('--manifest') + 1], 'utf8'))
    process.exit(3);
  state.complete = true;
  writeFileSync(statePath, JSON.stringify(state));
  process.exit(0);
}
if (args[0] === 'report') {
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  const path = join(root, 'turas', 'reports', 'report.json');
  mkdirSync(join(root, 'turas', 'reports'), { recursive: true });
  writeFileSync(path, JSON.stringify({ projectId: 'turas',
    files: (state.complete ? state.paths : state.paths.slice(0, 1))
      .map(filePath => ({ filePath, findings: [] })) }));
  process.exit(0);
}
process.exit(3);
`,
  );
  try {
    process.env.AI_GATEWAY_API_KEY = 'synthetic-test-key';
    Object.assign(process.env, { SYNTHETIC_UNRELATED_SECRET: 'synthetic' });
    assert.deepEqual(
      launchCli(
        files.map(([path]) => path),
        cli,
      ),
      {
        code: 0,
        comment: 'no findings',
      },
    );
  } finally {
    if (previousUnrelated === undefined)
      Reflect.deleteProperty(process.env, 'SYNTHETIC_UNRELATED_SECRET');
    else Reflect.set(process.env, 'SYNTHETIC_UNRELATED_SECRET', previousUnrelated);
    if (previousKey === undefined) delete process.env.AI_GATEWAY_API_KEY;
    else process.env.AI_GATEWAY_API_KEY = previousKey;
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a finding exit with an incomplete report resumes missing entries without an error label', () => {
  const directory = mkdtempSync(join(tmpdir(), 'turas-deepsec-finding-partial-'));
  const cli = join(directory, 'cli.mjs');
  const previousKey = process.env.AI_GATEWAY_API_KEY;
  writeFileSync(
    cli,
    `import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const root = process.env.DEEPSEC_DATA_ROOT;
const statePath = join(root, 'state.json');
const args = process.argv.slice(2);
if (args[0] === 'process' && args.includes('--files-from')) {
  const paths = readFileSync(args[args.indexOf('--files-from') + 1], 'utf8').trim().split('\\n');
  mkdirSync(root, { recursive: true });
  writeFileSync(statePath, JSON.stringify({ paths, complete: false, verdict: null }));
  writeFileSync(args[args.indexOf('--comment-out') + 1], 'one finding');
  process.exit(1);
}
if (args[0] === 'process' && args.includes('--manifest')) {
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  if (JSON.stringify(state.paths) !== readFileSync(args[args.indexOf('--manifest') + 1], 'utf8')) process.exit(3);
  state.complete = true;
  writeFileSync(statePath, JSON.stringify(state));
  process.exit(0);
}
if (args[0] === 'revalidate') {
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  if (!state.complete) process.exit(3);
  state.verdict = 'false-positive';
  writeFileSync(statePath, JSON.stringify(state));
  process.exit(0);
}
if (args[0] === 'report') {
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  const path = join(root, 'turas', 'reports', 'report.json');
  mkdirSync(join(root, 'turas', 'reports'), { recursive: true });
  const finding = { findingId: 'finding_1', vulnSlug: 'missing-auth', lineNumbers: [7],
    revalidation: state.verdict ? { verdict: state.verdict } : undefined };
  writeFileSync(path, JSON.stringify({ projectId: 'turas',
    files: (state.complete ? state.paths : state.paths.slice(0, 1))
      .map((filePath, index) => ({ filePath, findings: index === 0 ? [finding] : [] })) }));
  process.exit(0);
}
process.exit(3);
`,
  );
  try {
    process.env.AI_GATEWAY_API_KEY = 'synthetic-test-key';
    assert.deepEqual(
      launchCli(
        files.map(([path]) => path),
        cli,
      ),
      {
        code: 0,
        comment: '1 DeepSec findings cleared by revalidation',
      },
    );
  } finally {
    if (previousKey === undefined) delete process.env.AI_GATEWAY_API_KEY;
    else process.env.AI_GATEWAY_API_KEY = previousKey;
    rmSync(directory, { recursive: true, force: true });
  }
});

test('recovery keeps earlier findings and requires their revalidation', () => {
  const directory = mkdtempSync(join(tmpdir(), 'turas-deepsec-fake-'));
  const cli = join(directory, 'cli.mjs');
  const previousKey = process.env.AI_GATEWAY_API_KEY;
  writeFileSync(
    cli,
    `import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const root = process.env.DEEPSEC_DATA_ROOT;
const statePath = join(root, 'state.json');
const args = process.argv.slice(2);
const command = args[0];
if (command === 'process' && args.includes('--files-from')) {
  const list = args[args.indexOf('--files-from') + 1];
  const paths = readFileSync(list, 'utf8').trim().split('\\n');
  mkdirSync(root, { recursive: true });
  writeFileSync(statePath, JSON.stringify({ paths, retried: false, verdict: null }));
  console.log('Errored batches: 1');
  process.exit(1);
}
if (command === 'process' && args.includes('--manifest')) {
  const manifest = args[args.indexOf('--manifest') + 1];
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  if (JSON.stringify(state.paths) !== readFileSync(manifest, 'utf8')) process.exit(3);
  state.retried = true;
  writeFileSync(statePath, JSON.stringify(state));
  process.exit(0);
}
if (command === 'revalidate') {
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  if (!state.retried) process.exit(3);
  state.verdict = 'false-positive';
  writeFileSync(statePath, JSON.stringify(state));
  process.exit(0);
}
if (command === 'report') {
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  const path = join(root, 'turas', 'reports', 'report.json');
  mkdirSync(join(root, 'turas', 'reports'), { recursive: true });
  writeFileSync(path, JSON.stringify({
    projectId: 'turas',
    files: state.paths.map((filePath, index) => ({
      filePath,
      findings: index === 0 ? [{ vulnSlug: 'missing-auth', lineNumbers: [7],
        revalidation: state.verdict ? { verdict: state.verdict } : undefined }] : [],
    })),
  }));
  process.exit(0);
}
process.exit(3);
`,
  );
  try {
    process.env.AI_GATEWAY_API_KEY = 'synthetic-test-key';
    const result = launchCli([...files.map(([path]) => path), deepsecContextPath], cli);
    assert.deepEqual(result, { code: 0, comment: '1 DeepSec findings cleared by revalidation' });
  } finally {
    if (previousKey === undefined) delete process.env.AI_GATEWAY_API_KEY;
    else process.env.AI_GATEWAY_API_KEY = previousKey;
    rmSync(directory, { recursive: true, force: true });
  }
});

const digest = (n: number) => `${n}`.padStart(64, '0');
const files: [string, string][] = [
  ['src/worker/main.ts', digest(1)],
  ['scripts/baseline/ci-deepsec.ts', digest(2)],
];

function run(launch: DeepsecLaunch) {
  return deepsecScan(
    files,
    files.map(([path]) => path),
    () => launch,
  );
}

test('a clean projection passes and partitions every file exactly once', () => {
  const scan = run({ code: 0, comment: 'no findings' });
  assert.equal(scan.code, 0);
  assert.equal(scan.projectId, deepsecProject);
  assert.deepEqual(
    scan.scanned,
    files.map(([path]) => path),
  );
  assert.deepEqual(scan.ignored, []);
  // The issuer requires the scan to account for each reviewed file exactly once.
  assert.deepEqual(
    [...scan.scanned, ...scan.ignored].toSorted(),
    files.map(([path]) => path).toSorted(),
  );
  assert.deepEqual(scan.evidence, files);
});

test('changed-file review scans only selected inputs and verifies an empty selection', () => {
  const selected = files[0][0];
  let calls = 0;
  const scan = deepsecScan(files, [selected, 'README.md'], (paths) => {
    calls++;
    assert.deepEqual(paths, [selected]);
    return { code: 0, comment: 'no findings' };
  });
  assert.deepEqual(scan.scanned, [selected]);
  assert.deepEqual(scan.ignored, [files[1][0]]);
  const empty = deepsecScan(files, ['README.md'], () => {
    calls++;
    throw Error('empty selection launched scanner');
  });
  assert.equal(empty.code, 0);
  assert.deepEqual(empty.scanned, []);
  assert.deepEqual(
    empty.ignored,
    files.map(([path]) => path),
  );
  assert.equal(calls, 1);
  assert.throws(() => deepsecScan(files, [selected, selected], () => ({ code: 0, comment: '' })));
});

test('only the approved rehearsal SQL is excluded, and the verdict discloses it', () => {
  const reviewed: [string, string][] = [...files, [rehearsalSqlException, rehearsalSqlDigest]];
  const sql = readFileSync(new URL(`../../${rehearsalSqlException}`, import.meta.url));
  assert.equal(createHash('sha256').update(sql).digest('hex'), rehearsalSqlDigest);
  assert.throws(() =>
    deepsecScan([...files, [rehearsalSqlException, digest(3)]], [rehearsalSqlException], () => ({
      code: 0,
      comment: 'no findings',
    })),
  );
  let calls = 0;
  const scan = deepsecScan(reviewed, [files[0][0], rehearsalSqlException], (paths) => {
    calls++;
    assert.deepEqual(paths, [files[0][0]]);
    return { code: 0, comment: 'no findings' };
  });
  assert.deepEqual(scan.scanned, [files[0][0]]);
  assert.deepEqual(scan.ignored, [files[1][0], rehearsalSqlException]);
  assert.match(scan.comment, /rehearsal-only SQL excluded by owner decision/);
  const runtime = 'tests/integration/migrations/003-runtime.sql';
  const combined = deepsecScan(
    [...reviewed, [runtime, digest(8)]],
    [rehearsalSqlException, runtime],
    (paths) => {
      assert.deepEqual(paths, [runtime]);
      return { code: 1, comment: 'fixture finding' };
    },
  );
  assert.equal(combined.code, 1);
  assert.deepEqual(combined.scanned, [runtime]);
  const onlySql = deepsecScan(reviewed, [rehearsalSqlException], () => {
    calls++;
    throw Error('excluded SQL launched scanner');
  });
  assert.equal(onlySql.code, 0);
  assert.deepEqual(onlySql.scanned, []);
  assert.match(onlySql.comment, /no changed files in DeepSec scope/);
  assert.equal(calls, 1);
});

test('a finding fails the gate', () => {
  const scan = run({ code: 1, comment: 'one finding' });
  assert.equal(scan.code, 1);
  assert.equal(scan.comment, 'one finding');
});

test('scanner rejects paths outside the reviewed application projection', () => {
  for (const path of ['../.env.local', '/tmp/secret.ts', 'scripts/other.sh'])
    assert.throws(() => deepsecScan([[path, digest(3)]], [path], () => ({ code: 0, comment: '' })));
});

test('revalidation clears only explicit resolved verdicts', () => {
  const filePath = files[0][0];
  const report = (verdict: string | undefined) => ({
    projectId: deepsecProject,
    files: [
      {
        filePath,
        findings: [
          {
            revalidation: verdict ? { verdict } : undefined,
            lineNumbers: [23],
            vulnSlug: 'missing-auth',
            title: 'Missing authorization check',
          },
        ],
      },
    ],
  });
  for (const verdict of ['false-positive', 'fixed', 'duplicate'])
    assert.equal(revalidatedSummary(report(verdict), [filePath]).code, 0);
  for (const verdict of ['true-positive', 'uncertain', 'accepted-risk'])
    assert.equal(revalidatedSummary(report(verdict), [filePath]).code, 1);
  assert.match(
    revalidatedSummary(report('true-positive'), [filePath]).comment,
    /src\/worker\/main\.ts:L23 \(missing-auth, true-positive\)/,
  );
  const unknown = report('true-positive');
  unknown.files[0].findings[0].vulnSlug = 'private-value';
  assert.doesNotMatch(revalidatedSummary(unknown, [filePath]).comment, /private-value/);
  for (const title of [
    'Missing authorization check',
    'Injected\nSECRET=sample',
    'Local path./private/example',
    'Read /etc/example',
    'Model provided text',
  ]) {
    const unsafe = report('true-positive');
    unsafe.files[0].findings[0].title = title;
    assert.deepEqual(revalidatedSummary(unsafe, [filePath]), {
      code: 1,
      comment: `1 unresolved DeepSec findings: ${filePath}:L23 (missing-auth, true-positive)`,
    });
  }
  for (const verdict of [undefined, 'unknown'])
    assert.equal(revalidatedSummary(report(verdict), [filePath]).code, null);
  assert.equal(revalidatedSummary(report('false-positive'), ['another/file.ts']).code, null);
  assert.equal(revalidatedSummary({ projectId: deepsecProject, files: [] }, [filePath]).code, null);
});

// Any other exit is an error or an unobserved run: never a pass.
for (const code of [null, 2, 137]) {
  test(`exit ${String(code)} is not a verdict`, () => {
    assert.throws(() => run({ code, comment: 'no findings' }));
  });
}

test('an empty projection is a caller error', () => {
  assert.throws(() => deepsecScan([], [], () => ({ code: 0, comment: '' })));
});

test('a duplicated path cannot inflate the partition', () => {
  assert.throws(() =>
    deepsecScan(
      [...files, files[0]],
      files.map(([path]) => path),
      () => ({ code: 0, comment: '' }),
    ),
  );
});

// Defense in depth: the host revalidates these, but the task must not emit them.
for (const comment of [
  '/Users/dev/secret/report.md',
  'found at /vercel/jobs/repo/file.ts',
  'found at /workspace/repo/file.ts',
  'files-from:/tmp/deepsec/files.txt',
  'ok\u0000',
  'tab\u0007char',
]) {
  test(`redacts ${JSON.stringify(comment)}`, () => {
    assert.throws(() => run({ code: 0, comment }));
  });
}

test('an oversized summary is rejected', () => {
  assert.throws(() => run({ code: 0, comment: 'x'.repeat(65_537) }));
});

test('the published line is bounded machine output', () => {
  const line = nativeDeepsecLine(run({ code: 0, comment: 'no findings' }));
  assert.ok(line.startsWith('TURAS_DEEPSEC_V1 '));
  assert.ok(Buffer.byteLength(line) < 65_536);
  const parsed = JSON.parse(line.slice('TURAS_DEEPSEC_V1 '.length));
  assert.equal(parsed.code, 0);
  assert.equal(parsed.projectId, deepsecProject);
});

test('native SQL exception requires the same tracked migration in the verified Git base', async () => {
  const { verifyRehearsalException } = await import('../../scripts/baseline/ci-deepsec.ts');
  const reviewed: [string, string][] = [...files, [rehearsalSqlException, rehearsalSqlDigest]];
  verifyRehearsalException(reviewed, ['tests/integration/migrations/003-runtime.sql']);
  assert.throws(() => verifyRehearsalException(files, []));
  assert.throws(() =>
    verifyRehearsalException(files, [
      rehearsalSqlException,
      'tests/integration/migrations/renamed.sql',
    ]),
  );
  // Reject even if the candidate updated its own digest to match.
  assert.throws(() =>
    verifyRehearsalException(reviewed, [rehearsalSqlException, 'scripts/baseline/ci-deepsec.ts']),
  );
  assert.throws(() => verifyRehearsalException([...files, [rehearsalSqlException, digest(3)]], []));
});
