import { isDeepStrictEqual } from 'node:util';
import { instant, shape, validateEnvelope, validId } from './data-policy.ts';
import { calendarDay } from './delivery-command.ts';

/** Use the transfer's local calendar date. Adding elapsed hours instead would shift due dates across DST. */
export function reviewDates(transferred: string, zone: string) {
  if (!instant(transferred) || !zone) throw RangeError('invalid transfer');
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    calendar: 'iso8601',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(transferred));
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  const localDay = [values.year, values.month, values.day].join('-');
  if (!calendarDay(localDay)) throw RangeError('invalid local date');
  return [30, 90].map((offset) => {
    const cursor = new Date(localDay);
    cursor.setUTCDate(cursor.getUTCDate() + offset);
    const day = cursor.toISOString().slice(0, 10);
    if (!calendarDay(day)) throw RangeError('invalid due date');
    return day;
  });
}

/** All three dates must use the original transfer zone. A dispatch receipt is not a review. */
export function windowState(
  due: string,
  today: string,
  replaced: string | null,
  reviewed: boolean,
) {
  if (!calendarDay(due) || !calendarDay(today) || (replaced !== null && !calendarDay(replaced)))
    throw RangeError('invalid window');
  if (replaced !== null && replaced <= today && replaced < due) return 'superseded';
  if (today < due) return 'scheduled';
  if (reviewed) return 'reviewed';
  return today === due ? 'due' : 'overdue';
}

type Targets = Readonly<{ usage: number; quality: number; minutes: number; costCents: number }>;
type Observations = Targets &
  Readonly<{ independent: boolean; fallback: boolean; assistance: number }>;

/** Compare a verified reporting period with its own accepted targets.
 * Usage and quality are minima. Time and cost are ceilings in the same units. */
export function evaluateOutcome(targets: Targets | null, actual: Observations | null) {
  function measured(row: Targets) {
    return (
      [row.usage, row.quality, row.minutes, row.costCents].every(
        (v) => Number.isSafeInteger(v) && v >= 0,
      ) && row.quality <= 100
    );
  }
  if (
    !targets ||
    !actual ||
    !measured(targets) ||
    !measured(actual) ||
    !Number.isSafeInteger(actual.assistance) ||
    actual.assistance < 0 ||
    typeof actual.independent !== 'boolean' ||
    typeof actual.fallback !== 'boolean'
  )
    return 'unknown';
  return actual.usage > 0 &&
    actual.usage >= targets.usage &&
    actual.quality >= targets.quality &&
    actual.minutes <= targets.minutes &&
    actual.costCents <= targets.costCents &&
    actual.independent &&
    !actual.fallback &&
    actual.assistance === 0
    ? 'independent'
    : 'corrective';
}

/** The repository supplies one current, permitted row per distinct review window. */
export function eligibleOutcomes(
  rows: readonly {
    due: string;
    replaced: string | null;
    reviewed: boolean;
    outcome: ReturnType<typeof evaluateOutcome> | null;
  }[],
  today: string,
) {
  const counts = { eligible: 0, independent: 0, overdue: 0 };
  for (const row of rows) {
    const state = windowState(row.due, today, row.replaced, row.reviewed);
    if (state === 'scheduled' || state === 'superseded') continue;
    counts.eligible++;
    if (state === 'overdue') counts.overdue++;
    if (state === 'reviewed' && row.outcome === 'independent') counts.independent++;
  }
  return counts;
}

type ReviewBasis = {
  due: string;
  today: string;
  replaced: string | null;
  reviewer: string;
  owner: string | null;
  head: string;
  proof: string | null;
  baseline: string;
  targets: Targets;
};

/** A reviewed observation can trigger reassessment, never a maturity change. The repository
 * locks the window and resolves the reviewer, evidence and follow-up owner before this call. */
export function windowDecision(basis: ReviewBasis, raw: unknown) {
  const { due, today, replaced, reviewer, owner, head, proof, baseline } = basis;
  if (
    !validateEnvelope(raw) ||
    !shape(raw, ['expected', 'baseline', 'evidence', 'observed', 'corrective']) ||
    !validId(reviewer) ||
    !validId(owner) ||
    reviewer.toLowerCase() === owner.toLowerCase() ||
    !validId(proof) ||
    !validId(head) ||
    !validId(baseline) ||
    raw.expected !== head ||
    raw.baseline !== baseline ||
    raw.evidence !== proof ||
    !calendarDay(due) ||
    !calendarDay(today) ||
    (replaced !== null && !calendarDay(replaced)) ||
    !['due', 'overdue'].includes(windowState(due, today, replaced, false))
  )
    return null;
  const stats = raw.observed;
  if (
    !shape(stats, [
      'usage',
      'quality',
      'minutes',
      'costCents',
      'independent',
      'fallback',
      'assistance',
    ])
  )
    return null;
  const outcome = evaluateOutcome(basis.targets, stats as Observations);
  const action = raw.corrective;
  if (outcome === 'unknown') return null;
  if (outcome === 'independent')
    return action === null ? { outcome, observed: stats, corrective: null } : null;
  if (
    !shape(action, ['owner', 'day', 'action']) ||
    action.owner !== owner ||
    !calendarDay(action.day) ||
    action.day < today ||
    typeof action.action !== 'string' ||
    !action.action.trim() ||
    action.action.length > 750 ||
    !action.action.isWellFormed() ||
    action.action.includes('\0')
  )
    return null;
  return {
    outcome,
    observed: stats,
    corrective: { owner, day: action.day, action: action.action.trim() },
  };
}

