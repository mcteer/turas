import { createHash } from 'node:crypto';
import { instant, validId } from './data-policy.ts';

// Public version fingerprint of the journey source, not an authorization secret.
// The issuer independently checks authority before this rubric compatibility check.
export const journeySource = 'e586a8def1d6e52b5b9dd8dbcfe8928086977c09ecd81c05c1bad0cf7852e37e';
// This rubric took effect on 2026-12-17; earlier assessments use their prior version.
export const effectiveFrom = '2026-12-17T00:00:00Z';
export type Track = 'engineering' | 'business';
// Versioned machine vocabulary. Proof components are reviewed assertions, never extracted from prose.
const catalog = [
  ['S1.owner', 'L', 'accountable operator support'],
  ['S1.approval', 'G', 'access data destination'],
  ['S1.checks', 'V', 'acceptance recovery'],
  ['S1.use', 'A', 'intended live'],
  ['S1.benefit', 'A', 'baseline comparable measured'],
  ['S2.controls', 'G', 'risk identity permissions data entitlements approvals'],
  ['S2.denial', 'G', 'denied'],
  ['S2.failure', 'V', 'caught thresholds'],
  ['S2.evals', 'V', 'evaluated'],
  ['S2.monitor', 'P', 'actionable limits'],
  ['S2.recovery', 'P', 'incident rehearsal operator'],
  ['S3.path', 'P', 'approved shared standard'],
  ['S3.independent', 'P', 'deployed operated owned unassisted'],
  ['S3.support', 'L', 'cost recovery support onboarding'],
  ['S4.changes', 'C', 'attributed assisted'],
  ['S4.fault', 'V', 'independent injected caught'],
  ['S4.authority', 'G', 'review release compliant'],
  ['S4.comparison', 'A', 'improved comparable human quality effort'],
  ['S5.loop', 'C', 'owned demand specification isolated verified authorized released automated'],
  ['S5.feedback', 'P', 'observed reproducible feedback'],
  ['S5.recovery', 'G', 'interrupted escalated recovered separate'],
  ['S6.functions', 'B', 'owner independent recurring'],
  ['S6.outcomes', 'A', 'comparable measured'],
  ['S6.controls', 'G', 'independent approvals'],
  ['S6.reconcile', 'B', 'reconciled routed'],
  ['S6.fallback', 'B', 'rehearsed'],
  ['S6.improvement', 'C', 'identified traced approved released measured'],
  ['S7.units', 'A', 'measured verified'],
  ['S7.onboard', 'P', 'repeatable shared audited'],
  ['S7.emergency', 'G', 'exercised sustained'],
  ['S7.loop', 'B', 'crossUnit measured'],
  ['S7.portfolio', 'L', 'executive evidence lifecycle retirement'],
] as const;
export const requirements = Object.freeze(
  catalog.map(([code, dimension, parts], index) => {
    const stage = Number(code[1]);
    const ordinal = index - catalog.findIndex(([c]) => c[1] === code[1]) + 1;
    const track = stage <= 3 ? 'either' : stage <= 5 ? 'engineering' : 'business';
    const scope = [
      '',
      'workload',
      'workload',
      'pairs',
      'creation',
      'creation',
      'functions',
      'portfolio',
    ][stage];
    const prior = stage === 6 ? [3, 5] : stage === 1 ? [] : [stage - 1];
    return Object.freeze({
      code,
      dimension,
      stage,
      ordinal,
      track,
      scope,
      applicability: code === 'S2.evals' ? 'model' : 'always',
      mandatory: true,
      prior: Object.freeze(prior),
      components: Object.freeze(parts.split(' ')),
    });
  }),
);
export const ruleDigest = createHash('sha256')
  .update(JSON.stringify([1, effectiveFrom, requirements]))
  .digest('hex');
export function verifyRubric(pin: { version: number; source: string; rules: string; at: string }) {
  return (
    pin.version === 1 &&
    pin.source === journeySource &&
    pin.rules === ruleDigest &&
    instant(pin.at) &&
    Date.parse(pin.at) >= Date.parse(effectiveFrom)
  );
}

