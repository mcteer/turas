import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Client } from 'pg';
import { committed, type Issuer, type Receipt, type Writer } from './data-command.ts';
import {
  authorizedChange,
  type Identity,
  instant,
  issuanceGrants,
  qualified,
  type ReviewGrant,
  reviewDeadlines,
  shape,
  validateEnvelope,
  validateRequest,
  validId,
} from './data-policy.ts';
import {
  type DatedRecord,
  decideEvidence,
  encodeRecord,
  evidenceDigest,
  postureMeasure,
  type RecordStore,
  reconstruct,
  validateRecord,
} from './data-records.ts';
import {
  type Component,
  dimensionScores,
  evaluateJourney,
  type Gap,
  type Journey,
  type Member,
  projectAssessment,
  requirements,
  ruleDigest,
  type Track,
  verifyRubric,
} from './data-rubric.ts';

export type Reviewer = Issuer & { grants: readonly ReviewGrant[] };
type Citation = { revisionId: string; generation: number; locator: string };
type Binding = {
  teamId: string;
  workloadId: string;
  instance: string;
  components: string[];
  windowFrom: string | null;
  windowTo: string | null;
};
type Passage = Citation & {
  relation: 'supports' | 'contradicts';
  disposition: 'affirmed' | 'resolved' | 'unresolved';
  explanation: string;
  bindings: Binding[];
};
export type Finding = {
  code: string;
  result: 'passed' | 'failed' | 'unknown' | 'inapplicable' | 'expired' | 'disputed' | 'withdrawn';
  rationale: string;
  ownerId: string;
  risk: string;
  action: string;
  acceptanceTest: string;
  measureId: string | null;
  measurementGap: string | null;
  reviewTrigger: string;
  passages: Passage[];
};
export type Dimension = {
  dimension: string;
  score: number | null;
  basis: string;
  reason: string;
  proof: Citation | null;
};
export type AssessmentInput = {
  scopeId: string;
  scopeRevisionId: string;
  rubricId: string;
  source: string;
  rules: string;
  track: Track;
  periodFrom: string;
  periodTo: string;
  target: number | null;
  findings: Finding[];
  dimensions: Dimension[];
  creation: { revisionId: string; generation: number } | null;
};
export type Change = {
  key: string;
  customerId: string;
  targetId: string;
  expectedHead: string | null;
};
const text = (s: unknown) => typeof s === 'string' && !!s.trim();
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const citation = (p: Citation) =>
  validId(p.revisionId) && positive(p.generation) && text(p.locator);
const unique = (values: readonly string[]) => new Set(values).size === values.length;
function validIssue(t: Change, p: AssessmentInput) {
  if (
    !validateEnvelope({ t, p }) ||
    !shape(t, ['customerId', 'targetId', 'expectedHead', 'key']) ||
    ![t.key, t.targetId, t.customerId].every(validId) ||
    t.expectedHead !== null ||
    !shape(p, [
      'scopeId',
      'scopeRevisionId',
      'rubricId',
      'source',
      'rules',
      'track',
      'periodFrom',
      'periodTo',
      'target',
      'findings',
      'dimensions',
      'creation',
    ]) ||
    ![p.scopeId, p.scopeRevisionId, p.rubricId].every(validId) ||
    !['engineering', 'business'].includes(p.track) ||
    !instant(p.periodFrom) ||
    !instant(p.periodTo) ||
    Date.parse(p.periodFrom) >= Date.parse(p.periodTo) ||
    (p.target !== null && (!positive(p.target) || p.target > 7)) ||
    !Array.isArray(p.findings) ||
    !Array.isArray(p.dimensions) ||
    p.dimensions.length !== 7
  )
    return false;
  if (
    p.creation !== null &&
    (p.track !== 'business' ||
      !shape(p.creation, ['revisionId', 'generation']) ||
      !validId(p.creation.revisionId) ||
      !positive(p.creation.generation))
  )
    return false;
  const required = requirements.filter((r) => r.track === 'either' || r.track === p.track);
  if (required.length !== p.findings.length || !unique(p.findings.map((f) => f.code))) return false;
  for (const f of p.findings) {
    const rule = required.find((r) => r.code === f.code);
    if (
      !rule ||
      !shape(f, [
        'code',
        'result',
        'rationale',
        'ownerId',
        'risk',
        'action',
        'acceptanceTest',
        'measureId',
        'measurementGap',
        'reviewTrigger',
        'passages',
      ]) ||
      !validId(f.ownerId) ||
      ![f.rationale, f.action, f.acceptanceTest, f.reviewTrigger].every(text) ||
      !['low', 'medium', 'high', 'unknown'].includes(f.risk) ||
      !['passed', 'unknown', 'failed', 'expired', 'disputed', 'withdrawn', 'inapplicable'].includes(
        f.result,
      ) ||
      (f.measureId === null
        ? !text(f.measurementGap)
        : !validId(f.measureId) || f.measurementGap !== null) ||
      !Array.isArray(f.passages) ||
      !unique(
        f.passages.map((x) => JSON.stringify([x.revisionId.toLowerCase(), x.locator, x.relation])),
      )
    )
      return false;
    if (
      f.result === 'passed' &&
      (!f.passages.some((x) => x.disposition === 'affirmed') ||
        f.passages.some((x) => x.disposition === 'unresolved'))
    )
      return false;
    for (const x of f.passages) {
      if (
        !shape(x, [
          'revisionId',
          'generation',
          'locator',
          'relation',
          'disposition',
          'explanation',
          'bindings',
        ]) ||
        !citation(x) ||
        !text(x.explanation) ||
        !['supports', 'contradicts'].includes(x.relation) ||
        !(
          x.disposition === 'unresolved' ||
          x.disposition === (x.relation === 'supports' ? 'affirmed' : 'resolved')
        ) ||
        !Array.isArray(x.bindings) ||
        (x.disposition !== 'affirmed' && x.bindings.length)
      )
        return false;
      for (const b of x.bindings) {
        if (
          !shape(b, ['teamId', 'workloadId', 'instance', 'components', 'windowFrom', 'windowTo']) ||
          !validId(b.teamId) ||
          !validId(b.workloadId) ||
          !text(b.instance) ||
          !Array.isArray(b.components) ||
          !b.components.length ||
          !unique(b.components) ||
          b.components.some((part) => !rule.components.includes(part))
        )
          return false;
        if (
          rule.code === 'S7.units'
            ? !instant(b.windowFrom) ||
              !instant(b.windowTo) ||
              b.instance !== b.windowFrom ||
              Date.parse(b.windowFrom) < Date.parse(p.periodFrom) ||
              Date.parse(b.windowFrom) >= Date.parse(b.windowTo) ||
              Date.parse(b.windowTo) > Date.parse(p.periodTo)
            : b.windowFrom !== null || b.windowTo !== null
        )
          return false;
      }
    }
  }
  return p.dimensions.every(
    (d) =>
      shape(d, ['dimension', 'score', 'basis', 'reason', 'proof']) &&
      text(d.reason) &&
      (d.proof === null ||
        (shape(d.proof, ['revisionId', 'generation', 'locator']) && citation(d.proof))),
  );
}

