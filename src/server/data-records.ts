import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Issuer, Writer } from './data-command.ts';
import { canonicalDecimal } from './data-command.ts';
import {
  type AccountAccess,
  type AccountRequest,
  authorizedChange,
  type Identity,
  instant,
  permitted,
  shape,
  validateEnvelope,
  validId,
} from './data-policy.ts';

type Guard<T> = (v: unknown) => v is T;
export function fields<S extends Record<string, Guard<unknown>>>(schema: S) {
  const keys = Object.keys(schema);
  return (v: unknown): v is { [K in keyof S]: S[K] extends Guard<infer T> ? T : never } =>
    shape(v, keys) && keys.every((k) => schema[k](v[k]));
}
export function optional<T>(check: Guard<T>) {
  return (v: unknown): v is T | null => v === null || check(v);
}
export function one<const T extends string>(...options: T[]) {
  return (v: unknown): v is T => options.some((k) => k === v);
}
const text = (v: unknown): v is string =>
  typeof v === 'string' && /\S/u.test(v) && !v.includes('\0');
const ref = (v: unknown): v is string => text(v) && /^[A-Za-z0-9_.-]+$/.test(v);
const digest = (v: unknown): v is string => text(v) && /^[0-9a-f]{64}$/.test(v);
const flag = (v: unknown): v is boolean => typeof v === 'boolean';
const maybeId = optional(validId),
  maybeText = optional(text),
  maybeTime = optional(instant);