type Exemption = { reviewerId: string; reviewedAt: string; reason: string; authorized: boolean };
type WorkloadContext = { agentic: boolean; creationRequired: boolean };
const nonblank = (v: unknown) => typeof v === 'string' && v.trim().length > 0;
export function permittedExemption(
  code: string,
  review: Exemption | null,
  c: WorkloadContext & { usesModel: boolean; proven: boolean },
) {
  if (
    review?.authorized !== true ||
    !validId(review.reviewerId) ||
    !instant(review.reviewedAt) ||
    !nonblank(review.reason) ||
    c.proven !== true
  )
    return false;
  return (
    (code === 'S2.evals' && c.usesModel === false) ||
    (code === 'C' && c.agentic === false && c.creationRequired === false)
  );
}
export type DimensionInput = {
  dimension: string;
  score: number | null;
  basis: string;
  proof: { revisionId: string; basis: string; authorized: boolean; current: boolean } | null;
  review: Exemption | null;
};
const levels = new Map<string, number | null>([
  ['unknown', 0],
  ['absent', 0],
  ['once', 1],
  ['repeated', 2],
  ['independent', 3],
  ['improving', 4],
  ['inapplicable', null],
]);
export function dimensionScores(rows: readonly DimensionInput[], c: WorkloadContext) {
  const output: Record<string, { score: number | null; basis: string }> = {};
  if (rows.length !== 7) return null;
  for (const { dimension, score, basis, proof, review } of rows) {
    if (
      !/^[APGVCBL]$/.test(dimension) ||
      Object.hasOwn(output, dimension) ||
      !levels.has(basis) ||
      levels.get(basis) !== score
    )
      return null;
    if (
      basis === 'unknown'
        ? proof !== null
        : !proof ||
          !validId(proof.revisionId) ||
          proof.basis !== basis ||
          proof.authorized !== true ||
          proof.current !== true
    )
      return null;
    if (
      basis === 'inapplicable'
        ? dimension !== 'C' ||
          !permittedExemption('C', review, { ...c, proven: !!proof, usesModel: true })
        : review !== null
    )
      return null;
    output[dimension] = { basis, score };
  }
  return output;
}
export type Gap = {
  code: string;
  ownerId: string;
  reason: string;
  risk: string;
  action: string;
  acceptanceTest: string;
  baseline: string | null;
  target: string | null;
  measurementGap: string | null;
  reviewTrigger: string;
};
const order = new Map<string, number>(requirements.map((row, index) => [row.code, index]));
/** Format only the server evaluator's scoped decision. Incomplete coverage cannot establish a first gap. */
export function projectAssessment(input: {
  scopeRevisionId: string;
  track: Track;
  coverage: 'complete' | 'partial';
  verifiedStage: number | null;
  proposedTarget: number | null;
  gaps: readonly Gap[];
}) {
  const { scopeRevisionId, track, coverage, proposedTarget, verifiedStage } = input;
  if (
    !validId(scopeRevisionId) ||
    !['engineering', 'business'].includes(track) ||
    !['complete', 'partial'].includes(coverage) ||
    [verifiedStage, proposedTarget].some(
      (v) => v !== null && (!Number.isInteger(v) || v < 1 || v > 7),
    )
  )
    return null;
  const seen = new Set<string>();
  for (const g of input.gaps) {
    if (
      !order.has(g.code) ||
      seen.has(g.code) ||
      !validId(g.ownerId) ||
      ![g.reason, g.action, g.risk, g.acceptanceTest, g.reviewTrigger].every(nonblank)
    )
      return null;
    if (
      g.measurementGap === null
        ? !nonblank(g.baseline) || !nonblank(g.target)
        : !nonblank(g.measurementGap) || g.baseline !== null || g.target !== null
    )
      return null;
    seen.add(g.code);
  }
  const gaps = input.gaps.toSorted((a, b) => (order.get(a.code) ?? 0) - (order.get(b.code) ?? 0));
  return {
    scopeRevisionId,
    track,
    coverage,
    proposedTarget,
    verifiedStage: coverage === 'complete' ? verifiedStage : null,
    firstUnmet: coverage === 'complete' ? (gaps[0]?.code ?? null) : null,
    gaps,
  };
}

