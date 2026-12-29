import { createHash } from 'node:crypto';
import { type NativeSummary, type SummaryPins, verifySummary } from './ci-summary.ts';
import type { Exit } from './command.ts';
import { digest, fingerprint, sameFingerprint } from './evidence.ts';
import { relativePath, revisionPattern } from './ledger.ts';
import { buildInput, knownPromptPath } from './prepare.ts';

// The trusted runner authenticates the issuers and the complete inventory BEFORE
// reducing it to an offline build. No file inside the candidate supplies trust.
type Inventory = { version: number; revision: string | null; files: [string, string, string][] };
type Binding = { candidate: string; revision: string; policy: string; validUntil: number };
type Approval = Binding & { version: number; approvedDigest: string; base: string };
type Verdict = Binding & { issuedAt: number; issuer: string; status: string };
type Coverage = [string, boolean][];
type Bundle = {
  coverage: { base: Coverage; candidate: Coverage };
  version: number;
  baseKind: string;
  base: Inventory;
  candidate: Inventory;
  deepsec: Verdict;
  prompt: Verdict & { base: string; evaluation?: Record<string, unknown> };
};
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const classifications = new Set(['instruction', 'planning-tooling', 'private-design', 'source']);

function prompts(inventory: Inventory, coverage: Coverage, tracked: boolean) {
  if (
    inventory.version !== 1 ||
    !Array.isArray(inventory.files) ||
    !inventory.files.length ||
    !Array.isArray(coverage) ||
    coverage.length !== inventory.files.length ||
    (tracked
      ? typeof inventory.revision !== 'string' ||
        inventory.revision === 'no-commit' ||
        !revisionPattern.test(inventory.revision)
      : inventory.revision !== null)
  ) {
    throw Error('invalid inventory');
  }
  const instructions = [];
  let previous = '';
  for (const [index, row] of inventory.files.entries()) {
    if (!Array.isArray(row) || row.length !== 3) throw Error('missing classification');
    const [path, sha, kind] = row;
    const decision = coverage[index];
    if (
      !Array.isArray(decision) ||
      decision.length !== 2 ||
      decision[0] !== path ||
      typeof decision[1] !== 'boolean'
    )
      throw Error('missing prompt review');
    if (!relativePath(path) || previous >= path || !fingerprint(sha) || !classifications.has(kind))
      throw Error('ambiguous inventory');
    previous = path;
    // A known instruction path cannot be downgraded by a metadata label. For
    // embedded prompts the independent full-source classification is mandatory.
    if (decision[1] || kind === 'instruction' || knownPromptPath(path))
      instructions.push([path, sha]);
  }
  return hash(instructions);
}

function evaluated(e: Record<string, unknown> | undefined) {
  if (
    e?.method !== 'DSPy/GEPA' ||
    !['isolated', 'bounded', 'tuned', 'safety', 'human'].every((key) => e[key] === true)
  )
    return false;
  if (![e.model, e.tools].every((v) => typeof v === 'string' && v.trim() !== '')) return false;
  const sets = [e.training, e.validation, e.holdout];
  return (
    new Set(sets).size === 3 &&
    [...sets, e.baseline, e.rollback].every((v) => typeof v === 'string' && fingerprint(v))
  );
}