/** Compare actual ordered rows and every prerequisite position, not only the claimed digest. */
export async function storedRubric(client: Client, w: string, id: string) {
  const { rows } = await client.query(
    `SELECT q.stable_code AS code,q.dimension,q.stage,q.ordinal,q.track_rule AS track,q.scope_rule AS scope,q.applicability,q.mandatory,q.components,
 ARRAY(SELECT e.prior_stage*100+e.prior_ordinal FROM customer_data.requirement_edge e WHERE (e.workspace_id,e.rubric_id,e.stage,e.ordinal)=(q.workspace_id,q.rubric_id,q.stage,q.ordinal) ORDER BY e.prior_stage,e.prior_ordinal) AS prior
 FROM customer_data.requirement q JOIN customer_data.rubric r ON (r.workspace_id,r.id)=(q.workspace_id,q.rubric_id)
 WHERE q.workspace_id=$1 AND q.rubric_id=$2 AND r.effective_from<=clock_timestamp() AND r.effective_to IS NULL ORDER BY q.stage,q.ordinal`,
    [w, id],
  );
  return catalogMatches(rows);
}
function catalogMatches(rows: unknown) {
  return isDeepStrictEqual(
    rows,
    requirements.map((r) => ({
      ...r,
      prior: requirements
        .filter((q) => r.prior.includes(q.stage))
        .map((q) => q.stage * 100 + q.ordinal),
    })),
  );
}

