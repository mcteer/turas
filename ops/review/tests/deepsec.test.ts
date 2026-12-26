import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEEPSEC_ISSUER,
  type DeepsecBinding,
  type DeepsecConfig,
  type DeepsecInput,
  type DeepsecScanResult,
  issueDeepsec,
  validateDeepsecConfig,
  validateDeepsecScan,
} from '../deepsec.ts';

// Deterministic 64-hex digests for the v2 binding.
const hex = (s: string) => s.repeat(64).slice(0, 64);
const CANDIDATE = hex('a1');
const ATTEMPT = hex('b2');
const PROJECTION = hex('c3');
const POLICY = hex('d4');
const ID = hex('e5');

const binding: DeepsecBinding = {
  version: 2,
  candidate: CANDIDATE,
  attempt: ATTEMPT,
  projection: PROJECTION,
  policy: POLICY,
};

const config: DeepsecConfig = {
  version: '2.3.16',
  agent: 'claude',
  maxCostUsd: 5,
  maxDurationMs: 600_000,
  ttlMs: 3_600_000,
};

const FILES = ['src/a.ts', 'src/b.ts', 'package.json', 'README.md'];

const evidence: [string, string][] = [
  ['project.json', hex('f6')],
  ['findings.jsonl', hex('07')],
];

function input(over: Partial<DeepsecInput> = {}): DeepsecInput {
  return { ...binding, id: ID, files: FILES, issued: 1_700_000_000_000, config, ...over };
}

function scan(over: Partial<DeepsecScanResult> = {}): DeepsecScanResult {
  return {
    code: 0,
    projectId: 'turas-review-abc123',
    scanned: ['src/a.ts', 'src/b.ts', 'package.json'],
    ignored: ['README.md'],
    comment: '## DeepSec\n\nNo findings.',
    evidence,
    ...over,
  };
}

// ---------------------------------------------------------------- config

test('deepsec config accepts a bounded, valid configuration', () => {
  assert.doesNotThrow(() => validateDeepsecConfig(config));
  // Boundary values are accepted.
  assert.doesNotThrow(() =>
    validateDeepsecConfig({ ...config, maxCostUsd: 0.01, maxDurationMs: 1, ttlMs: 1 }),
  );
});

test('deepsec config rejects unbounded or malformed values', () => {
  for (const over of [
    { version: '' },
    { version: 'latest' }, // a pin, not a floating tag
    { agent: 'gpt' },
    { maxCostUsd: -1 },
    { maxCostUsd: Number.MAX_SAFE_INTEGER },
    { maxDurationMs: 0 },
    { ttlMs: -5 },
    { ttlMs: Number.MAX_SAFE_INTEGER },
  ]) {
    // Exercise runtime validation with deliberately invalid external values.
    const invalid = { ...config, ...over } as DeepsecConfig;
    assert.throws(() => validateDeepsecConfig(invalid), JSON.stringify(over));
  }
});

// ------------------------------------------------------- scan validation

test('scan validation accepts an exact scope partition with retained evidence', () => {
  assert.doesNotThrow(() => validateDeepsecScan(scan(), FILES));
});

test('scan validation rejects scope drift (missing, extra, or duplicated files)', () => {
  // A reviewed file absent from both scanned and ignored.
  assert.throws(() => validateDeepsecScan(scan({ ignored: [] }), FILES));
  // An unreviewed file present in the scan.
  assert.throws(() => validateDeepsecScan(scan({ ignored: ['README.md', 'src/extra.ts'] }), FILES));
  // The same file counted twice.
  assert.throws(() =>
    validateDeepsecScan(scan({ scanned: [...scan().scanned, 'src/a.ts'] }), FILES),
  );
  // A file both scanned and ignored.
  assert.throws(() => validateDeepsecScan(scan({ ignored: ['README.md', 'package.json'] }), FILES));
});

test('scan validation rejects a malformed project identifier or empty evidence', () => {
  assert.throws(() => validateDeepsecScan(scan({ projectId: '' }), FILES));
  assert.throws(() => validateDeepsecScan(scan({ projectId: '../escape' }), FILES));
  assert.throws(() => validateDeepsecScan(scan({ evidence: [] }), FILES));
});