const risk = one('low', 'medium', 'high', 'unknown');
const passage = { evidenceRevisionId: validId, locator: text };
const profile = fields({
  type: one('profile'),
  displayName: text,
  lifecycle: one('prospect', 'active', 'inactive'),
  effectiveFrom: instant,
  footprint: one('greenfield', 'web', 'agent-gateway', 'mixed'),
  entryMotion: one('agent-first', 'citizen-first', 'gateway-first', 'web-first', 'ADLC-first'),
  existingCapabilities: text,
  businessSponsorId: maybeId,
  technicalOwnerId: maybeId,
  strategicOwnerId: maybeId,
});
const relationship = fields({
  type: one('relationship'),
  id: validId,
  revisionId: validId,
  partyRef: ref,
  role: one(
    'sponsor',
    'technical-owner',
    'strategic-owner',
    'TAM',
    'partner',
    'delivery-lead',
    'operator',
    'support',
    'approver',
  ),
  teamId: maybeId,
  responsibility: text,
  validFrom: instant,
  validTo: maybeTime,
  designationEvidenceId: maybeId,
});
const member = fields({
  teamId: validId,
  teamRevisionId: validId,
  workloadId: validId,
  workloadRevisionId: validId,
});
const scope = fields({
  type: one('scope'),
  kind: one('pair', 'group', 'portfolio'),
  risk,
  effectiveFrom: instant,
  members: (v: unknown): v is unknown[] => Array.isArray(v) && v.length > 0 && v.every(member),
});
const team = fields({
  type: one('team'),
  name: text,
  functionId: validId,
  functionName: text,
  unitId: validId,
  unitName: text,
  accountableOwnerId: validId,
});
const workload = fields({
  type: one('workload'),
  name: text,
  purpose: text,
  environment: text,
  operatingOwnerId: validId,
  architectureRevision: validId,
  risk,
  usesModel: flag,
});
const product = fields({
  type: one('product'),
  workloadRevisionId: validId,
  reportedName: text,
  vendor: maybeText,
  productId: maybeId,
  feature: maybeText,
  reportedVersion: maybeText,
  environment: maybeText,
  kind: one('interest', 'entitlement', 'proposal', 'observed-use'),
  entitlementState: maybeText,
  observedFrom: instant,
  observedTo: maybeTime,
});
const handoff = fields({
  type: one('handoff'),
  scopeRevisionId: validId,
  deliveryMode: one('customer-led', 'partner-assisted', 'co-built'),
  deliveryLeadId: validId,
  operatorId: validId,
  acceptanceTest: text,
  deliveryState: one('planned', 'active', 'complete'),
  acceptedAt: maybeTime,
  acceptedBy: maybeId,
  exerciseKind: optional(one('release', 'change', 'recovery')),
  performerId: maybeId,
  exercisedAt: maybeTime,
  result: optional(one('passed', 'failed')),
  fdeIntervention: optional(flag),
  riskNotes: maybeText,
  nextReviewAt: maybeTime,
  proof: optional(fields(passage)),
});
const observation = fields({
  type: one('observation'),
  scopeRevisionId: validId,
  kind: one('health', 'sentiment', 'decision', 'commitment', 'progress', 'legacy-label'),
  text,
  observedAt: instant,
  ownerId: maybeId,
  dueAt: maybeTime,
  status: maybeText,
  originalRule: maybeText,
  customerImpact: maybeText,
  proofNeeded: maybeText,
  recoveryProof: optional(
    fields({ ...passage, exercisedAt: instant, result: one('passed', 'failed') }),
  ),
});
const evidence = fields({
  type: one('evidence'),
  origin: ref,
  recordType: ref,
  externalKey: ref,
  externalRevision: ref,
  scopeId: validId,
  scopeRevisionId: validId,
  sourceType: text,
  creationEvidenceId: maybeId,
  // V1 attestation order: A, P, G, V, C, B, L. Absence of a level never implies absence of capability.
  dimensionLevels: optional(
    (v: unknown): v is string[] =>
      Array.isArray(v) &&
      v.length === 7 &&
      v.every(
        (level, i) =>
          one('unknown', 'absent', 'once', 'repeated', 'independent', 'improving')(level) ||
          (i === 4 && level === 'inapplicable'),
      ),
  ),
  exercise: optional(
    fields({
      kind: one('release', 'change', 'recovery'),
      performerId: validId,
      acceptanceTest: text,
      result: one('passed', 'failed'),
    }),
  ),
  claimKind: one('confirmed-fact', 'observation', 'public-report', 'estimate', 'question'),
  observerId: validId,
  observedAt: instant,
  capturedAt: instant,
  verificationMethod: maybeText,
  verifiedAt: maybeTime,
  confidence: risk,
  risk,
  audience: one('delivery', 'internal'),
  classification: one('customer', 'restricted', 'public'),
  expiresAt: maybeTime,
  locator: maybeText,
  excerpt: maybeText,
  protectedRef: optional(fields({ version: ref, digest })),
});
function interval(from: string, to: string | null) {
  return to === null || Date.parse(from) < Date.parse(to);
}
/** Closed JSON records. Authority and scope membership are resolved separately under lock. */
export function validateRecord(v: unknown): boolean {
  if (!validateEnvelope(v)) return false;
  if (profile(v) || team(v) || workload(v)) return true;
  if (measureRecord(v)) {
    const seen = new Set<string>();
    for (const item of v.points) {
      if (!storedPoint(item) || (item.evidenceRevisionId === null) !== (item.locator === null))
        return false;
      const { type, points, ...definition } = v;
      const { locator, ...reading } = item;
      try {
        measurement({ ...definition, ...reading });
      } catch {
        return false;
      }
      seen.add(`${item.kind}:${utc(item.periodFrom)}:${utc(item.periodTo)}`);
    }
    return seen.size === v.points.length;
  }
  if (answerRecord(v)) {
    const { type, locator, ...answer } = v;
    try {
      readinessAnswer(answer);
      return (answer.evidenceRevisionId === null) === (locator === null);
    } catch {
      return false;
    }
  }
  if (relationship(v)) return interval(v.validFrom, v.validTo);
  if (scope(v)) {
    const pairs = new Set<string>();
    for (const m of v.members) {
      if (!member(m)) return false;
      pairs.add(`${m.teamId}:${m.workloadId}`.toLowerCase());
    }
    return pairs.size === v.members.length && (v.kind !== 'pair' || pairs.size === 1);
  }
  if (product(v))
    return (
      interval(v.observedFrom, v.observedTo) &&
      (v.kind === 'entitlement' || v.entitlementState === null)
    );
  if (handoff(v))
    return (
      (v.acceptedAt === null) === (v.acceptedBy === null) &&
      [v.performerId, v.exercisedAt, v.result, v.fdeIntervention, v.proof].every(
        (x) => (x === null) === (v.exerciseKind === null),
      )
    );
  if (observation(v)) {
    if (v.status === 'recovery-open' || v.status === 'recovery-closed')
      return (
        v.kind === 'commitment' &&
        !!v.ownerId &&
        !!v.customerImpact &&
        !!v.proofNeeded &&
        (v.status === 'recovery-open'
          ? v.recoveryProof === null
          : v.recoveryProof?.result === 'passed' &&
            Date.parse(v.recoveryProof.exercisedAt) <= Date.parse(v.observedAt))
      );
    return (
      v.recoveryProof === null &&
      (v.kind !== 'legacy-label' || v.originalRule !== null) &&
      (!['planned', 'active', 'complete'].includes(v.status ?? '') || v.kind === 'progress')
    );
  }
  return (
    evidence(v) &&
    ((v.exercise === null && v.dimensionLevels === null && v.creationEvidenceId === null) ||
      (v.locator !== null &&
        v.verifiedAt !== null &&
        ['observation', 'confirmed-fact'].includes(v.claimKind))) &&
    (v.excerpt === null) !== (v.protectedRef === null) &&
    Date.parse(v.observedAt) <= Date.parse(v.capturedAt) &&
    (v.verifiedAt === null) === (v.verificationMethod === null) &&
    (v.verifiedAt === null || Date.parse(v.verifiedAt) >= Date.parse(v.observedAt)) &&
    interval(v.observedAt, v.expiresAt)
  );
}