function requireValid(value: unknown): asserts value {
  if (!value) throw Object.assign(Error('unavailable'), { code: 'P1001' });
}
async function scopeMembers(client: Client, w: string, c: string, scope: string, rev: string) {
  const { rows } = await client.query<Member & { portfolio: boolean; current: boolean }>(
    `SELECT m.team_id AS team,m.workload_id AS workload,t.function_id AS "functionId",t.unit_id AS unit,l.uses_model AS "usesModel",r.kind='portfolio' AS portfolio,
 s.head_revision_id=r.id AND a.head_revision_id=t.id AND h.head_revision_id=l.id AS current
 FROM customer_data.scope_member m JOIN customer_data.capability_scope_revision r ON (r.workspace_id,r.customer_id,r.id)=(m.workspace_id,m.customer_id,m.scope_revision_id)
 JOIN customer_data.capability_scope s ON (s.workspace_id,s.customer_id,s.id)=(r.workspace_id,r.customer_id,r.parent_id)
 JOIN customer_data.team_revision t ON (t.workspace_id,t.customer_id,t.parent_id,t.id)=(m.workspace_id,m.customer_id,m.team_id,m.team_revision_id)
 JOIN customer_data.team a ON (a.workspace_id,a.customer_id,a.id)=(m.workspace_id,m.customer_id,m.team_id)
 JOIN customer_data.workload_revision l ON (l.workspace_id,l.customer_id,l.parent_id,l.id)=(m.workspace_id,m.customer_id,m.workload_id,m.workload_revision_id)
 JOIN customer_data.workload h ON (h.workspace_id,h.customer_id,h.id)=(m.workspace_id,m.customer_id,m.workload_id)
 WHERE (m.workspace_id,m.customer_id,r.parent_id,m.scope_revision_id)=($1,$2,$3,$4) ORDER BY m.team_id,m.workload_id`,
    [w, c, scope, rev],
  );
  return rows;
}
function journeyFor(
  p: AssessmentInput,
  assessment: string,
  members: Member[],
  portfolio: boolean,
  reviewerId: string,
  reviewedAt: string,
  link: Journey['link'],
  sources: Map<string, string>,
) {
  const proofs: Component[] = [];
  const periods = new Map<string, string>();
  const exemptions = new Map();
  for (const f of p.findings) {
    if (f.result === 'inapplicable') {
      requireValid(f.code === 'S2.evals' && members.every((m) => !m.usesModel));
      for (const m of members)
        exemptions.set(`${m.team}:${m.workload}`, {
          reviewerId,
          reviewedAt,
          reason: f.rationale,
          authorized: true,
        });
    }
    if (f.result !== 'passed') continue;
    for (const x of f.passages) {
      const source = sources.get(x.revisionId);
      requireValid(source);
      for (const b of x.bindings) {
        if (b.windowFrom && b.windowTo) {
          requireValid(!periods.has(b.windowFrom) || periods.get(b.windowFrom) === b.windowTo);
          periods.set(b.windowFrom, b.windowTo);
        }
        for (const component of b.components)
          proofs.push({
            team: b.teamId,
            workload: b.workloadId,
            component,
            code: f.code,
            instance: b.instance,
            source,
          });
      }
    }
  }
  return evaluateJourney({
    assessment,
    track: p.track,
    target: p.target ?? 1,
    members,
    proofs,
    portfolio,
    link,
    windows: Array.from(periods, ([from, to]) => ({ from, to })),
    exemptions,
  });
}
async function creationLink(
  client: Client,
  w: string,
  c: string,
  p: AssessmentInput,
  sources: Map<string, string | null>,
): Promise<Journey['link']> {
  if (!p.creation) return null;
  const { rows } = await client.query(
    `SELECT a.id,r.verified_stage AS stage,m.team_id AS team,m.workload_id AS workload,
 ARRAY(SELECT cycle.evidence_revision_id FROM (
   SELECT x.evidence_revision_id,b.instance,f.requirement_code
   FROM customer_data.finding f JOIN customer_data.requirement q ON (q.workspace_id,q.rubric_id,q.stable_code)=(f.workspace_id,f.rubric_id,f.requirement_code)
   JOIN customer_data.finding_evidence x ON (x.workspace_id,x.customer_id,x.finding_id)=(f.workspace_id,f.customer_id,f.id)
   JOIN customer_data.finding_component b ON (b.workspace_id,b.customer_id,b.passage_id)=(x.workspace_id,x.customer_id,x.id)
   WHERE (f.workspace_id,f.customer_id,f.assessment_revision_id,b.team_id,b.workload_id)=($1,$2,r.id,m.team_id,m.workload_id)
     AND f.requirement_code IN ('S5.loop','S5.feedback') AND f.result='passed' AND x.disposition='affirmed'
   GROUP BY x.evidence_revision_id,b.instance,f.requirement_code,q.components HAVING array_agg(b.component::text) @> q.components
 ) cycle GROUP BY cycle.evidence_revision_id,cycle.instance HAVING count(DISTINCT cycle.requirement_code)=2) AS cycles
 FROM customer_data.assessment a
 JOIN customer_data.assessment_revision r ON (r.workspace_id,r.customer_id,r.parent_id,r.id)=(a.workspace_id,a.customer_id,a.id,a.head_revision_id)
 JOIN customer_data.scope_member m ON (m.workspace_id,m.customer_id,m.scope_revision_id)=(r.workspace_id,r.customer_id,r.scope_revision_id)
 JOIN customer_data.scope_member included ON (included.workspace_id,included.customer_id,included.scope_revision_id,included.team_revision_id,included.workload_revision_id)=(m.workspace_id,m.customer_id,$7,m.team_revision_id,m.workload_revision_id)
 WHERE (a.workspace_id,a.customer_id,r.id,a.generation,a.rubric_id,a.track)=($1,$2,$3,$4,$5,'engineering') AND r.period_from=$6 AND r.period_to=$8
 AND r.verified_stage=5 AND customer_data.assessment_current($1,$2,$3)`,
    [
      w,
      c,
      p.creation.revisionId,
      p.creation.generation,
      p.rubricId,
      p.periodFrom,
      p.scopeRevisionId,
      p.periodTo,
    ],
  );
  if (!rows.length) return null;
  const improvement = p.findings.find((f) => f.code === 'S6.improvement');
  const traces =
    improvement?.passages.flatMap((x) =>
      x.bindings
        .filter((b) => b.components.includes('traced'))
        .map((b) => ({ binding: b, source: sources.get(x.revisionId) })),
    ) ?? [];
  // The independent business log must name the exact completed creation report, not just a factory.
  requireValid(
    improvement?.result === 'passed' &&
      traces.length &&
      traces.every(
        ({ binding: b, source }) =>
          source &&
          b.instance === source &&
          rows.some(
            (r) => r.team === b.teamId && r.workload === b.workloadId && r.cycles.includes(source),
          ),
      ),
  );
  return {
    track: 'engineering',
    stage: rows[0].stage,
    authorized: true,
    current: true,
    sameRubric: true,
    periodMatches: true,
    usedPath: true,
    pairs: rows.map(({ team, workload }) => ({ team, workload })),
    ancestry: [rows[0].id],
  };
}
async function prepareIssue(client: Client, a: Reviewer, t: Change, p: AssessmentInput) {
  const w = a.workspace,
    c = t.customerId;
  const now = new Date().toISOString();
  requireValid(
    verifyRubric({ source: p.source, rules: p.rules, version: 1, at: now }) &&
      (await storedRubric(client, w, p.rubricId)),
  );
  const members = await scopeMembers(client, w, c, p.scopeId, p.scopeRevisionId);
  requireValid(members.length && members.every((m) => m.current));
  const citations = [
    ...p.findings.flatMap((f) => f.passages),
    ...p.dimensions.flatMap((d) => (d.proof ? [d.proof] : [])),
  ];
  const { rows } = await client.query(
    `SELECT r.id,r.parent_id,r.author_id,r.locator,r.dimension_levels,r.creation_evidence_id,e.generation FROM customer_data.evidence_revision r JOIN customer_data.evidence e ON (e.workspace_id,e.customer_id,e.id,e.head_revision_id)=(r.workspace_id,r.customer_id,r.parent_id,r.id)
 WHERE (r.workspace_id,r.customer_id,r.scope_revision_id)=($1,$2,$3) AND r.id=ANY($4::uuid[]) AND r.claim_kind IN ('confirmed-fact','observation') AND r.classification<>'public' AND r.verified_at IS NOT NULL AND r.verified_at<=clock_timestamp()`,
    [w, c, p.scopeRevisionId, citations.map((x) => x.revisionId)],
  );
  for (const x of citations)
    requireValid(
      rows.some(
        (r) => r.id === x.revisionId && r.generation === x.generation && r.locator === x.locator,
      ),
    );
  const grants = issuanceGrants(
    {
      workspace: w,
      customer: c,
      membershipId: a.actor,
      scopeId: p.scopeId,
      rubricId: p.rubricId,
      authorized: true,
      access: a.access,
      expectedAccess: a.access,
      now: Date.now(),
      submitters: rows.map((r) => r.author_id),
    },
    p.findings.map((f) => f.code),
    a.grants,
  );
  requireValid(grants);
  const creationRequired =
    !!p.creation ||
    (p.target ?? 1) >= (p.track === 'engineering' ? 4 : 6) ||
    p.findings.some((f) => f.result !== 'unknown' && /^S[4-7]\./.test(f.code));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const scores = dimensionScores(
    p.dimensions.map((d) => ({
      ...d,
      proof: d.proof && {
        ...d.proof,
        basis: byId.get(d.proof.revisionId)?.dimension_levels?.['APGVCBL'.indexOf(d.dimension)],
        authorized: true,
        current: true,
      },
      review:
        d.basis === 'inapplicable'
          ? { reviewerId: a.actor, authorized: true, reviewedAt: now, reason: d.reason }
          : null,
    })),
    { creationRequired, agentic: members.some((m) => m.usesModel) },
  );
  requireValid(scores);
  const link = await creationLink(
    client,
    w,
    c,
    p,
    new Map(rows.map((r) => [r.id, r.creation_evidence_id])),
  );
  requireValid(
    link?.usedPath || !p.findings.some((f) => f.result === 'passed' && /^S[67]\./.test(f.code)),
  );
  const result = journeyFor(
    p,
    t.targetId,
    members,
    members[0].portfolio,
    a.actor,
    now,
    link,
    new Map(rows.map((r) => [r.id, r.parent_id])),
  );
  requireValid(!p.findings.some((f) => f.result === 'passed' && result.gaps.includes(f.code)));
  return { grants, stage: result.verifiedStage, first: result.firstUnmet };
}
/** Initial issue is a restricted command. No request-supplied actor, grant, stage or rule catalog. */
export async function issueAssessment(
  write: Writer,
  a: Reviewer,
  t: Change,
  p: AssessmentInput,
  send: (status: string) => void,
) {
  let valid = false;
  try {
    valid = validIssue(t, p);
  } catch {
    valid = false;
  }
  if (!valid) {
    send('invalid');
    return;
  }
  if (
    !authorizedChange(a, t.customerId) ||
    !a.history ||
    !validId(a.principal) ||
    !Number.isSafeInteger(a.expires) ||
    a.expires <= Date.now()
  ) {
    send('unavailable');
    return;
  }
  const bindings = Object.fromEntries(a.grants.map((g) => [g.requirementCode, [g.id, g.version]]));
  const auth = [
    a.workspace,
    t.customerId,
    a.actor,
    a.principal,
    a.access,
    p.scopeId,
    p.rubricId,
    p.track,
    JSON.stringify(bindings),
  ];
  const digest = createHash('sha256')
    .update(
      JSON.stringify(
        encodeRecord({
          version: 1,
          action: 'issueAssessment',
          workspaceId: a.workspace,
          actorId: a.actor,
          customerId: t.customerId,
          targetId: t.targetId,
          p,
        }),
      ),
    )
    .digest('hex');
  const limits = reviewDeadlines(Date.now(), a.expires, a.grants);
  if (!limits) {
    send('unavailable');
    return;
  }
  const deadline = limits.attempt;
  const args = [...auth, t.key, t.targetId, digest, new Date(deadline)];
  let status: string;
  try {
    status = await write(
      async (client) => {
        const lock = await client.query(
          'SELECT customer_data.lock_issue($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) AS state',
          args,
        );
        if (lock.rows[0].state === 'replayed') return 'replayed';
        const decision = await prepareIssue(client, a, t, p);
        await client.query(
          'SELECT customer_data.issue_assessment($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)',
          [...args, JSON.stringify(p), JSON.stringify(decision), new Date(limits.dispatch)],
        );
        return 'created';
      },
      () => requireValid(Date.now() < deadline),
    );
  } catch (error) {
    const code = (error as { code?: string }).code;
    status =
      code === 'P1001'
        ? 'unavailable'
        : code === 'P1002'
          ? 'key_reuse'
          : code === 'P1003'
            ? 'stale'
            : 'unknown';
  }
  let sent = false;
  try {
    await write(async (client) => {
      const result = await client.query(
        'SELECT customer_data.reviewer_live($1,$2,$3,$4,$5,$6,$7,$8,$9) AS live',
        auth,
      );
      sent = true;
      send(result.rows[0].live === true && Date.now() < deadline ? status : 'unavailable');
    });
  } catch (e) {
    if (sent) throw e;
    send('unavailable');
  }
}

