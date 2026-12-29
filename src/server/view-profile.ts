import { isDeepStrictEqual } from 'node:util';
import type { Profile, ViewResult } from '../view/contracts.ts';
import type { CustomerResult, Posture } from './data-customer.ts';
import { shape, validateEnvelope, validId } from './data-policy.ts';
import type { DatedRecord, postureMeasure } from './data-records.ts';
import { parseDelivery } from './view-contract.ts';
import { type Access, type Scope, subjectOf } from './view-directory.ts';

type Internal = {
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
    if (m.scope_revision_id !== subject.scope.revisionId) continue;
    for (const c of m.comparisons) {
      if (c.status !== 'comparable' || c.baseline === null || c.observed === null) continue;
      const left = m.points[c.baseline],
        right = m.points[c.observed];
      if (
        !(
          Date.parse(left.period_from) >= Date.parse(period.from) &&
          Date.parse(right.period_to) <= Date.parse(period.to)
        )
      )
        continue;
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
  return {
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
    handoffs: row.handoffs.map(({ data: d }) => ({
      progress: text(d.delivery_state),
      test: text(d.acceptance_test),
      accepted: text(d.accepted_at),
      independent:
        d.exercise_kind === 'recovery' &&
        d.result === 'passed' &&
        d.fde_intervention === false &&
        d.operator_id === d.performer_id,
    })),
    timeline: row.observations.map(({ data: d }) => ({
      kind: text(d.kind),
      date: text(d.observed_at),
      text: text(d.text),
      historicalRule: d.original_rule ? text(d.original_rule) : null,
    })),
    products: row.products.map(({ id, data: d }) => ({
      revision: id,
      name: text(d.reported_name),
      kind: text(d.kind),
      version: d.reported_version ? text(d.reported_version) : null,
    })),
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