type ReportIdentity = { customerId: string; scopeId: string; digest: string };
type ReportHistory = ReportIdentity & { generation: number; conflicts: readonly string[] };
/** Call with server-derived authorization and the locked original identity, including resolved conflicts. */
export function decideReport(
  input: ReportIdentity & { authorized: boolean; current: boolean },
  prior: ReportHistory | null,
) {
  if (
    input.authorized !== true ||
    !validId(input.customerId) ||
    !validId(input.scopeId) ||
    !digest(input.digest) ||
    (prior && (prior.customerId !== input.customerId || prior.scopeId !== input.scopeId))
  )
    return { status: 'unavailable' } as const;
  if (!prior)
    return input.current === true
      ? ({ status: 'apply', generation: 1 } as const)
      : ({ status: 'stale' } as const);
  if (prior.digest === input.digest || prior.conflicts.includes(input.digest))
    return { status: 'duplicate', generation: prior.generation } as const;
  return { status: 'reconciliation_required', generation: prior.generation + 1 } as const;
}

type RecordTarget = {
  key: string;
  customerId: string;
  targetId: string;
  expectedHead: string | null;
};
const recordTarget = fields({
  key: validId,
  customerId: validId,
  targetId: validId,
  expectedHead: maybeId,
});
const hash = (values: unknown[]) =>
  createHash('sha256').update(JSON.stringify(values)).digest('hex');