type FrozenFinding = Omit<Gap, 'reason'> & {
  result: string;
  obstacle: string | null;
  citations: (Citation & { relation: string; disposition: string })[];
  components: (Component & { until: string | null })[];
};
type Snapshot = {
  scopeId: string;
  revision: string;
  scopeRevisionId: string;
  stage: number | null;
  first: string | null;
  target: number | null;
  track: Track;
  decision: string;
  reviewer: string;
  periodFrom: string;
  periodTo: string;
  catalog: unknown;
  rubricId: string;
  members: (Member & { operatorId: string; teamRevisionId: string; workloadRevisionId: string })[];
  portfolio: boolean;
  scopeLive: boolean;
  linked: boolean;
  current: boolean;
  findings: FrozenFinding[];
  dimensions: { dimension: string; basis: string; score: number | null; live: boolean }[];
};
function projectSnapshot(s: Snapshot, target: string, historical: boolean) {
  requireValid(catalogMatches(s.catalog) && s.dimensions.length === 7);
  const periods = new Map<string, string>();
  const exemptions = new Map();
  const proofs: Component[] = [];
  const stale = new Set<string>();
  for (const f of s.findings) {
    if (!s.scopeLive || f.obstacle) {
      stale.add(f.code);
      continue;
    }
    if (f.result === 'inapplicable' && f.code === 'S2.evals')
      for (const m of s.members)
        exemptions.set(`${m.team}:${m.workload}`, {
          reviewerId: s.reviewer,
          reviewedAt: new Date(s.decision).toISOString(),
          reason: 'Reviewed non-model workload',
          authorized: true,
        });
    if (f.result !== 'passed') continue;
    for (const part of f.components) {
      proofs.push({ ...part, code: f.code });
      if (part.until) periods.set(part.instance, new Date(part.until).toISOString());
    }
  }
  const basis = evaluateJourney({
    assessment: target,
    track: s.track,
    target: s.target ?? 1,
    members: s.members,
    portfolio: s.portfolio,
    proofs,
    exemptions,
    windows: Array.from(periods, ([from, to]) => ({ from, to })),
    link: s.linked
      ? {
          track: 'engineering',
          stage: 5,
          current: true,
          sameRubric: true,
          periodMatches: true,
          authorized: true,
          usedPath: true,
          pairs: s.members,
          ancestry: ['linked'],
        }
      : null,
  });
  const missing = historical
    ? s.findings.filter((f) => !['passed', 'inapplicable'].includes(f.result)).map((f) => f.code)
    : basis.gaps;
  if (historical && s.first === 'S5.loop' && !missing.includes('S5.loop')) missing.push('S5.loop');
  const gaps = missing.map((code) => {
    const f =
      s.findings.find((row) => row.code === code) ??
      s.findings.find((row) => row.code === 'S6.improvement');
    requireValid(f);
    const invalid = !historical && (stale.has(code) || code !== f.code);
    const reason = invalid
      ? (f.obstacle ?? 'unknown')
      : f.result === 'passed'
        ? 'unknown'
        : f.result;
    return {
      code,
      reason,
      ownerId: f.ownerId,
      risk: f.risk,
      action: code === f.code ? f.action : 'Verify the linked engineering creation path',
      acceptanceTest:
        code === f.code
          ? f.acceptanceTest
          : 'Demonstrate two complete creation and feedback cycles',
      reviewTrigger: f.reviewTrigger,
      baseline: invalid ? null : f.baseline,
      target: invalid ? null : f.target,
      measurementGap: invalid ? 'Fresh proof required' : f.measurementGap,
    };
  });
  const projection = projectAssessment({
    scopeRevisionId: s.scopeRevisionId,
    track: s.track,
    coverage: 'complete',
    verifiedStage: historical ? s.stage : basis.verifiedStage,
    proposedTarget: s.target,
    gaps,
  });
  requireValid(projection);
  const needsReview =
    !s.current || (s.track === 'business' && !s.linked && s.stage !== null && s.stage >= 6);
  return {
    ...projection,
    historical,
    scopeId: s.scopeId,
    approvedRevision: s.revision,
    members: s.members,
    firstUnmet: historical ? s.first : projection.firstUnmet,
    period: { from: s.periodFrom, to: s.periodTo },
    rubric: { id: s.rubricId, version: 1, digest: ruleDigest },
    decidedAt: s.decision,
    checkedAt: new Date().toISOString(),
    needsReview,
    dimensions: Object.fromEntries(
      s.dimensions.map((d) => [
        d.dimension,
        historical || (d.live && s.scopeLive && !(needsReview && ['C', 'B'].includes(d.dimension)))
          ? { score: d.score, basis: d.basis }
          : { score: 0, basis: 'unknown' },
      ]),
    ),
    findings: s.findings.map((f) => ({
      code: f.code,
      result: historical ? f.result : stale.has(f.code) ? (f.obstacle ?? 'unknown') : f.result,
      citations: f.citations,
    })),
  };
}
export type Posture = ReturnType<typeof projectSnapshot>;

/** Compare an unsubmitted working draft with the first authorized read, never with a cached posture. */
export function draftStatus(
  draft: { assessmentRevision: string; scopeRevision: string; code: string; proof: Citation },
  live: Posture | null,
) {
  if (
    !live ||
    live.historical ||
    live.needsReview ||
    live.approvedRevision !== draft.assessmentRevision ||
    live.scopeRevisionId !== draft.scopeRevision
  )
    return 'needs-review';
  const finding = live.findings.find((f) => f.code === draft.code);
  return finding?.citations.some(
    (c) =>
      c.revisionId === draft.proof.revisionId &&
      c.generation === draft.proof.generation &&
      c.locator === draft.proof.locator,
  )
    ? 'pending'
    : 'needs-review';
}
/** The service adapter establishes transaction-local identity. Release only under the same account locks. */
export async function readAssessment(
  read: Writer,
  identity: Identity,
  customerId: string,
  target: string,
  asOf: string | null,
  send: (value: Posture | null) => void,
) {
  if (
    !validId(customerId) ||
    identity?.allowedAudience !== 'internal' ||
    !Array.isArray(identity?.customers) ||
    !identity.customers.some((customer) => customer.toLowerCase() === customerId.toLowerCase()) ||
    !validId(target) ||
    (asOf !== null && !instant(asOf))
  ) {
    send(null);
    return;
  }
  let sent = false;
  try {
    await read(async (client) => {
      const expiry = async () =>
        (await client.query('SELECT customer_data.record_expiry($1) AS until', [customerId]))
          .rows[0].until as number | null;
      const until = await expiry();
      const data = (
        await client.query('SELECT customer_data.assessment_snapshot($1,$2,$3) AS snapshot', [
          customerId,
          target,
          asOf,
        ])
      ).rows[0].snapshot as Snapshot | null;
      const result = data && projectSnapshot(data, target, asOf !== null);
      const live = result && until === (await expiry()) && (until === null || Date.now() < until);
      sent = true;
      send(live ? result : null);
    });
  } catch (e) {
    if (sent) throw e;
    send(null);
  }
}

