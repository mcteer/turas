// Integration: the DeepSec verdict producer (deepsec.ts) joined to the
// protected gate (reviews.ts evaluateV2). This proves R205's contract
// end-to-end, which neither side proved alone: a verdict actually issued by
// issueDeepsec is accepted by reviewsV2, BLOCKS the gate (exit 1) on a failing
// scan, passes (exit 0) on a clean scan, is never a pass when the scan is
// unavailable, and drives hasSecurityFailure so the operator dispatches the
// private repair notification to the coding agent.
//
// The bundle/approval fixture mirrors the proven v2 pattern in decision.test.ts;
// the only difference is that bundle.deepsec is issueDeepsec output, not a
// literal. If the producer's verdict ever drifts from the consumer's contract,
// these tests fail instead of every real verdict being silently rejected.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { tools } from '../../../scripts/baseline/ci-summary.ts';
import {
  hasSecurityFailure,
  reviewsV2,
  routineReference,
} from '../../../scripts/baseline/reviews.ts';
import {
  DEEPSEC_ISSUER,
  type DeepsecBinding,
  type DeepsecConfig,
  type DeepsecInput,
  type DeepsecScanResult,
  issueDeepsec,
} from '../deepsec.ts';
import { candidateId } from '../records.ts';
import { attemptId } from '../release.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

const FILES = ['src/a.ts', 'src/b.ts', 'package.json', 'README.md'];
const EVIDENCE: [string, string][] = [
  ['project.json', 'f6'.repeat(64).slice(0, 64)],
  ['findings.jsonl', '07'.repeat(64).slice(0, 64)],
];

const CONFIG: DeepsecConfig = {
  version: '2.3.16',
  agent: 'claude',
  maxCostUsd: 5,
  maxDurationMs: 600_000,
  ttlMs: 80,
};

function deepsecInput(binding: DeepsecBinding, over: Partial<DeepsecInput> = {}): DeepsecInput {
  return {
    ...binding,
    id: 'e5'.repeat(64).slice(0, 64),
    files: FILES,
    issued: 110,
    config: CONFIG,
    ...over,
  };
}

function scan(code: number, over: Partial<DeepsecScanResult> = {}): DeepsecScanResult {
  return {
    code,
    projectId: 'turas-review-abc123',
    scanned: ['src/a.ts', 'src/b.ts', 'package.json'],
    ignored: ['README.md'],
    comment:
      code === 1
        ? '## DeepSec\n\nFinding: unsanitized input in src/a.ts.'
        : '## DeepSec\n\nNo findings.',
    evidence: EVIDENCE,
    ...over,
  };
}

function gateFixture() {
  const cand = {
    repository: 'example/application',
    pr: 3,
    head: 'a'.repeat(40),
    base: 'b'.repeat(40),
    tree: 'c'.repeat(40),
    inventory: sha('inventory'),
    projection: sha('projection'),
    policy: sha('policy'),
    generation: 1,
  };
  const run = { teamId: 'team_fixture', invocationId: 'inv_fixture', attempt: 2 };
  const attempt = attemptId(run);
  const candidate = candidateId(cand);
  const binding: DeepsecBinding = {
    version: 2,
    candidate,
    attempt,
    projection: cand.projection,
    policy: cand.policy,
  };
  const controls = sha('controls');
  const input = sha('input');
  const suite = 'tests/unit/check.test.ts';
  return { cand, attempt, candidate, binding, controls, input, suite };
}

// The protected caller authenticates this detached approval; approvedDigest is
// the canonical digest of the exact bundle, matching reviews.ts hash().
function approval(f: ReturnType<typeof gateFixture>, bundle: object, changed = true) {
  return {
    ...f.binding,
    input: f.input,
    changed,
    controls: f.controls,
    tools,
    suites: { [f.suite]: 3 },
    validUntil: 190,
    withdrawn: [] as string[],
    approvedDigest: sha(JSON.stringify(bundle)),
  };
}

test('a clean DeepSec scan issues a passing verdict the gate accepts (exit 0)', () => {
  const f = gateFixture();
  const out = issueDeepsec(deepsecInput(f.binding), scan(0));
  assert.equal(out.ok, true);
  if (!out.ok) return;
  const routine = { policy: f.binding.policy, evaluation: sha('prompt') };
  const prompt = {
    ...f.binding,
    issuer: 'independent-review' as const,
    status: 'pass' as const,
    routine,
    reference: routineReference(
      f.binding.candidate,
      f.binding.attempt,
      routine.policy,
      routine.evaluation,
    ),
    issued: 120,
    expires: 180,
  };
  const bundle = {
    ...f.binding,
    input: f.input,
    task: 'ci:checks' as const,
    deepsec: out.issued.verdict,
    prompt,
    summary: {
      version: 3 as const,
      projection: f.cand.projection,
      controls: f.controls,
      tools,
      steps: ['lint', 'typecheck', 'test', 'security'].map((name) => ({
        name,
        exit: 0,
      })),
      suites: [{ id: f.suite, passed: 3, failed: 0, skipped: 0, todo: 0, cancelled: 0 }],
    },
  };
  const auth = approval(f, bundle);
  assert.equal(out.issued.verdict.issuer, DEEPSEC_ISSUER);
  assert.equal(out.issued.verdict.status, 'pass');
  // The producer's verdict flows through the gate unchanged and passes.
  assert.equal(reviewsV2(bundle, auth, 150), 0);
  // A clean scan is not a security failure: no repair is dispatched.
  assert.equal(hasSecurityFailure(bundle, auth, 150), false);
});

test('a failing DeepSec scan blocks the gate (exit 1) and raises a security repair', () => {
  const f = gateFixture();
  const out = issueDeepsec(deepsecInput(f.binding), scan(1));
  assert.equal(out.ok, true);
  if (!out.ok) return;
  assert.equal(out.issued.verdict.status, 'fail');
  const bundle = {
    ...f.binding,
    input: f.input,
    task: 'ci:checks' as const,
    deepsec: out.issued.verdict,
  };
  const auth = approval(f, bundle);
  // The failing verdict is authenticated, then blocks: this is R205's gate.
  assert.equal(reviewsV2(bundle, auth, 150), 1);
  // The operator's security-failure detector fires, dispatching the repair.
  assert.equal(hasSecurityFailure(bundle, auth, 150), true);
});

test('an unavailable DeepSec scan is never a pass and raises no repair (exit 2)', () => {
  const f = gateFixture();
  const out = issueDeepsec(deepsecInput(f.binding), scan(2));
  assert.equal(out.ok, false);
  if (out.ok) return;
  assert.ok(out.reason.length > 0);
  // No verdict is issued, so the bundle carries no deepsec record at all.
  const bundle = { ...f.binding, input: f.input, task: 'ci:checks' as const };
  const auth = approval(f, bundle);
  assert.equal(reviewsV2(bundle, auth, 150), 2);
  assert.equal(hasSecurityFailure(bundle, auth, 150), false);
});