const lower = (s: string) => s.toLowerCase();
const utc = (s: string | null) => (s === null ? null : new Date(s).toISOString());
/** The adapter, not a request, supplies the isolated issuer and transaction boundary. */
type SendRecord = (status: string) => void;
async function recordWrite(
  writer: Writer,
  a: Issuer,
  t: RecordTarget,
  action: string,
  sql: string,
  values: unknown[],
  content: string,
  send: SendRecord,
) {
  if (
    !validateEnvelope(t) ||
    !recordTarget(t) ||
    !authorizedChange(a, t.customerId) ||
    !a.history ||
    !validId(a.principal) ||
    !Number.isSafeInteger(a.expires) ||
    Date.now() >= a.expires
  ) {
    send('unavailable');
    return;
  }
  const fingerprint = hash([
    1,
    lower(a.workspace),
    lower(a.actor),
    action,
    lower(t.customerId),
    lower(t.targetId),
    t.expectedHead?.toLowerCase() ?? null,
    content,
  ]);
  const deadline = Math.min(a.expires, Date.now() + 30000);
  const args = [
    a.workspace,
    a.actor,
    a.principal,
    a.access,
    t.key,
    t.customerId,
    t.targetId,
    t.expectedHead,
    fingerprint,
    new Date(deadline),
    ...values,
  ];
  const binding = [a.workspace, a.actor, a.principal, a.access, t.customerId];
  let result: string;
  try {
    result = await writer(
      async (client) => (await client.query(sql, args)).rows[0].result as string,
      () => {
        if (Date.now() >= deadline) throw Error('expired');
      },
    );
  } catch (e) {
    const code = (e as { code?: string })?.code;
    result =
      code === 'P1001'
        ? 'unavailable'
        : code === 'P1002'
          ? 'key_reuse'
          : code === 'P1003'
            ? 'stale'
            : 'unknown';
  }
  let delivered = false;
  try {
    await writer(async (client) => {
      const allowed = (
        await client.query(
          action === 'ingestEvidence'
            ? 'SELECT customer_data.current_contributor($1,$2,$3,$4,$5) AS live'
            : 'SELECT customer_data.current_issuer($1,$2,$3,$4,$5) AS live',
          binding,
        )
      ).rows[0].live;
      delivered = true;
      send(allowed === true && Date.now() < deadline ? result : 'unavailable');
    });
  } catch (error) {
    if (delivered) throw error;
    send('unavailable');
  }
}
/** The original report identity has one encoding across ingestion and proposal adapters. */
export function evidenceDigest(p: unknown, links?: unknown) {
  if (!validateRecord(p) || !evidence(p)) throw new TypeError('invalid evidence');
  return hash([
    1,
    p.origin,
    p.recordType,
    p.externalKey,
    p.externalRevision,
    lower(p.scopeId),
    lower(p.scopeRevisionId),
    p.sourceType,
    p.claimKind,
    lower(p.observerId),
    utc(p.observedAt),
    utc(p.capturedAt),
    p.verificationMethod,
    utc(p.verifiedAt),
    p.confidence,
    p.risk,
    p.audience,
    p.classification,
    utc(p.expiresAt),
    p.locator,
    p.excerpt,
    p.protectedRef?.version ?? null,
    p.protectedRef?.digest ?? null,
    // Domain tag avoids collisions with the pre-existing exercise tuple.
    ...(p.dimensionLevels || p.creationEvidenceId
      ? [['operating-v1', p.dimensionLevels, p.creationEvidenceId?.toLowerCase() ?? null]]
      : []),
    ...(p.exercise
      ? [
          p.exercise.kind,
          lower(p.exercise.performerId),
          p.exercise.acceptanceTest,
          p.exercise.result,
        ]
      : []),
    ...(links ? [['passages-v1', links]] : []),
  ]);
}
export async function ingestEvidence(
  writer: Writer,
  a: Issuer,
  t: RecordTarget,
  p: unknown,
  send: SendRecord,
) {
  if (!validateRecord(p) || !evidence(p)) {
    send('invalid');
    return;
  }
  const content = evidenceDigest(p);
  return recordWrite(
    writer,
    a,
    t,
    'ingestEvidence',
    'SELECT customer_data.ingest_report($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) AS result',
    [JSON.stringify(p), content],
    content,
    send,
  );
}

/** Conflict history is permanent for the exact revision, even after disposition. */
export function canUseSource(
  source: {
    authorized: boolean;
    state: string;
    generation: number;
    conflicts: readonly string[];
    expiresAt: string | null;
  },
  expectedGeneration: number,
  now: string,
) {
  return (
    source.authorized === true &&
    source.state === 'admitted' &&
    Number.isSafeInteger(expectedGeneration) &&
    expectedGeneration > 0 &&
    source.generation === expectedGeneration &&
    source.conflicts.length === 0 &&
    instant(now) &&
    (source.expiresAt === null ||
      (instant(source.expiresAt) && Date.parse(now) < Date.parse(source.expiresAt)))
  );
}