export type Member = {
  team: string;
  workload: string;
  functionId: string;
  unit: string;
  usesModel: boolean;
};
export type Component = {
  team: string;
  code: string;
  component: string;
  workload: string;
  instance: string;
  source: string;
};
type CreationLink = {
  track: Track;
  stage: number | null;
  current: boolean;
  sameRubric: boolean;
  periodMatches: boolean;
  authorized: boolean;
  usedPath: boolean;
  pairs: readonly { team: string; workload: string }[];
  ancestry: readonly string[];
};
/** Trusted, freshly authorized proof only. A source is the stable report identity, not its locator. */
export type Journey = {
  assessment: string;
  track: Track;
  target: number;
  members: readonly Member[];
  proofs: readonly Component[];
  portfolio: boolean;
  windows: readonly { from: string; to: string }[];
  link: CreationLink | null;
  exemptions?: ReadonlyMap<string, Exemption>;
};
type Rule = (typeof requirements)[number];
function complete(rule: Rule, proofs: readonly Component[]) {
  return groups(proofs).some((rows) =>
    rule.components.every((part) => rows.some((p) => p.component === part)),
  );
}
function groups(proofs: readonly Component[]) {
  return Object.values(
    Object.groupBy(proofs, (p) => JSON.stringify([p.team, p.workload, p.instance])),
  ).filter((rows): rows is Component[] => !!rows);
}
function samePair(a: Pick<Member, 'team' | 'workload'>, b: Pick<Member, 'team' | 'workload'>) {
  return a.team === b.team && a.workload === b.workload;
}
function covered(input: Journey, rule: Rule, proofs: readonly Component[]) {
  if (!input.members.length) return false;
  if (
    rule.stage === 3 &&
    !input.members.some((a) =>
      input.members.some((b) => a.team !== b.team && a.workload !== b.workload),
    )
  )
    return false;
  return input.members.every((m) => {
    if (
      rule.code === 'S2.evals' &&
      permittedExemption(rule.code, input.exemptions?.get(`${m.team}:${m.workload}`) ?? null, {
        usesModel: m.usesModel,
        agentic: true,
        creationRequired: true,
        proven: true,
      })
    )
      return true;
    return complete(
      rule,
      proofs.filter((p) => samePair(p, m)),
    );
  });
}
// One instance cannot borrow a missing step or a production observation from another.
function repeated(rule: Rule, proofs: readonly Component[], loops: readonly Component[]) {
  const loop = requirements.find((r) => r.code === 'S5.loop');
  const eligible = groups(proofs).flatMap((rows) => {
    if (!complete(rule, rows)) return [];
    if (rule.code !== 'S5.feedback') return [rows];
    const cycle = loops.filter((p) => samePair(p, rows[0]) && p.instance === rows[0].instance);
    return loop && complete(loop, cycle) ? [[...rows, ...cycle]] : [];
  });
  return eligible.some((a, i) =>
    eligible
      .slice(i + 1)
      .some(
        (b) =>
          a[0].instance !== b[0].instance && a.every((x) => b.every((y) => x.source !== y.source)),
      ),
  );
}
function linkedCreation({ link, assessment, members }: Journey) {
  return (
    !!link &&
    link.track === 'engineering' &&
    link.stage === 5 &&
    link.current &&
    link.sameRubric &&
    link.periodMatches &&
    link.authorized &&
    link.usedPath &&
    link.pairs.length > 0 &&
    link.pairs.every((pair) => members.some((m) => samePair(m, pair))) &&
    new Set(link.pairs.map((p) => JSON.stringify([p.team, p.workload]))).size ===
      link.pairs.length &&
    link.ancestry.length > 0 &&
    !link.ancestry.includes(assessment) &&
    new Set(link.ancestry).size === link.ancestry.length
  );
}
function wider(input: Journey, rule: Rule, proofs: readonly Component[]) {
  const { members, windows } = input;
  if (
    rule.code === 'S6.functions' &&
    new Set(members.map((m) => m.functionId).filter(nonblank)).size < 2
  )
    return false;
  if (rule.code === 'S7.units') {
    if (!input.portfolio || new Set(members.map((m) => m.unit).filter(nonblank)).size < 2)
      return false;
    const periods = windows.filter(
      (w) => instant(w.from) && instant(w.to) && Date.parse(w.from) < Date.parse(w.to),
    );
    return periods.some((a) =>
      periods.some(
        (b) =>
          Date.parse(a.to) <= Date.parse(b.from) &&
          members.every((m) => {
            const rows = proofs.filter((p) => samePair(p, m));
            const first = rows.filter((p) => p.instance === a.from),
              second = rows.filter((p) => p.instance === b.from);
            return (
              complete(rule, first) &&
              complete(rule, second) &&
              first.every((x) => second.every((y) => x.source !== y.source))
            );
          }),
      ),
    );
  }
  return rule.stage === 6 && rule.code !== 'S6.improvement'
    ? covered(input, rule, proofs)
    : complete(rule, proofs);
}
export function evaluateJourney(input: Journey) {
  const gaps: string[] = [];
  let verifiedStage: number | null = null;
  const stages = input.track === 'engineering' ? [1, 2, 3, 4, 5] : [1, 2, 3, 6, 7];
  for (const stage of stages) {
    if (stage === 6 && !linkedCreation(input)) gaps.push('S5.loop');
    for (const rule of requirements.filter((r) => r.stage === stage)) {
      const proofs = input.proofs.filter(
        (p) =>
          p.code === rule.code &&
          nonblank(p.instance) &&
          nonblank(p.source) &&
          input.members.some((m) => samePair(p, m)),
      );
      const met =
        stage >= 6
          ? wider(input, rule, proofs)
          : rule.stage <= 3
            ? covered(input, rule, proofs)
            : ['S4.changes', 'S5.loop', 'S5.feedback'].includes(rule.code)
              ? repeated(
                  rule,
                  proofs,
                  input.proofs.filter((p) => p.code === 'S5.loop' && nonblank(p.source)),
                )
              : complete(rule, proofs);
      if (!met) gaps.push(rule.code);
    }
    if (!gaps.length) verifiedStage = stage;
  }
  return { verifiedStage, firstUnmet: gaps[0] ?? null, gaps };
}