/** 1 is an authenticated failure. Missing, ambiguous or stale evidence is 2. */
export function reviews(
  value: unknown,
  authority: unknown,
  now: number,
  built?: [string, string][],
): Exit {
  try {
    const bundle = value as Bundle;
    const trust = authority as Approval;
    if (
      // Version 1 is historical only: never reinterpret a hybrid native record.
      [trust, bundle, bundle.deepsec, bundle.prompt].some((record) =>
        [
          'attempt',
          'projection',
          'input',
          'task',
          'summary',
          'controls',
          'tools',
          'suites',
          'withdrawn',
          'changed',
          'reference',
          'issued',
          'expires',
        ].some((field) => field in record),
      ) ||
      'version' in bundle.deepsec ||
      'version' in bundle.prompt ||
      trust.version !== 1 ||
      bundle.version !== 1 ||
      !Number.isSafeInteger(now) ||
      !Number.isSafeInteger(trust.validUntil) ||
      trust.validUntil <= now ||
      trust.policy !== 'baseline-v1' ||
      !sameFingerprint(trust.approvedDigest, hash(bundle)) ||
      trust.base !== hash(bundle.base) ||
      trust.candidate !== hash(bundle.candidate) ||
      trust.base === trust.candidate ||
      trust.revision !== (bundle.candidate.revision ?? 'no-commit') ||
      !['git', 'pre-edit'].includes(bundle.baseKind)
    )
      return 2;
    const git = bundle.baseKind === 'git';
    const changed =
      prompts(bundle.base, bundle.coverage.base, git) !==
      prompts(bundle.candidate, bundle.coverage.candidate, git);
    if (git && bundle.base.revision === bundle.candidate.revision) return 2;
    // The runner first evaluates full-source coverage before filtering. CI also
    // supplies the actual staged package before and after running the checks.
    if (built !== undefined) {
      const approved = bundle.candidate.files
        .filter(([path]) => buildInput(path))
        .map(([path, sha]): [string, string] => [path, sha]);
      if (digest(approved) !== digest(built)) return 2;
    }
    const { deepsec, prompt } = bundle;
    if (
      deepsec.issuer !== 'vercel-labs-deepsec' ||
      prompt.issuer !== 'independent-review' ||
      prompt.base !== trust.base
    )
      return 2;
    for (const verdict of [deepsec, prompt]) {
      if (
        verdict.candidate !== trust.candidate ||
        verdict.revision !== trust.revision ||
        verdict.policy !== trust.policy ||
        !Number.isSafeInteger(verdict.issuedAt) ||
        !Number.isSafeInteger(verdict.validUntil) ||
        verdict.issuedAt > now ||
        verdict.validUntil <= now
      )
        return 2;
    }
    if (deepsec.status === 'fail' || prompt.status === 'fail') return 1;
    if (deepsec.status !== 'pass') return 2;
    if (!changed)
      return prompt.status === 'not-applicable' && prompt.evaluation === undefined ? 0 : 2;
    return prompt.status === 'pass' && evaluated(prompt.evaluation) ? 0 : 2;
  } catch {
    return 2;
  }
}

/** Bind the two protected observations to this exact decision, not just its run. */
export function routineReference(
  candidate: string,
  attempt: string,
  policy: string,
  evaluation: string,
) {
  return hash(['routine-prompt-v1', candidate, attempt, policy, evaluation]);
}

type NativeBinding = {
  version: 2;
  candidate: string;
  attempt: string;
  projection: string;
  policy: string;
};
type NativeVerdict = NativeBinding & { issued: number; expires: number; reference: string };
export type ReviewBundleV2 = NativeBinding & {
  input: string;
  task: 'ci:checks';
  summary?: NativeSummary;
  deepsec?: NativeVerdict & {
    issuer: 'vercel-ci' | 'vercel-labs-deepsec';
    status: 'pass' | 'fail';
  };
  prompt?: NativeVerdict & {
    issuer: 'independent-review';
    routine?: { policy: string; evaluation: string };
    status: 'pass' | 'fail' | 'not-applicable';
  };
};
export type ReviewApprovalV2 = NativeBinding &
  SummaryPins & {
    input: string;
    approvedDigest: string;
    validUntil: number;
    withdrawn: readonly string[];
    changed: boolean;
  };

const bindingKeys = ['version', 'candidate', 'attempt', 'projection', 'policy'] as const;
function fields(record: object, required: readonly string[], optional: readonly string[] = []) {
  return (
    Object.getPrototypeOf(record) === Object.prototype &&
    required.every((k) => Object.hasOwn(record, k)) &&
    Reflect.ownKeys(record).every((k) => {
      const descriptor = Object.getOwnPropertyDescriptor(record, k);
      return (
        typeof k === 'string' &&
        (required.includes(k) || optional.includes(k)) &&
        descriptor?.enumerable &&
        'value' in descriptor
      );
    })
  );
}
const time = (n: number) => Number.isSafeInteger(n) && n >= 0;

/** The protected caller authenticates the detached approval and current withdrawal
 * list. A digest supplied by the candidate itself is never authority. */
export function reviewsV2(value: unknown, authority: unknown, now: number): Exit {
  return evaluateV2(value, authority, now, false);
}

/** A prompt failure alone must never authorize a security repair notification. */
export function hasSecurityFailure(value: unknown, authority: unknown, now: number): boolean {
  return securityDecision(value, authority, now) === 1;
}

