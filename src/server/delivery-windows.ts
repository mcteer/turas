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