export type CustomerRequest = { version: number; action: string; [key: string]: unknown };
export type CustomerResult = { status: string; [key: string]: unknown };
type Ref = { id: string; revisionId: string };
type Subject = { customerId: string; scope: Ref; track: Track };
type SourcePassage = { evidence: Ref; generation: number; locator: string };
function reference(v: unknown): v is Ref {
  return shape(v, ['id', 'revisionId']) && validId(v.id) && validId(v.revisionId);
}
function subject(v: unknown): v is Subject {
  return (
    shape(v, ['customerId', 'scope', 'track']) &&
    validId(v.customerId) &&
    reference(v.scope) &&
    (v.track === 'engineering' || v.track === 'business')
  );
}
function passages(
  list: unknown,
  relation?: 'supports' | 'contradicts',
  acceptance = false,
): list is SourcePassage[] {
  const keys = ['evidence', 'generation', 'locator'];
  if (relation) keys.push('disposition', 'explanation');
  return (
    Array.isArray(list) &&
    list.every(
      (v) =>
        shape(v, keys) &&
        reference(v.evidence) &&
        typeof v.generation === 'number' &&
        positive(v.generation) &&
        text(v.locator) &&
        (!relation ||
          (text(v.explanation) &&
            (v.disposition === (relation === 'supports' ? 'affirmed' : 'resolved') ||
              (!acceptance && v.disposition === 'unresolved')))),
    ) &&
    unique(list.map((v) => JSON.stringify([v.evidence.revisionId.toLowerCase(), v.locator])))
  );
}
const mutations = ['proposeEvidence', 'editProposal', 'reproposeEvidence', 'reviewRequirement'];
/** Closed v1 boundary. Validate the complete request before resolving an opaque handle. */
export function validateCustomerRequest(raw: unknown): raw is CustomerRequest {
  if (!validateEnvelope(raw) || !raw || typeof raw !== 'object') return false;
  const q = raw as CustomerRequest;
  if (q.version !== 1) return false;
  const exact = (...keys: string[]) => shape(q, ['version', 'action', ...keys]);
  if (q.action === 'readPosture') return validateRequest(q);
  if (q.action === 'readReceipt')
    return (
      exact('key', 'customerId', 'targetId', 'operation') &&
      [q.key, q.customerId, q.targetId].every(validId) &&
      typeof q.operation === 'string' &&
      mutations.includes(q.operation)
    );
  const target = q.subject;
  if (!subject(target)) return false;
  const code = requirements.some(
    (r) => r.code === q.requirementCode && (r.track === 'either' || r.track === target.track),
  );
  if (q.action === 'readReviewBasis')
    return exact('subject', 'proposal', 'requirementCode') && reference(q.proposal) && code;
  const change = ['key', 'expectedHead', 'subject'];
  if (!validId(q.key) || !(q.expectedHead === null || validId(q.expectedHead))) return false;
  if (q.action === 'reviewRequirement')
    return (
      exact(
        ...change,
        'proposal',
        'rubricId',
        'requirementCode',
        'intakeStateId',
        'verdict',
        'rationale',
        'supports',
        'contradicts',
      ) &&
      code &&
      reference(q.proposal) &&
      validId(q.expectedHead) &&
      validId(q.rubricId) &&
      validId(q.intakeStateId) &&
      text(q.rationale) &&
      (q.verdict === 'accept' || q.verdict === 'dispute') &&
      passages(q.supports, 'supports', q.verdict === 'accept') &&
      q.supports.length > 0 &&
      passages(q.contradicts, 'contradicts', q.verdict === 'accept')
    );
  if (q.audience !== 'delivery' && q.audience !== 'internal') return false;
  if (q.action === 'reproposeEvidence')
    return (
      exact(...change, 'priorProposal', 'evidence', 'rubricId', 'requirementCode', 'audience') &&
      code &&
      validId(q.rubricId) &&
      validId(q.expectedHead) &&
      reference(q.evidence) &&
      reference(q.priorProposal)
    );
  const fields = [...change, 'assessmentRevisionId', 'source', 'observation', 'audience'];
  if (q.action === 'proposeEvidence') {
    if (!exact(...fields, 'rubricId', 'requirementCode') || !code || !validId(q.rubricId))
      return false;
  } else if (
    q.action !== 'editProposal' ||
    !exact(...fields, 'proposal', 'evidence') ||
    !reference(q.proposal) ||
    !reference(q.evidence)
  )
    return false;
  if (
    !validId(q.assessmentRevisionId) ||
    !shape(q.source, ['origin', 'recordType', 'externalKey', 'externalRevision']) ||
    !q.observation ||
    typeof q.observation !== 'object'
  )
    return false;
  const { additionalLocators, opposition, ...record } = q.observation as Record<string, unknown>;
  return (
    !Object.keys(q.source).some((k) => Object.hasOwn(record, k)) &&
    record.type === 'evidence' &&
    validateRecord({ ...record, ...q.source }) &&
    record.scopeId === target.scope.id &&
    record.scopeRevisionId === target.scope.revisionId &&
    record.audience === q.audience &&
    typeof record.locator === 'string' &&
    text(record.locator) &&
    Array.isArray(additionalLocators) &&
    additionalLocators.every(text) &&
    unique([record.locator, ...additionalLocators]) &&
    passages(opposition)
  );
}

