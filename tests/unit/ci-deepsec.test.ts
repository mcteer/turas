import assert from 'node:assert/strict';
import test from 'node:test';
import {
  cliFailureCategory,
  type DeepsecLaunch,
  deepsecProject,
  deepsecScan,
  nativeDeepsecLine,
  revalidatedSummary,
} from '../../scripts/baseline/ci-deepsec.ts';

test('child failure classification never relays private diagnostics', () => {
  for (const [sample, expected] of [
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

const digest = (n: number) => `${n}`.padStart(64, '0');
const files: [string, string][] = [
  ['src/worker/main.ts', digest(1)],
  ['scripts/baseline/ci-deepsec.ts', digest(2)],
];

function run(launch: DeepsecLaunch) {
  return deepsecScan(files, () => launch);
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

test('a finding fails the gate', () => {
  const scan = run({ code: 1, comment: 'one finding' });
  assert.equal(scan.code, 1);
  assert.equal(scan.comment, 'one finding');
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
  assert.throws(() => deepsecScan([], () => ({ code: 0, comment: '' })));
});

test('a duplicated path cannot inflate the partition', () => {
  assert.throws(() => deepsecScan([...files, files[0]], () => ({ code: 0, comment: '' })));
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
