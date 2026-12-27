// DeepSec verdict producer (operator side, independent of candidate execution).
//
// Validates a bounded DeepSec scan result and issues the v2 review verdict the
// aggregate gate consumes: exit 0 is a pass, exit 1 is a fail, and any other
// exit (or an unverifiable result) is unavailable and never a pass. The
// reference digests the binding together with the retained evidence and the
// redacted summary, so identical evidence re-issues identically and changed
// evidence changes the reference. Full evidence is retained privately by the
// host; only the verdict, a proof record and the redacted summary cross the
// boundary, and the summary never carries absolute local paths.
//
// This module is pure: the host supplies the scan result from a bounded run of
// the pinned CLI (see the hosted qualification flow). Contract violations in
// the input throw; scan anomalies return an unavailable outcome instead.

import { createHash } from 'node:crypto';

const createHashDigest = (s: string) => createHash('sha256').update(s).digest('hex');

export const DEEPSEC_ISSUER = 'vercel-labs-deepsec';

const hex64 = (s: unknown) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const rel = (s: unknown) =>
  typeof s === 'string' &&
  s.length > 0 &&
  s.length <= 512 &&
  !s.startsWith('/') &&
  !s.includes('\\') &&
  !s.split('/').some((p) => p === '' || p === '.' || p === '..') &&
  /^[\w.@+()/[\]-]+$/.test(s);
const projectIdPattern = /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/;
const maxCommentBytes = 65_536;
function hasControlChars(text: string) {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 32 && code !== 9 && code !== 10 && code !== 13) return true;
  }
  return false;
}
// Defense in depth: DeepSec's own summary is redacted, but a leaked absolute
// local path must never reach the repair notification either.
const absolutePath = /(^|[\s`"'(])\/(?:Users|home|root|var|tmp|etc|opt|private|proc|sys)\//;

export type DeepsecBinding = {
  version: 2;
  candidate: string;
  attempt: string;
  projection: string;
  policy: string;
};

export type DeepsecConfig = {
  version: string;
  agent: 'claude' | 'codex' | 'pi';
  maxCostUsd: number;
  maxDurationMs: number;
  ttlMs: number;
};

export type DeepsecScanResult = {
  code: number | null;
  projectId: string;
  scanned: string[];
  ignored: string[];
  comment: string;
  evidence: [string, string][];
};

export type DeepsecInput = DeepsecBinding & {
  id: string;
  files: string[];
  issued: number;
  config: DeepsecConfig;
};

export type DeepsecVerdict = DeepsecBinding & {
  issued: number;
  expires: number;
  reference: string;
  issuer: 'vercel-labs-deepsec';
  status: 'pass' | 'fail';
};

export type DeepsecProof = {
  issuer: 'vercel-labs-deepsec';
  reference: string;
  issued: number;
  expires: number;
};

export type DeepsecIssued = {
  verdict: DeepsecVerdict;
  proof: DeepsecProof;
  summary: string;
};

export type DeepsecOutcome = { ok: true; issued: DeepsecIssued } | { ok: false; reason: string };

function requireValid(ok: boolean) {
  if (!ok) throw Error('invalid deepsec input');
}

export function validateDeepsecConfig(config: DeepsecConfig) {
  requireValid(
    config &&
      typeof config.version === 'string' &&
      /^\d+\.\d+\.\d+$/.test(config.version) &&
      (config.agent === 'claude' || config.agent === 'codex' || config.agent === 'pi') &&
      Number.isFinite(config.maxCostUsd) &&
      config.maxCostUsd > 0 &&
      config.maxCostUsd <= 10_000 &&
      Number.isSafeInteger(config.maxDurationMs) &&
      config.maxDurationMs >= 1 &&
      config.maxDurationMs <= 86_400_000 &&
      Number.isSafeInteger(config.ttlMs) &&
      config.ttlMs >= 1 &&
      config.ttlMs <= 86_400_000,
  );
}

export function validateDeepsecScan(scan: DeepsecScanResult, files: string[]) {
  requireValid(
    scan &&
      typeof scan.projectId === 'string' &&
      projectIdPattern.test(scan.projectId) &&
      Array.isArray(scan.scanned) &&
      Array.isArray(scan.ignored) &&
      scan.scanned.every(rel) &&
      scan.ignored.every(rel) &&
      new Set(scan.scanned).size === scan.scanned.length &&
      new Set(scan.ignored).size === scan.ignored.length &&
      typeof scan.comment === 'string' &&
      scan.comment.length <= maxCommentBytes &&
      !hasControlChars(scan.comment) &&
      !absolutePath.test(scan.comment) &&
      Array.isArray(scan.evidence) &&
      scan.evidence.length > 0 &&
      scan.evidence.every(([path, value]) => rel(path) && hex64(value)) &&
      new Set(scan.evidence.map(([path]) => path)).size === scan.evidence.length,
  );
  // The scan must account for every reviewed file exactly once: investigated
  // or ignored, never dropped, duplicated or extended beyond the projection.
  const partition = new Set<string>([...scan.scanned, ...scan.ignored]);
  const expected = new Set(files);
  requireValid(
    partition.size === scan.scanned.length + scan.ignored.length &&
      partition.size === expected.size &&
      [...partition].every((f) => expected.has(f)),
  );
}

export function issueDeepsec(input: DeepsecInput, scan: DeepsecScanResult): DeepsecOutcome {
  // Contract violations are loud; they are caller errors, not scan anomalies.
  requireValid(
    input &&
      input.version === 2 &&
      hex64(input.candidate) &&
      hex64(input.attempt) &&
      hex64(input.projection) &&
      hex64(input.policy) &&
      hex64(input.id) &&
      Array.isArray(input.files) &&
      input.files.length > 0 &&
      input.files.every(rel) &&
      new Set(input.files).size === input.files.length &&
      Number.isSafeInteger(input.issued) &&
      input.issued > 0,
  );
  validateDeepsecConfig(input.config);
  // Any exit other than 0/1 is an error or an unobserved run: never a pass.
  if (scan?.code !== 0 && scan?.code !== 1) {
    return { ok: false, reason: `deepsec exit ${String(scan?.code)}` };
  }
  try {
    validateDeepsecScan(scan, input.files);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  const reference = createHashDigest(
    JSON.stringify([
      input.version,
      input.candidate,
      input.attempt,
      input.projection,
      input.policy,
      scan.evidence.toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      scan.comment,
    ]),
  );
  const verdict: DeepsecVerdict = {
    version: 2,
    candidate: input.candidate,
    attempt: input.attempt,
    projection: input.projection,
    policy: input.policy,
    issued: input.issued,
    expires: input.issued + input.config.ttlMs,
    reference,
    issuer: DEEPSEC_ISSUER,
    status: scan.code === 1 ? 'fail' : 'pass',
  };
  return {
    ok: true,
    issued: {
      verdict,
      proof: {
        issuer: DEEPSEC_ISSUER,
        reference,
        issued: verdict.issued,
        expires: verdict.expires,
      },
      summary: scan.comment,
    },
  };
}