type ReleaseBinding = {
  workspace: string;
  principal: string;
  actor: string;
  access: number;
  policy: number;
  expires: number;
  destination: string;
  dependency: string;
};
export type CustomerStore = {
  locked<T>(
    session: object,
    q: CustomerRequest,
    work: (
      frame: null | {
        binding: ReleaseBinding;
        execute(): Promise<{ result: CustomerResult; dependency: string }>;
      },
    ) => Promise<T>,
  ): Promise<T>;
};
function liveBinding(b: ReleaseBinding) {
  return (
    [b.workspace, b.principal, b.actor].every(validId) &&
    positive(b.access) &&
    b.policy === 1 &&
    ['profile', 'conversation'].includes(b.destination) &&
    Number.isSafeInteger(b.expires) &&
    Date.now() < b.expires &&
    /^[a-f0-9]{64}$/.test(b.dependency)
  );
}
function filtered(value: unknown, brief: boolean): unknown {
  if (Array.isArray(value)) return value.map((item) => filtered(item, brief));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(
        ([k]) =>
          !['protectedRef', 'protected_ref', 'protectedDigest', 'protected_digest'].includes(k) &&
          !(
            brief &&
            ['originalAnswer', 'rawAnswer', 'original_answer', 'raw_answer', 'excerpt'].includes(k)
          ),
      )
      .map(([k, v]) => [k, filtered(v, brief)]),
  );
}
/** Authority and content can both change between commit and handoff. Never rerun a write to release it. */
export function customerService(store: CustomerStore) {
  const method =
    (action: string) =>
    async (session: object, raw: unknown, send: (result: CustomerResult) => void) => {
      if (!validateCustomerRequest(raw) || raw.action !== action) {
        send({ status: 'invalid' });
        return;
      }
      const q = structuredClone(raw);
      let sent = false;
      try {
        const held = await store.locked(session, q, async (frame) => {
          if (!frame || !liveBinding(frame.binding)) return null;
          const binding = { ...frame.binding };
          const { result, dependency } = await frame.execute();
          if (action.startsWith('read') && binding.dependency !== dependency) return null;
          if (action === 'readReceipt' && result.status === 'committed')
            return {
              binding,
              result: committed(
                result.receipt as Omit<Receipt, 'resultKind'> & { resultKind: string },
              ),
            };
          return {
            binding: { ...binding, dependency },
            result: filtered(result, q.projection === 'brief') as CustomerResult,
          };
        });
        if (held)
          await store.locked(session, q, async (frame) => {
            if (
              !frame ||
              !isDeepStrictEqual(frame.binding, held.binding) ||
              !liveBinding(frame.binding)
            )
              return;
            sent = true;
            send(held.result);
          });
      } catch (error) {
        if (sent) throw error;
      }
      if (!sent) send({ status: 'unavailable' });
    };
  return {
    readPosture: method('readPosture'),
    readReceipt: method('readReceipt'),
    readReviewBasis: method('readReviewBasis'),
    proposeEvidence: method('proposeEvidence'),
    editProposal: method('editProposal'),
    reproposeEvidence: method('reproposeEvidence'),
    reviewRequirement: method('reviewRequirement'),
  };
}

const bytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
function ordered(list: SourcePassage[]) {
  return list.toSorted(
    (a, b) =>
      bytes(a.evidence.revisionId.toLowerCase(), b.evidence.revisionId.toLowerCase()) ||
      bytes(a.locator, b.locator),
  );
}
/** Operation keys select claims and are not part of the business digest. */
export function customerDigest(workspace: string, actor: string, raw: unknown) {
  if (
    !validId(workspace) ||
    !validId(actor) ||
    !validateCustomerRequest(raw) ||
    !mutations.includes(raw.action)
  )
    throw new TypeError('invalid command');
  const { key, expectedHead, ...body } = structuredClone(raw);
  if (body.action === 'reviewRequirement') {
    for (const field of ['supports', 'contradicts'])
      body[field] = ordered(body[field] as SourcePassage[]);
  }
  if (body.observation) {
    const o = body.observation as { additionalLocators: string[]; opposition: SourcePassage[] };
    o.additionalLocators.sort(bytes);
    o.opposition = ordered(o.opposition);
  }
  return createHash('sha256')
    .update(
      JSON.stringify([
        1,
        workspace.toLowerCase(),
        actor.toLowerCase(),
        validId(expectedHead) ? expectedHead.toLowerCase() : null,
        encodeRecord(body),
      ]),
    )
    .digest('hex');
}
export type ReviewBasis = {
  subject: unknown;
  proposal: Ref;
  assessmentRevisionId: string;
  rubricId: string;
  requirementCode: string;
  intakeStateId: string | null;
  reviewerId: string;
  submitterId: string;
  qualified: boolean;
  current: boolean;
  verified: boolean;
  supports: SourcePassage[];
  contradicts: SourcePassage[];
};
/** Compare against reloaded authority and proof, never client assertions of eligibility. */
export function reviewOutcome(raw: unknown, b: ReviewBasis) {
  if (
    !b.qualified ||
    !validId(b.reviewerId) ||
    !validId(b.submitterId) ||
    b.reviewerId.toLowerCase() === b.submitterId.toLowerCase()
  )
    return 'unavailable';
  if (
    !b.current ||
    !validateCustomerRequest(raw) ||
    raw.action !== 'reviewRequirement' ||
    (raw.verdict === 'accept' && b.verified !== true)
  )
    return 'review_required';
  const basis = (q: Record<string, unknown>) =>
    encodeRecord([
      q.subject,
      q.proposal,
      {
        assessmentRevisionId: q.assessmentRevisionId,
        rubricId: q.rubricId,
        intakeStateId: q.intakeStateId,
      },
      q.requirementCode,
      ...['supports', 'contradicts'].map((k) =>
        ordered(q[k] as SourcePassage[]).map(({ evidence, generation, locator }) => [
          evidence,
          generation,
          locator,
        ]),
      ),
    ]);
  if (!isDeepStrictEqual(basis({ ...raw, assessmentRevisionId: raw.expectedHead }), basis(b)))
    return 'review_required';
  return raw.verdict === 'accept' ? 'accepted' : 'disputed';
}