test('scan validation rejects a summary that is unbounded or carries absolute paths', () => {
  assert.throws(() => validateDeepsecScan(scan({ comment: 'x'.repeat(100_000) }), FILES));
  assert.throws(() =>
    validateDeepsecScan(scan({ comment: 'see /Users/runner/private/secret' }), FILES),
  );
  // The empty summary is allowed (no findings to report).
  assert.doesNotThrow(() => validateDeepsecScan(scan({ comment: '' }), FILES));
});

// ------------------------------------------------------------ issuance

test('a clean scan issues a passing verdict bound to the candidate', () => {
  const out = issueDeepsec(input(), scan());
  assert.equal(out.ok, true);
  if (!out.ok) return;
  const { verdict, proof, summary } = out.issued;
  assert.equal(verdict.version, 2);
  assert.equal(verdict.candidate, CANDIDATE);
  assert.equal(verdict.attempt, ATTEMPT);
  assert.equal(verdict.projection, PROJECTION);
  assert.equal(verdict.policy, POLICY);
  assert.equal(verdict.issuer, DEEPSEC_ISSUER);
  assert.equal(verdict.status, 'pass');
  assert.equal(verdict.issued, 1_700_000_000_000);
  assert.equal(verdict.expires, 1_700_000_000_000 + config.ttlMs);
  assert.match(verdict.reference, /^[a-f0-9]{64}$/);
  // The proof carries the same reference and lifetime for record registration.
  assert.deepEqual(proof, {
    issuer: DEEPSEC_ISSUER,
    reference: verdict.reference,
    issued: verdict.issued,
    expires: verdict.expires,
  });
  assert.equal(summary, scan().comment);
});

test('a findings scan issues a failing verdict with the redacted summary', () => {
  const comment = '## DeepSec\n\nFinding: unsanitized input in src/a.ts.';
  const out = issueDeepsec(input(), scan({ code: 1, comment }));
  assert.equal(out.ok, true);
  if (!out.ok) return;
  assert.equal(out.issued.verdict.status, 'fail');
  assert.equal(out.issued.summary, comment);
});

test('issuance is deterministic: identical evidence yields an identical reference', () => {
  const a = issueDeepsec(input(), scan());
  const b = issueDeepsec(input(), scan());
  assert.equal(a.ok && b.ok && a.issued.verdict.reference === b.issued.verdict.reference, true);
});

test('the reference changes when the retained evidence changes', () => {
  const a = issueDeepsec(input(), scan());
  const b = issueDeepsec(
    input(),
    scan({
      evidence: [
        ['project.json', hex('ff')],
        ['findings.jsonl', hex('07')],
      ],
    }),
  );
  assert.equal(a.ok && b.ok && a.issued.verdict.reference !== b.issued.verdict.reference, true);
});

test('an unavailable scan never yields a verdict', () => {
  for (const code of [2, null, 3, -1]) {
    const out = issueDeepsec(input(), scan({ code }));
    assert.equal(out.ok, false, `exit ${code}`);
    if (!out.ok) assert.ok(out.reason.length > 0);
  }
});

test('a verdict carries exactly the v2 review-contract fields', () => {
  const out = issueDeepsec(input(), scan());
  assert.equal(out.ok, true);
  if (!out.ok) return;
  const v = out.issued.verdict as unknown as Record<string, unknown>;
  assert.deepEqual(
    Object.keys(v).sort(),
    [
      'attempt',
      'candidate',
      'expires',
      'issuer',
      'issued',
      'policy',
      'projection',
      'reference',
      'status',
      'version',
    ].sort(),
  );
});

test('issueDeepsec rejects a malformed binding or file list loudly', () => {
  // A non-fingerprint binding digest is a contract error, not a scan anomaly.
  assert.throws(() => issueDeepsec(input({ candidate: 'not-a-digest' }), scan()));
  assert.throws(() => issueDeepsec(input({ files: [] }), scan()));
  assert.throws(() => issueDeepsec(input({ issued: -1 }), scan()));
});