type Dependency = {
  proposalRevisionId: string;
  scopeRevisionId: string;
  scopeGeneration: number;
  evidenceRevisionId: string;
  generation: number;
  submitterId: string;
  contentDigest: string;
  audience: 'delivery' | 'internal';
  assessmentRevisionId: string;
};
/** Only the exact intake transaction may replace a pending generation, never a new draft tip. */
export function advanceDependency(
  bound: Dependency,
  current: Dependency,
  admitted: { revisionId: string; generation: number; intakeStateId: string; state: string },
) {
  if (
    !validId(admitted.intakeStateId) ||
    admitted.state !== 'admitted' ||
    admitted.revisionId !== bound.evidenceRevisionId ||
    admitted.generation !== bound.generation + 1 ||
    bound.proposalRevisionId !== current.proposalRevisionId ||
    bound.scopeRevisionId !== current.scopeRevisionId ||
    bound.scopeGeneration !== current.scopeGeneration ||
    bound.evidenceRevisionId !== current.evidenceRevisionId ||
    bound.generation !== current.generation ||
    bound.submitterId !== current.submitterId ||
    bound.contentDigest !== current.contentDigest ||
    bound.audience !== current.audience ||
    bound.assessmentRevisionId !== current.assessmentRevisionId
  )
    return null;
  return {
    priorGeneration: bound.generation,
    generation: admitted.generation,
    intakeStateId: admitted.intakeStateId,
  };
}

export function independentHandoff(
  raw: unknown,
  operator: {
    revisionId: string;
    teamId: string | null;
    role: string;
    validFrom: string;
    validTo: string | null;
  },
  teamId: string,
) {
  return (
    validateRecord(raw) &&
    handoff(raw) &&
    raw.result === 'passed' &&
    raw.fdeIntervention === false &&
    raw.exercisedAt !== null &&
    raw.performerId === operator.revisionId &&
    raw.operatorId === operator.revisionId &&
    operator.role === 'operator' &&
    validId(teamId) &&
    operator.teamId === teamId &&
    instant(operator.validFrom) &&
    maybeTime(operator.validTo) &&
    Date.parse(operator.validFrom) <= Date.parse(raw.exercisedAt) &&
    interval(raw.exercisedAt, operator.validTo)
  );
}
// Canonical field order is fixed by the closed record schema, never the order supplied by a caller.
export function encodeRecord(value: unknown, key = ''): unknown {
  if (Array.isArray(value)) {
    const encoded = value.map((item) => encodeRecord(item));
    return key === 'members'
      ? encoded.sort((a, b) =>
          Buffer.compare(Buffer.from(JSON.stringify(a)), Buffer.from(JSON.stringify(b))),
        )
      : encoded;
  }
  if (value && typeof value === 'object')
    return Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, item]) => [name, encodeRecord(item, name)]);
  if (key === 'value' && text(value)) return canonicalDecimal(value);
  if (
    validId(value) &&
    (/Id$/.test(key) || ['id', 'architectureRevision', 'acceptedBy'].includes(key))
  )
    return lower(value);
  if (instant(value) && /(At|From|To)$/.test(key)) return utc(value);
  return value;
}
export async function writeRecord(
  writer: Writer,
  a: Issuer,
  t: RecordTarget,
  raw: unknown,
  send: SendRecord,
) {
  if (
    !validateRecord(raw) ||
    evidence(raw) ||
    !recordTarget(t) ||
    (relationship(raw) && raw.id !== t.targetId)
  ) {
    send('invalid');
    return;
  }
  return recordWrite(
    writer,
    a,
    t,
    'writeRecord',
    'SELECT customer_data.write_record($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
    [JSON.stringify(raw)],
    hash([1, encodeRecord(raw)]),
    send,
  );
}

