import { createHash } from 'node:crypto';
import type { Exit } from './command.ts';
import { digest, fingerprint } from './evidence.ts';
import { relativePath, revisionPattern } from './ledger.ts';
import { buildInput } from './prepare.ts';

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
    if (
      decision[1] ||
      kind === 'instruction' ||
      /(?:^|\/)(?:(?:agents|instructions?|skills?)\.md|templates?\/|[^/]*template[^/]*$)/i.test(
        path,
      )
    )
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
      trust.version !== 1 ||
      bundle.version !== 1 ||
      !Number.isSafeInteger(now) ||
      !Number.isSafeInteger(trust.validUntil) ||
      trust.validUntil <= now ||
      trust.policy !== 'baseline-v1' ||
      trust.approvedDigest !== hash(bundle) ||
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
