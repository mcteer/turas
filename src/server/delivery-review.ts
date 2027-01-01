import { validId } from './data-policy.ts';
import { calendarDay } from './delivery-command.ts';
import { authorizeDelivery, type DeliveryGrant, type DeliveryRequest } from './delivery-policy.ts';

export type Submission = Omit<DeliveryRequest, 'actor' | 'action' | 'audience'> &
  Readonly<{
    author: string;
    revision: string;
    baseline: string;
    head: string;
    health: 'On Track' | 'At Risk' | 'Blocked' | null;
    recovery: 'open' | 'workaround' | 'exception' | 'verified';
    evidence: readonly string[];
    day: string;
  }>;

type ReviewState = Readonly<{
  baseline: string;
  head: string;
  revision: string;
  reviewer: string;
  day: string;
  evidence: readonly string[];
  customerVerified: boolean;
}>;

/** Evaluate a stored pending report against locked, freshly authorized source revisions.
 * Scope and reviewer come from trusted records. No client-supplied verification flags. */
export function reviewReport(
  grant: DeliveryGrant | null,
  report: Submission,
  state: ReviewState,
  now: number,
) {
  if (
    !authorizeDelivery(
      grant,
      { ...report, actor: state.reviewer, action: 'review', audience: 'delivery' },
      now,
    ) ||
    !validId(report.author) ||
    report.author.toLowerCase() === state.reviewer.toLowerCase()
  )
    return { status: 'unavailable' } as const;
  if (
    ![report.head, report.baseline, report.revision].every(validId) ||
    report.baseline !== state.baseline ||
    report.revision !== state.revision ||
    report.head !== state.head
  )
    return { status: 'conflict' } as const;
  const resolved = report.recovery === 'verified';
  const current = new Set(state.evidence);
  if (
    !calendarDay(report.day) ||
    !calendarDay(state.day) ||
    report.day > state.day ||
    !['open', 'workaround', 'exception', 'verified'].includes(report.recovery) ||
    (report.health !== null && !['On Track', 'At Risk', 'Blocked'].includes(report.health)) ||
    !report.evidence.length ||
    new Set(report.evidence).size !== report.evidence.length ||
    report.evidence.some((id) => !validId(id) || !current.has(id)) ||
    (resolved && state.customerVerified !== true)
  )
    return { status: 'missing-proof' } as const;
  return { status: 'approve', resolved } as const;
}