import { createHash } from 'node:crypto';
import { authorizeDelivery, type DeliveryGrant, type DeliveryRequest } from './delivery-policy.ts';

type LockedWindow = ReviewBasis &
  Omit<DeliveryRequest, 'actor' | 'action' | 'audience'> & {
    window: string;
    measured: Observations;
  };
function mayReview(grant: DeliveryGrant | null, basis: LockedWindow, now: number) {
  return (
    grant?.assigned === true &&
    validId(basis.window) &&
    authorizeDelivery(
      grant,
      { ...basis, actor: basis.reviewer, action: 'outcome', audience: 'delivery' },
      now,
    )
  );
}

/** Resolve the current link from the locked observation, never from a previous write response.
 * A superseded or withdrawn decision cannot establish independent operation. */
export function reviewedOutcome(
  grant: DeliveryGrant | null,
  basis: LockedWindow & {
    current: { decision: string; evidence: string; outcome: 'corrective' | 'independent' } | null;
  },
  now: number,
) {
  const { current, proof, baseline, due, window } = basis;
  if (
    !mayReview(grant, basis, now) ||
    !current ||
    !validId(proof) ||
    !validId(baseline) ||
    !validId(current.decision) ||
    current.decision !== basis.head ||
    current.evidence !== proof ||
    !calendarDay(due) ||
    !calendarDay(basis.today) ||
    due > basis.today ||
    (basis.replaced !== null && (!calendarDay(basis.replaced) || basis.replaced < due)) ||
    !['corrective', 'independent'].includes(current.outcome) ||
    evaluateOutcome(basis.targets, basis.measured) !== current.outcome
  )
    return null;
  return {
    window,
    due,
    baseline,
    evidence: proof,
    decision: current.decision,
    outcome: current.outcome,
  };
}

type Receipt = { key: string; digest: string; effect: string };

/** Resolve under the same locks used to apply the decision. A receipt can outlive
 * a correction, but not the reader's access to the supporting evidence. */
export function recordOutcome(
  grant: DeliveryGrant | null,
  basis: LockedWindow,
  key: string,
  raw: unknown,
  prior: Receipt | null | undefined,
  now: number,
) {
  const {
    workspace,
    customer,
    engagement,
    workload,
    reviewer: actor,
    epoch,
    window,
    due,
    baseline,
    proof,
  } = basis;
  if (
    !mayReview(grant, basis, now) ||
    !validId(key) ||
    !validId(proof) ||
    !validId(basis.owner) ||
    !validId(basis.head) ||
    !validateEnvelope(raw) ||
    !shape(raw, ['expected', 'baseline', 'evidence', 'observed', 'corrective']) ||
    !validId(raw.expected) ||
    raw.evidence !== proof ||
    evaluateOutcome(basis.targets, basis.measured) === 'unknown' ||
    !isDeepStrictEqual(raw.observed, basis.measured) ||
    raw.baseline !== baseline
  )
    return { status: 'unavailable' } as const;
  if (prior === undefined) return { status: 'pending' } as const;
  const stats = raw.observed;
  const action = raw.corrective;
  if (
    !shape(stats, [
      'usage',
      'quality',
      'minutes',
      'costCents',
      'independent',
      'fallback',
      'assistance',
    ]) ||
    (action !== null &&
      (!shape(action, ['owner', 'day', 'action']) ||
        typeof action.action !== 'string' ||
        !action.action.trim() ||
        action.action.length > 750 ||
        !action.action.isWellFormed() ||
        action.action.includes('\0') ||
        !calendarDay(action.day) ||
        !validId(action.owner)))
  )
    return { status: 'unavailable' } as const;
  const fields = [
    stats.usage,
    stats.quality,
    stats.minutes,
    stats.costCents,
    stats.independent,
    stats.fallback,
    stats.assistance,
  ];
  const correction =
    action === null ? null : [action.owner, action.day, String(action.action).trim()];
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        workspace,
        customer,
        engagement,
        workload,
        actor,
        epoch,
        'outcome',
        'delivery',
        window,
        due,
        key,
        baseline,
        proof,
        raw.expected,
        fields,
        correction,
      ]),
    )
    .digest('hex');
  if (prior)
    return prior.key === key && prior.digest === digest && validId(prior.effect)
      ? ({ status: 'committed', effect: prior.effect } as const)
      : ({ status: 'conflict' } as const);
  if (raw.expected !== basis.head) return { status: 'conflict' } as const;
  const decision = windowDecision(basis, raw);
  if (!decision) return { status: 'unavailable' } as const;
  const reassessment = { window, due, evidence: proof, baseline };
  return {
    status: 'apply',
    decision,
    digest,
    reassessment,
    command: { action: 'outcome', key, expected: basis.head, ...reassessment, decision },
  } as const;
}