/** Stage result only. A pass here is never the complete review decision. */
export function securityDecision(value: unknown, authority: unknown, now: number): Exit {
  return evaluateV2(value, authority, now, true);
}

function evaluateV2(value: unknown, authority: unknown, now: number, securityOnly: boolean): Exit {
  try {
    const bundle = value as ReviewBundleV2;
    const approval = authority as ReviewApprovalV2;
    if (
      !fields(approval, [
        ...bindingKeys,
        'input',
        'controls',
        'tools',
        'suites',
        'approvedDigest',
        'validUntil',
        'withdrawn',
        'changed',
      ]) ||
      !fields(bundle, [...bindingKeys, 'input', 'task'], ['summary', 'deepsec', 'prompt']) ||
      approval.version !== 2 ||
      !time(now) ||
      !time(approval.validUntil) ||
      approval.validUntil <= now ||
      typeof approval.changed !== 'boolean' ||
      ![
        approval.candidate,
        approval.attempt,
        approval.projection,
        approval.policy,
        approval.input,
        approval.controls,
      ].every(fingerprint) ||
      !Array.isArray(approval.withdrawn) ||
      !Array.from(approval.withdrawn).every(fingerprint) ||
      new Set(approval.withdrawn).size !== approval.withdrawn.length ||
      !bindingKeys.every((k) => bundle[k] === approval[k]) ||
      bundle.input !== approval.input ||
      bundle.task !== 'ci:checks' ||
      !sameFingerprint(approval.approvedDigest, hash(bundle))
    )
      return 2;

    // Evaluate independent adverse evidence even when the other decision or
    // terminal CI observation is unavailable. Passing always requires all three.
    const scan = reviewVerdict('deepsec', bundle.deepsec, approval, now);
    if (securityOnly) return scan;
    const prompt = reviewVerdict('prompt', bundle.prompt, approval, now);
    if (scan === 1 || prompt === 1) return 1;
    if (scan !== 0 || prompt !== 0 || bundle.deepsec?.reference === bundle.prompt?.reference)
      return 2;
    verifySummary(bundle.summary, approval);
    return 0;
  } catch {
    return 2;
  }
}

/** Validate one authenticated issuer record independently of terminal CI.
 * A single passing record never constitutes a passing review. */
export function reviewVerdict(
  kind: 'deepsec' | 'prompt',
  proof: ReviewBundleV2['deepsec'] | ReviewBundleV2['prompt'],
  approval: NativeBinding & Pick<ReviewApprovalV2, 'changed' | 'withdrawn'>,
  now: number,
): Exit {
  if (
    !proof ||
    !fields(
      proof,
      [...bindingKeys, 'issued', 'expires', 'reference', 'issuer', 'status'],
      kind === 'prompt' ? ['routine'] : [],
    ) ||
    !bindingKeys.every((k) => proof[k] === approval[k]) ||
    // Historical bundles stay readable. Live aggregation additionally binds the
    // Vercel task reference to the current, corroborated provider execution.
    (kind === 'deepsec'
      ? proof.issuer !== 'vercel-ci' && proof.issuer !== 'vercel-labs-deepsec'
      : proof.issuer !== 'independent-review') ||
    !time(proof.issued) ||
    proof.issued > now ||
    !time(proof.expires) ||
    proof.expires <= now ||
    !fingerprint(proof.reference) ||
    approval.withdrawn.includes(proof.reference)
  )
    return 2;
  // A changed prompt cannot pass on an issuer status alone: its authenticated
  // record must identify the policy and evaluation used for this attempt.
  if (kind === 'prompt' && approval.changed && proof.status === 'pass' && !('routine' in proof))
    return 2;
  if ('routine' in proof) {
    const r = proof.routine;
    if (
      !approval.changed ||
      !r ||
      !fields(r, ['policy', 'evaluation']) ||
      ![r.policy, r.evaluation].every(
        (ref) => fingerprint(ref) && !approval.withdrawn.includes(ref),
      ) ||
      r.policy === r.evaluation ||
      routineReference(approval.candidate, approval.attempt, r.policy, r.evaluation) !==
        proof.reference
    )
      return 2;
  }
  if (proof.status === 'fail') return 1;
  const expected = kind === 'prompt' && !approval.changed ? 'not-applicable' : 'pass';
  return proof.status === expected ? 0 : 2;
}