/** Resolve every scope from the preauthorized set. A missing page cannot support a finding. */
export async function readPosture(
  raw: unknown,
  identity: Identity,
  records: RecordStore,
  reader: Writer,
  targets: readonly string[],
): Promise<CustomerResult> {
  if (!validateRequest(raw)) return { status: 'invalid' };
  const { subjects, audience, mode, period, projection } = structuredClone(raw) as {
    subjects: Subject[];
    audience: 'internal' | 'delivery';
    mode: 'current' | { asOf: string };
    period: { from: string; to: string };
    projection: string;
  };
  const denied = { status: 'unavailable' };
  if (
    subjects.length !== targets.length ||
    !targets.every(validId) ||
    !subjects.every((s) =>
      identity.customers.some((customer) => customer.toLowerCase() === s.customerId.toLowerCase()),
    )
  )
    return denied;
  const asOf = mode === 'current' ? null : mode.asOf;
  const cutoff = asOf ? Date.parse(asOf) : Date.now();
  const from = Date.parse(period.from),
    to = Date.parse(period.to);
  const inPeriod = (date: unknown) =>
    typeof date === 'string' && Date.parse(date) >= from && Date.parse(date) < to;
  // A delivery request never reads an internal assessment, even for an Admin.
  // Only the server-resolved scope revisions can provide operational proof.
  if (audience === 'delivery') {
    if (subjects.some((s, i) => targets[i] !== s.scope.id)) return denied;
    const items = [];
    let covered = 0;
    for (const s of subjects) {
      const delivery: { status: string; observedAt: string; proofNeeded: string }[] = [];
      let authorized = false;
      await reconstruct(records, identity, s.customerId, audience, (result) => {
        if (result.status === 'unavailable') return;
        authorized = true;
        if (result.status !== 'complete') return;
        for (const { kind, data: d, stamp } of result.items) {
          if (
            Date.parse(stamp) > cutoff ||
            d.scope_id !== s.scope.id ||
            d.scope_revision_id !== s.scope.revisionId ||
            d.track !== s.track
          )
            continue;
          const closed =
            kind === 'handoff' &&
            d.exercise_kind === 'recovery' &&
            d.result === 'passed' &&
            d.fde_intervention === false;
          if (!closed && !(kind === 'customer_observation' && d.status === 'recovery-open'))
            continue;
          const observedAt = closed ? d.exercised_at : d.observed_at;
          const proofNeeded = closed ? d.acceptance_test : d.proof_needed;
          if (
            typeof observedAt === 'string' &&
            inPeriod(observedAt) &&
            typeof proofNeeded === 'string'
          )
            delivery.push({
              status: closed ? 'recovery-closed' : 'recovery-open',
              observedAt,
              proofNeeded,
            });
        }
      });
      if (!authorized) return denied;
      if (delivery.length) covered++;
      items.push({ subject: s, delivery });
    }
    return {
      status: covered === subjects.length ? 'complete' : 'partial',
      items,
      coverage: { total: subjects.length, complete: covered },
    };
  }
  const items = [];
  let partial = false;
  for (const [index, s] of subjects.entries()) {
    const pages: DatedRecord[] = [];
    let authorized = false,
      complete = false;
    await reconstruct(records, identity, s.customerId, audience, (result) => {
      if (result.status === 'unavailable') return;
      authorized = true;
      complete = result.status === 'complete';
      pages.push(...result.items.filter((row) => Date.parse(row.stamp) <= cutoff));
    });
    if (!authorized) return denied;
    const snapshots: (Posture | null)[] = [];
    if (complete)
      await readAssessment(reader, identity, s.customerId, targets[index], asOf, (value) => {
        snapshots.push(value);
      });
    const snapshot = snapshots[0];
    if (
      complete &&
      (!snapshot ||
        snapshot.scopeId !== s.scope.id ||
        snapshot.scopeRevisionId !== s.scope.revisionId ||
        snapshot.track !== s.track)
    )
      return denied;
    const assessment =
      snapshot && Date.parse(snapshot.period.from) < to && Date.parse(snapshot.period.to) > from
        ? snapshot
        : null;
    partial ||= !assessment;
    const scoped = pages.filter(({ data }) => data.scope_revision_id === s.scope.revisionId);
    const select = (kind: string) => scoped.filter((row) => row.kind === kind);
    const observations = select('customer_observation').filter((r) => inPeriod(r.data.observed_at));
    const handoffs = select('handoff').filter(
      (r) => !r.data.accepted_at || Date.parse(String(r.data.accepted_at)) < to,
    );
    const owners = new Set([
      ...(assessment?.members.map((m) => m.operatorId) ?? []),
      ...handoffs.map((h) => h.data.operator_id),
      ...observations.map((o) => o.data.owner_id),
    ]);
    const evidence = select('evidence').filter((r) => inPeriod(r.data.observed_at));
    const citations =
      assessment?.findings.flatMap((f) => f.citations.map((c) => ({ ...c, status: 'admitted' }))) ??
      [];
    items.push({
      subject: s,
      assessment,
      profile:
        pages
          .filter(
            (r) => r.kind === 'customer_profile' && Date.parse(String(r.data.effective_from)) < to,
          )
          .at(-1) ?? null,
      operators: pages.filter((r) => r.kind === 'relationship' && owners.has(r.id)),
      handoffs,
      observations,
      products: pages.filter(
        (r) =>
          r.kind === 'workload_product' &&
          assessment?.members.some((m) => m.workloadRevisionId === r.data.workload_revision_id) &&
          Date.parse(String(r.data.observed_from)) < to &&
          (!r.data.observed_to || Date.parse(String(r.data.observed_to)) > from),
      ),
      measures: select('measure').map(({ id, data }) => ({
        id,
        ...postureMeasure(data, period),
      })),
      readiness: select('readiness_answer').filter(
        (r) => !r.data.answered_at || inPeriod(r.data.answered_at),
      ),
      evidence,
      citations,
      conflicts: citations.filter((c) => c.relation === 'contradicts'),
      uncertainty: assessment
        ? assessment.findings
            .filter((f) => f.result === 'unknown' || f.result === 'disputed')
            .map((f) => f.code)
        : null,
    });
  }
  return {
    status: partial ? 'partial' : 'complete',
    items: filtered(items, projection === 'brief'),
    coverage: { total: subjects.length, complete: items.filter((i) => i.assessment).length },
  };
}

/** Results stay buffered until customerService reacquires the original release authority. */
export async function submitProposal(
  write: Writer,
  a: Issuer,
  raw: unknown,
): Promise<CustomerResult> {
  if (
    !validateCustomerRequest(raw) ||
    !['proposeEvidence', 'editProposal', 'reproposeEvidence'].includes(raw.action) ||
    !subject(raw.subject)
  )
    return { status: 'invalid' };
  if (
    !authorizedChange(a, raw.subject.customerId) ||
    !a.history ||
    !validId(a.principal) ||
    !Number.isSafeInteger(a.expires) ||
    a.expires <= Date.now()
  )
    return { status: 'unavailable' };
  const deadline = Math.min(a.expires, Date.now() + 30_000);
  let content: string | null = null;
  if (raw.action !== 'reproposeEvidence') {
    const { additionalLocators, opposition, ...record } = raw.observation as {
      additionalLocators: string[];
      opposition: SourcePassage[];
    };
    const links =
      additionalLocators.length || opposition.length
        ? encodeRecord([additionalLocators.toSorted(bytes), ordered(opposition)])
        : undefined;
    content = evidenceDigest({ ...record, ...(raw.source as object) }, links);
  }
  const args = [
    a.workspace,
    a.actor,
    a.principal,
    a.access,
    JSON.stringify(raw),
    customerDigest(a.workspace, a.actor, raw),
    new Date(deadline),
    content,
  ];
  try {
    return await write(
      async (client) => {
        const { rows } = await client.query(
          'SELECT customer_data.submit_proposal($1,$2,$3,$4,$5,$6,$7,$8) AS result',
          args,
        );
        requireValid(rows.length === 1 && rows[0].result && Date.now() < deadline);
        return rows[0].result as CustomerResult;
      },
      () => requireValid(Date.now() < deadline),
    );
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === 'P1001') return { status: 'unavailable' };
    if (code === 'P1002' || code === 'P1003')
      return { status: 'conflict', reason: code === 'P1002' ? 'key_reuse' : 'stale' };
    return { status: 'incomplete' };
  }
}