const series = {
  scopeRevisionId: validId,
  outcome: text,
  definition: text,
  population: text,
  unit: text,
  aggregation: text,
  direction: one('lower', 'higher'),
  windowRule: text,
};
const point = {
  kind: one('baseline', 'target', 'observed'),
  periodFrom: instant,
  periodTo: instant,
  value: maybeText,
  missingReason: maybeText,
  evidenceRevisionId: maybeId,
};
const reading = fields({ ...series, ...point });
function measurement(raw: unknown) {
  if (
    !validateEnvelope(raw) ||
    !reading(raw) ||
    !interval(raw.periodFrom, raw.periodTo) ||
    (raw.value === null) === (raw.missingReason === null)
  )
    throw Error('invalid measure');
  if (raw.value !== null) {
    const normalized = canonicalDecimal(raw.value);
    if (!raw.evidenceRevisionId || (raw.unit === 'minutes' && normalized.includes('.')))
      throw Error('invalid measured value');
  }
  return raw;
}
/** Subtract scaled integers, not binary floating-point approximations. */
function difference(after: string, before: string) {
  const scale = Math.max(...[before, after].map((v) => v.split('.')[1]?.length ?? 0));
  const scaled = (v: string) => {
    const [whole, part = ''] = v.split('.');
    return BigInt(whole + part.padEnd(scale, '0'));
  };
  const delta = scaled(after) - scaled(before);
  if (!scale) return String(delta);
  const digits = String(delta < 0n ? -delta : delta).padStart(scale + 1, '0');
  return canonicalDecimal(
    `${delta < 0n ? '-' : ''}${digits.slice(0, -scale)}.${digits.slice(-scale)}`,
  );
}
export function compareMeasures(base: unknown, actual: unknown) {
  const a = measurement(base),
    b = measurement(actual);
  if (a.kind !== 'baseline' || b.kind !== 'observed') throw Error('invalid comparison');
  if (a.value === null || b.value === null)
    return { status: 'gap', reason: a.missingReason ?? b.missingReason };
  const span = (p: typeof a) => Date.parse(p.periodTo) - Date.parse(p.periodFrom);
  if (
    (Object.keys(series) as (keyof typeof series)[]).some((key) => a[key] !== b[key]) ||
    span(a) !== span(b) ||
    Date.parse(a.periodTo) > Date.parse(b.periodFrom)
  )
    return { status: 'gap', reason: 'incompatible' };
  return { status: 'comparable', delta: difference(b.value, a.value), unit: b.unit };
}

