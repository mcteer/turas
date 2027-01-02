import { isDeepStrictEqual } from 'node:util';
import type { Profile, ViewResult } from '../view/contracts.ts';
import type { CustomerResult, Posture } from './data-customer.ts';
import { shape, validateEnvelope, validId } from './data-policy.ts';
import type { DatedRecord, postureMeasure } from './data-records.ts';
import { parseDelivery } from './view-contract.ts';
import { type Access, type Scope, subjectOf } from './view-directory.ts';

type Internal = {
  profile: DatedRecord | null;
  assessment: Posture | null;
  measures: (ReturnType<typeof postureMeasure> & { id: string })[];
  handoffs: DatedRecord[];
  observations: DatedRecord[];
  products: DatedRecord[];
  operators: DatedRecord[];
};
function text(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) throw Error('Missing customer field');
  return value;
}
const optionalText = (value: unknown) => (value == null ? null : text(value));
// A missing head marker is unknown, including records from older adapters.
// Apply the same evidence boundary before projecting a chart or a chat metric.
type Measure = Internal['measures'][number];
function currentMeasure(m: Measure, scope: string) {
  return m.currentHead === true && m.scope_revision_id === scope && validId(m.id);
}
function evidenced(point: Measure['points'][number], period: Profile['period']) {
  const start = Date.parse(point.period_from);
  const end = Date.parse(point.period_to);
  return (
    start >= Date.parse(period.from) &&
    start < end &&
    end <= Math.min(Date.now(), Date.parse(period.to)) &&
    validId(point.evidence_revision_id) &&
    !!point.locator?.trim()
  );
}

// A chart represents one explicit reported series. Never average conflicting
// populations or infer adoption from an entitlement or product mention.
function chart(row: Internal, outcome: string, scope: string, period: Profile['period']) {
  const series = row.measures.filter((m) => currentMeasure(m, scope) && m.outcome === outcome);
  if (series.length !== 1) return;
  const [m] = series;
  if (m.direction !== 'higher' || m.unit !== 'percent' || m.aggregation !== 'reported') return;
  const history: { date: string; score: number }[] = [];
  const from = Date.parse(period.from),
    until = Math.min(Date.parse(period.to), Date.now());
  const validScore = (value: unknown): value is string =>
    typeof value === 'string' && /^(?:100(?:[.]0+)?|[0-9]{1,2}(?:[.][0-9]+)?)$/.test(value);
  for (const c of m.comparisons) {
    if (c.observed === null) continue;
    const point = m.points[c.observed];
    const start = Date.parse(point.period_from);
    if (!Number.isFinite(start) || !Number.isFinite(from) || !Number.isFinite(until)) return;
    if (start < from || Date.parse(point.period_to) > until) continue;
    if (c.status !== 'comparable' || c.baseline === null) return;
    const base = m.points[c.baseline];
    if (
      !evidenced(base, period) ||
      !evidenced(point, period) ||
      !validScore(base.value) ||
      !validScore(point.value)
    )
      return;
    history.push({ date: point.period_from, score: Number(point.value) });
  }
  history.sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
  if (
    !history.length ||
    history.some((p, i) => i > 0 && Date.parse(p.date) === Date.parse(history[i - 1].date))
  )
    return;
  return history;
}