function grantFor(a: Reviewer, q: CustomerRequest) {
  const s = q.subject;
  if (
    !subject(s) ||
    typeof q.requirementCode !== 'string' ||
    !Number.isSafeInteger(a.expires) ||
    a.expires <= Date.now()
  )
    return null;
  const code = q.requirementCode;
  const matching = a.grants.filter((g) =>
    qualified(
      g,
      {
        workspace: a.workspace,
        customer: s.customerId,
        membershipId: a.actor,
        scopeId: s.scope.id,
        rubricId: validId(q.rubricId) ? q.rubricId : g.rubricId,
        authorized: authorizedChange(a, s.customerId),
        access: a.access,
        expectedAccess: a.access,
        now: Date.now(),
        submitters: [],
      },
      code,
    ),
  );
  return matching.length === 1 ? matching[0] : null;
}
// A saved runtime approval is specific to the exact command and qualification.
// Reuse the service's canonical digest and fresh grant selection on recovery.
export function reviewIntent(actor: Reviewer, command: unknown, target: string) {
  if (
    !validId(target) ||
    !validateCustomerRequest(command) ||
    command.action !== 'reviewRequirement'
  )
    return null;
  const grant = grantFor(actor, command);
  if (!grant) return null;
  return JSON.stringify([
    1,
    command.key,
    target,
    actor.principal,
    actor.access,
    grant.id,
    grant.version,
    customerDigest(actor.workspace, actor.actor, command),
  ]);
}

/** The identity adapter selects intake or review. A missing qualification never falls back to intake. */
export async function readReviewBasis(
  read: Writer,
  a: Issuer | Reviewer,
  raw: unknown,
): Promise<CustomerResult> {
  if (!validateCustomerRequest(raw) || raw.action !== 'readReviewBasis' || !subject(raw.subject))
    return { status: 'invalid' };
  const denied = { status: 'unavailable' };
  if (
    !authorizedChange(a, raw.subject.customerId) ||
    !Number.isSafeInteger(a.expires) ||
    Date.now() >= a.expires
  )
    return denied;
  const g = 'grants' in a ? grantFor(a, raw) : null;
  if ('grants' in a && !g) return denied;
  const args = [
    a.workspace,
    a.actor,
    a.principal,
    a.access,
    JSON.stringify(raw),
    g?.id ?? null,
    g?.version ?? null,
  ];
  try {
    return await read(async (client) => {
      const basis = (
        await client.query('SELECT customer_data.review_basis($1,$2,$3,$4,$5,$6,$7) AS basis', args)
      ).rows[0]?.basis;
      if (!basis || Date.now() >= a.expires) return denied;
      if (!g)
        return { status: 'complete', proposal: raw.proposal, subject: raw.subject, intake: basis };
      if (
        basis.rubricId !== g.rubricId ||
        !passages(basis.supports) ||
        !basis.supports.length ||
        !passages(basis.contradicts) ||
        Date.now() >= Math.min(g.validTo, g.revokedAt ?? Infinity)
      )
        return denied;
      const {
        proposal,
        subject,
        assessmentRevisionId,
        rubricId,
        requirementCode,
        intakeStateId,
        supports,
        contradicts,
      } = basis;
      return {
        status: 'complete',
        proposal,
        subject,
        assessmentRevisionId,
        rubricId,
        requirementCode,
        intakeStateId,
        supports,
        contradicts,
      };
    });
  } catch {
    return denied;
  }
}
/** Restricted synthetic Admin command; admission never changes assessment eligibility itself. */
export async function admitProposal(
  write: Writer,
  admin: Issuer,
  t: Change,
  proposal: Ref,
  intake: unknown,
  reason: string,
  send: (status: string) => void,
) {
  if (
    !reference(proposal) ||
    !shape(intake, [
      'submitterId',
      'assessmentRevisionId',
      'scopeRevisionId',
      'revisionId',
      'contentDigest',
      'audience',
      'generation',
      'locator',
      'excerpt',
    ])
  ) {
    send('invalid');
    return;
  }
  const { locator, excerpt, ...binding } = intake;
  return decideEvidence(
    write,
    admin,
    t,
    {
      ...binding,
      proposal,
      action: 'admit',
      basis: 'reviewed',
      reason,
      contradicts: null,
      conflictId: null,
      replacementRevisionId: null,
    },
    send,
  );
}

/** Claim before head checks, then derive eligibility from the locked snapshot, not the proposed verdict. */
export async function reviewRequirement(
  write: Writer,
  a: Reviewer,
  raw: unknown,
): Promise<CustomerResult> {
  if (!validateCustomerRequest(raw) || raw.action !== 'reviewRequirement')
    return { status: 'invalid' };
  const q = structuredClone(raw);
  const grant = grantFor(a, q);
  const limits = grant && reviewDeadlines(Date.now(), a.expires, [grant]);
  if (!a.history || !grant || !limits) return { status: 'unavailable' };
  const args = [
    a.workspace,
    a.actor,
    a.principal,
    a.access,
    JSON.stringify(q),
    customerDigest(a.workspace, a.actor, q),
    new Date(limits.attempt),
    grant.id,
    grant.version,
  ];
  const check = () => requireValid(Date.now() < limits.attempt);
  try {
    return await write(async (client) => {
      const locked = (
        await client.query(
          'SELECT customer_data.lock_review($1,$2,$3,$4,$5,$6,$7,$8,$9) AS locked',
          args,
        )
      ).rows[0].locked as
        | { replay: CustomerResult }
        | { basis: ReviewBasis; snapshot: Snapshot; target: string };
      check();
      if ('replay' in locked) return locked.replay;
      const { basis, snapshot, target } = locked;
      const outcome = reviewOutcome(q, basis);
      requireValid(
        outcome !== 'unavailable' &&
          snapshot.scopeLive &&
          snapshot.revision === basis.assessmentRevisionId &&
          snapshot.rubricId === basis.rubricId,
      );
      if (outcome === 'review_required')
        throw Object.assign(Error('review required'), { code: 'P1004' });
      const rule = requirements.find((r) => r.code === basis.requirementCode);
      const finding = snapshot.findings.find((f) => f.code === basis.requirementCode);
      requireValid(rule && finding);
      finding.obstacle = null;
      finding.result = outcome === 'accepted' ? 'passed' : 'disputed';
      finding.components = [];
      if (outcome === 'accepted') {
        // A single exercise attests one specific receiving pair, never every team in a portfolio.
        requireValid(snapshot.members.length === 1 && rule.code === 'S2.recovery');
        const { team, workload } = snapshot.members[0];
        const source = basis.supports[0].evidence;
        finding.components = rule.components.map((component) => ({
          team,
          workload,
          component,
          code: rule.code,
          instance: source.revisionId,
          source: source.id,
          until: null,
        }));
      }
      const projected = projectSnapshot(snapshot, target, false);
      requireValid(outcome !== 'accepted' || !projected.gaps.some((g) => g.code === rule.code));
      const decision = { stage: projected.verifiedStage, first: projected.firstUnmet };
      check();
      const result = (
        await client.query(
          'SELECT customer_data.commit_review($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
          [...args, decision, new Date(limits.dispatch)],
        )
      ).rows[0]?.result;
      requireValid(result?.status === outcome);
      check();
      return result as CustomerResult;
    }, check);
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === 'P1001') return { status: 'unavailable' };
    if (code === 'P1002' || code === 'P1003' || code === 'P1004')
      return {
        status: 'conflict',
        reason: code === 'P1002' ? 'key_reuse' : code === 'P1003' ? 'stale' : 'review_required',
      };
    return { status: 'incomplete' };
  }
}