/** Project one authorized record_page revision. Comparison indexes refer only to returned points. */
export function postureMeasure(data: DatedRecord['data'], period: { from: string; to: string }) {
  const definition = {
    scopeRevisionId: data.scope_revision_id,
    outcome: data.outcome,
    definition: data.definition,
    population: data.population,
    unit: data.unit,
    aggregation: data.aggregation,
    direction: data.direction,
    windowRule: data.window_rule,
  };
  if (
    !fields(series)(definition) ||
    !validId(data.parent_id) ||
    typeof data.number !== 'number' ||
    !Number.isSafeInteger(data.number) ||
    data.number < 1 ||
    !Array.isArray(data.points) ||
    !instant(period.from) ||
    !instant(period.to) ||
    !interval(period.from, period.to)
  )
    throw Error('invalid measure');
  const from = Date.parse(period.from),
    to = Date.parse(period.to);
  const points = data.points.flatMap((p: Record<string, unknown>) => {
    const { period_from, period_to, locator } = p;
    if (!text(period_from) || !text(period_to)) throw Error('invalid measure period');
    if (Date.parse(period_from) >= to || Date.parse(period_to) <= from) return [];
    if (!maybeText(locator) || (p.evidence_revision_id === null) !== (locator === null))
      throw Error('invalid measure passage');
    // PostgreSQL renders UTC timestamptz as +00:00. Keep the original text on the wire.
    const item = measurement({
      ...definition,
      kind: p.kind,
      periodFrom: period_from.replace(/\+00:00$/, 'Z'),
      periodTo: period_to.replace(/\+00:00$/, 'Z'),
      value: p.value,
      missingReason: p.missing_reason,
      evidenceRevisionId: p.evidence_revision_id,
    });
    return [
      {
        kind: item.kind,
        period_from,
        period_to,
        value: item.value,
        missing_reason: item.missingReason,
        evidence_revision_id: item.evidenceRevisionId,
        locator,
        item,
      },
    ];
  });
  // Prefer the most recent completed baseline, not an older one with a more favorable result.
  const baselines = points
    .flatMap((p, index) => (p.kind === 'baseline' ? [index] : []))
    .sort((a, b) => Date.parse(points[b].period_to) - Date.parse(points[a].period_to));
  const comparisons: (ReturnType<typeof compareMeasures> & {
    baseline: number | null;
    observed: number | null;
  })[] = [];
  for (const [observed, p] of points.entries()) {
    if (p.kind !== 'observed') continue;
    const baseline =
      baselines.find((i) => Date.parse(points[i].period_to) <= Date.parse(p.period_from)) ??
      baselines[0] ??
      null;
    comparisons.push({
      baseline,
      observed,
      ...(baseline === null
        ? { status: 'gap', reason: 'missing baseline' }
        : compareMeasures(points[baseline].item, p.item)),
    });
  }
  if (!comparisons.length)
    comparisons.push({
      baseline: baselines[0] ?? null,
      observed: null,
      status: 'gap',
      reason: 'missing observation',
    });
  const { scopeRevisionId, windowRule, ...details } = definition;
  return {
    ...(typeof data.current_head === 'boolean' ? { currentHead: data.current_head } : {}),
    parent_id: data.parent_id,
    number: data.number,
    scope_revision_id: scopeRevisionId,
    ...details,
    window_rule: windowRule,
    points: points.map(({ item, ...p }) => p),
    comparisons,
  };
}

const questionFields = {
  scopeRevisionId: validId,
  questionKey: ref,
  questionVersion: (v: unknown): v is number =>
    typeof v === 'number' && Number.isSafeInteger(v) && v > 0,
  originalQuestion: text,
  originalAnswer: maybeText,
  answeredAt: maybeTime,
  interpretation: maybeText,
  evidenceRevisionId: maybeId,
};
const question = fields(questionFields);
export function readinessAnswer(raw: unknown) {
  if (
    !validateEnvelope(raw) ||
    !question(raw) ||
    (raw.originalAnswer === null) !== (raw.answeredAt === null) ||
    (raw.originalAnswer === null &&
      (raw.interpretation !== null || raw.evidenceRevisionId !== null))
  )
    throw Error('invalid answer');
  return { ...raw };
}

const storedPoint = fields({ ...point, locator: maybeText });
const measureRecord = fields({
  type: one('measure'),
  ...series,
  points: (v: unknown): v is unknown[] => Array.isArray(v) && v.length > 0,
});
const answerRecord = fields({ type: one('readiness'), ...questionFields, locator: maybeText });

const decisionFields = {
  action: one('admit', 'dispute', 'withdraw', 'expire', 'resolve'),
  contradicts: optional(fields(passage)),
  revisionId: validId,
  scopeRevisionId: validId,
  contentDigest: digest,
  audience: one('internal', 'delivery'),
  generation: (v: unknown): v is number =>
    typeof v === 'number' && Number.isSafeInteger(v) && v > 0,
  reason: text,
  basis: optional(one('admin-origin', 'reviewed')),
  conflictId: maybeId,
  replacementRevisionId: maybeId,
};
const decision = fields(decisionFields);
const boundIntake = fields({
  ...decisionFields,
  action: one('admit'),
  proposal: fields({ id: validId, revisionId: validId }),
  submitterId: validId,
  assessmentRevisionId: validId,
});
export async function decideEvidence(
  writer: Writer,
  a: Issuer,
  t: RecordTarget,
  raw: unknown,
  send: SendRecord,
) {
  if (
    !validateEnvelope(raw) ||
    !(decision(raw) || boundIntake(raw)) ||
    (raw.action === 'admit') !== (raw.basis !== null) ||
    (raw.action === 'resolve') !== (raw.conflictId !== null) ||
    (raw.action === 'resolve') !== (raw.replacementRevisionId !== null) ||
    raw.revisionId === raw.replacementRevisionId
  ) {
    send('invalid');
    return;
  }
  return recordWrite(
    writer,
    a,
    t,
    'decideEvidence',
    'SELECT customer_data.decide_evidence($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
    [JSON.stringify(raw)],
    hash([1, encodeRecord(raw)]),
    send,
  );
}