function internal(row: Internal, subject: Scope, period: Profile['period']): Profile | null {
  const a = row.assessment;
  if (
    !a ||
    a.historical ||
    a.needsReview ||
    a.coverage !== 'complete' ||
    a.scopeId !== subject.scope.id ||
    a.scopeRevisionId !== subject.scope.revisionId ||
    a.track !== subject.track ||
    !validId(a.approvedRevision) ||
    Object.keys(a.dimensions).length !== 7 ||
    Date.parse(a.period.from) < Date.parse(period.from) ||
    Date.parse(a.period.to) > Date.parse(period.to)
  )
    return null;
  const measures: Profile['measures'] = [];
  for (const m of row.measures) {
    // Dedicated indicators must pass chart validation. The generic before/after
    // list would otherwise expose superseded or out-of-period readings in chat.
    if (
      !currentMeasure(m, subject.scope.revisionId) ||
      m.outcome === 'profile.health.v1' ||
      m.outcome.startsWith('product.adoption.v1/')
    )
      continue;
    for (const c of m.comparisons) {
      if (c.status !== 'comparable' || c.baseline === null || c.observed === null) continue;
      const left = m.points[c.baseline],
        right = m.points[c.observed];
      if (!evidenced(left, a.period) || !evidenced(right, a.period)) continue;
      measures.push({
        definition: text(m.definition),
        population: text(m.population),
        unit: text(m.unit),
        baseline: text(left.value),
        observed: text(right.value),
        from: left.period_from,
        to: right.period_to,
        revision: text(m.id),
      });
    }
  }
  const inPeriod = (value: unknown) => {
    if (typeof value !== 'string') return false;
    const when = Date.parse(value);
    return (
      when >= Date.parse(a.period.from) && when < Date.parse(a.period.to) && when <= Date.now()
    );
  };
  const account = row.profile?.data;
  const healthHistory = chart(row, 'profile.health.v1', subject.scope.revisionId, a.period);
  return {
    account:
      account && Date.parse(text(account.effective_from)) < Date.parse(period.to)
        ? {
            lifecycle: text(account.lifecycle),
            footprint: text(account.footprint),
            entryMotion: text(account.entry_motion),
            effectiveFrom: text(account.effective_from),
          }
        : null,
    ...(healthHistory ? { healthHistory } : {}),
    label: subject.label,
    track: a.track,
    revision: a.approvedRevision,
    decidedAt: a.decidedAt,
    period: { from: a.period.from, to: a.period.to },
    stage: a.verifiedStage,
    dimensions: Object.entries(a.dimensions).map(([key, { basis, score }]) => ({
      key,
      basis,
      score,
    })),
    milestones: a.findings.map((f) => {
      const gap = a.gaps.find((g) => g.code === f.code);
      return {
        code: f.code,
        result: f.result,
        reason: gap?.reason ?? null,
        next: gap?.acceptanceTest ?? null,
        proof: f.citations.map((c) => ({
          revision: c.revisionId,
          locator: c.locator,
          relation: c.relation,
        })),
      };
    }),
    operators: row.operators
      .filter((o) => a.members.some((m) => m.operatorId === o.id))
      .map((o) => text(o.data.party_ref)),
    measures,
    // Acceptance and independent recovery are separate dated facts. A pending
    // handoff cannot supply an acceptance date or invalidate the whole profile.
    handoffs: row.handoffs
      .filter(
        ({ data: d }) =>
          d.scope_revision_id === subject.scope.revisionId && inPeriod(d.accepted_at),
      )
      .map(({ data: d }) => ({
        progress: text(d.delivery_state),
        test: text(d.acceptance_test),
        accepted: text(d.accepted_at),
        independent:
          inPeriod(d.exercised_at) &&
          validId(d.operator_id) &&
          d.exercise_kind === 'recovery' &&
          d.result === 'passed' &&
          d.fde_intervention === false &&
          d.operator_id === d.performer_id,
      })),
    timeline: row.observations
      .filter(
        ({ data: d }) =>
          d.scope_revision_id === subject.scope.revisionId &&
          Date.parse(text(d.observed_at)) >= Date.parse(period.from) &&
          Date.parse(text(d.observed_at)) < Date.parse(period.to),
      )
      .map(({ data: d }) => ({
        kind: text(d.kind),
        date: text(d.observed_at),
        text: text(d.text),
        owner: optionalText(row.operators.find((o) => o.id === d.owner_id)?.data.party_ref),
        status: optionalText(d.status),
        due: optionalText(d.due_at),
        historicalRule: d.original_rule ? text(d.original_rule) : null,
      })),
    products: row.products
      .filter(
        ({ data: d }) =>
          a.members.some((m) => m.workloadRevisionId === d.workload_revision_id) &&
          Date.parse(text(d.observed_from)) < Date.parse(period.to) &&
          (!d.observed_to || Date.parse(text(d.observed_to)) > Date.parse(period.from)),
      )
      .map(({ id, data: d }) => {
        const adoption =
          d.kind === 'observed-use' && validId(id)
            ? chart(row, 'product.adoption.v1/' + id, subject.scope.revisionId, {
                from:
                  Date.parse(text(d.observed_from)) > Date.parse(a.period.from)
                    ? text(d.observed_from)
                    : a.period.from,
                to:
                  d.observed_to && Date.parse(text(d.observed_to)) < Date.parse(a.period.to)
                    ? text(d.observed_to)
                    : a.period.to,
              })?.at(-1)?.score
            : undefined;
        return {
          ...(adoption === undefined ? {} : { adoption }),
          revision: id,
          name: text(d.reported_name),
          feature: optionalText(d.feature),
          vendor: optionalText(d.vendor),
          environment: optionalText(d.environment),
          entitlement: d.kind === 'entitlement' ? optionalText(d.entitlement_state) : null,
          from: text(d.observed_from),
          to: optionalText(d.observed_to),
          kind: text(d.kind),
          version: d.reported_version ? text(d.reported_version) : null,
        };
      }),
  };
}

// Project only inside the customerService release callback. Never forward a raw item.
export function projectProfile(
  result: CustomerResult,
  subject: Scope,
  audience: Access['audience'],
  period: Profile['period'],
): ViewResult {
  const denied = { status: 'unavailable' } as const;
  try {
    const { status, items, coverage } = result;
    if (
      (status !== 'complete' && status !== 'partial') ||
      !Array.isArray(items) ||
      items.length !== 1 ||
      !isDeepStrictEqual(items[0].subject, subjectOf(subject)) ||
      !isDeepStrictEqual(coverage, { total: 1, complete: status === 'complete' ? 1 : 0 })
    )
      return denied;
    if (audience === 'delivery') {
      if (!shape(items[0], ['subject', 'delivery'])) return denied;
      const delivery = parseDelivery(items[0].delivery);
      if (
        !delivery ||
        Boolean(delivery.length) !== (status === 'complete') ||
        !delivery.every(
          (f) =>
            Date.parse(f.observedAt) >= Date.parse(period.from) &&
            Date.parse(f.observedAt) < Date.parse(period.to),
        )
      )
        return denied;
      return { status, delivery };
    }
    if (audience !== 'internal' || !Object.hasOwn(items[0], 'assessment')) return denied;
    const profile = status === 'complete' ? internal(items[0], subject, period) : null;
    if (!validateEnvelope(profile)) return denied;
    return { status: profile ? 'complete' : 'partial', profile };
  } catch {
    return denied;
  }
}

// Never let an incomplete batch or a different workload lend a stage to this tile.
export function directoryIndicators(
  result: CustomerResult,
  scope: Scope,
  period: Profile['period'],
) {
  const items = result.items;
  if (
    scope.deliveryOnly ||
    result.status !== 'complete' ||
    !Array.isArray(items) ||
    !isDeepStrictEqual(result.coverage, { total: items.length, complete: items.length })
  )
    return;
  const matching = items.filter((i) => isDeepStrictEqual(i?.subject, subjectOf(scope)));
  if (matching.length !== 1) return;
  try {
    const profile = internal(matching[0], scope, period);
    if (!profile) return;
    const health = profile.healthHistory?.at(-1)?.score;
    return { stage: profile.stage, ...(health === undefined ? {} : { health }) };
  } catch {
    return;
  }
}

export function directoryStage(result: CustomerResult, scope: Scope, period: Profile['period']) {
  return directoryIndicators(result, scope, period)?.stage;
}