export function recordCoverage<T>(pages: readonly (readonly T[] | null)[], authorized: boolean) {
  if (!authorized) return { status: 'unavailable' } as const;
  return {
    status: pages.includes(null) ? 'partial' : 'complete',
    items: pages.flatMap((page) => page ?? []),
  } as const;
}
export type DatedRecord = {
  stamp: string;
  id: string;
  kind: string;
  data: Record<string, unknown>;
};
type Frame = {
  binding: AccountAccess;
  expiry: number | null;
  load: (cursor: Pick<DatedRecord, 'stamp' | 'id'> | null) => Promise<DatedRecord[] | null>;
};
export type RecordStore = {
  locked<T>(
    identity: Identity,
    customer: string,
    audience: AccountRequest['audience'],
    work: (frame: Frame | null) => Promise<T>,
  ): Promise<T>;
};
/** Every page opens a new transaction. A missing page is not permission to
 * publish a conclusion, and a changed authorization discards every page. */
export async function reconstruct(
  store: RecordStore,
  identity: Identity,
  customer: string,
  audience: AccountRequest['audience'],
  send: (result: ReturnType<typeof recordCoverage<DatedRecord>>) => void,
  afterPage?: (page: number) => Promise<void>,
) {
  const i = structuredClone(identity);
  if (
    !validId(customer) ||
    !i.customers.some((allowed) => allowed.toLowerCase() === customer.toLowerCase()) ||
    (audience === 'internal' && i.allowedAudience !== 'internal')
  )
    return send({ status: 'unavailable' });
  const q: AccountRequest = {
    version: 1,
    action: 'readAccounts',
    ids: [customer],
    destination: i.destination,
    purpose: 'delivery',
    audience,
  };
  const pages: (DatedRecord[] | null)[] = [];
  let initial: AccountAccess | undefined,
    expiry: number | null = null;
  function allowed(f: Frame | null): f is Frame {
    if (
      !f ||
      f.binding.customer.toLowerCase() !== customer.toLowerCase() ||
      !permitted(i, q, f.binding, Date.now()) ||
      (f.expiry !== null && Date.now() >= f.expiry)
    )
      return false;
    if (!initial) {
      initial = structuredClone(f.binding);
      expiry = f.expiry;
    }
    return isDeepStrictEqual(initial, f.binding) && expiry === f.expiry;
  }
  const seen = new Set<string>();
  let cursor: Pick<DatedRecord, 'stamp' | 'id'> | null = null;
  for (;;) {
    const page: DatedRecord[] | null | undefined = await store.locked(
      i,
      customer,
      audience,
      async (f) => (allowed(f) ? f.load(cursor) : undefined),
    );
    if (page === undefined) return send({ status: 'unavailable' });
    pages.push(page);
    await afterPage?.(pages.length);
    if (!page || page.length < 16) break;
    const last: DatedRecord = page[page.length - 1];
    if (pages.length >= 256 || seen.has(last.id)) {
      pages.push(null);
      break;
    }
    seen.add(last.id);
    cursor = { stamp: last.stamp, id: last.id };
  }
  const result = recordCoverage(pages, true);
  await store.locked(i, customer, audience, async (f) => {
    send(allowed(f) ? result : { status: 'unavailable' });
  });
}
