import { createHash } from 'node:crypto';
import { shape, validateEnvelope, validId } from './data-policy.ts';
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
    !validId(state.reviewer) ||
    !authorizeDelivery(
      grant,
      {
        workspace: report.workspace,
        customer: report.customer,
        engagement: report.engagement,
        workload: report.workload,
        epoch: report.epoch,
        actor: state.reviewer,
        action: 'review',
        audience: 'delivery',
      },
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

function ids(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= 100 &&
    value.every(validId) &&
    new Set(value.map((v) => v.toLowerCase())).size === value.length
  );
}
function passage(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.isWellFormed() &&
    !value.includes('\0') &&
    !!value.trim() &&
    value.length <= 750
  );
}

/** Only proposals and explicit decisions cross the boundary. Resolve authority and proof under lock. */
export function reportCommand(raw: unknown) {
  if (!validateEnvelope(raw)) return null;
  const fields = ['key', 'expected', 'baseline', 'day', 'evidence', 'action'];
  if (
    !shape(raw, [...fields, 'complete', 'summary', 'health', 'recovery', 'blocker', 'next']) &&
    !shape(raw, [...fields, 'revision', 'decision', 'reason'])
  )
    return null;
  if (
    !validId(raw.key) ||
    !validId(raw.expected) ||
    !validId(raw.baseline) ||
    !calendarDay(raw.day) ||
    !ids(raw.evidence) ||
    !raw.evidence.length
  )
    return null;
  const common = {
    key: raw.key,
    expected: raw.expected,
    baseline: raw.baseline,
    day: raw.day,
    evidence: [...raw.evidence].sort(),
  };
  if (
    raw.action === 'review' &&
    validId(raw.revision) &&
    (raw.decision === 'approve' || raw.decision === 'return') &&
    passage(raw.reason)
  )
    return {
      ...common,
      action: raw.action,
      revision: raw.revision,
      decision: raw.decision,
      reason: raw.reason.trim(),
    } as const;
  if (
    raw.action !== 'submit' ||
    !ids(raw.complete) ||
    !passage(raw.summary) ||
    !passage(raw.next) ||
    !passage(raw.blocker) ||
    (raw.health !== 'Blocked' && raw.health !== 'On Track' && raw.health !== 'At Risk') ||
    (raw.recovery !== 'open' &&
      raw.recovery !== 'verified' &&
      raw.recovery !== 'workaround' &&
      raw.recovery !== 'exception')
  )
    return null;
  return {
    ...common,
    action: raw.action,
    health: raw.health,
    recovery: raw.recovery,
    summary: raw.summary.trim(),
    blocker: raw.blocker.trim(),
    next: raw.next.trim(),
    complete: [...raw.complete].sort(),
  } as const;
}

type LockedReport = ReviewState &
  Readonly<{
    scope: Omit<DeliveryRequest, 'action' | 'audience'>;
    start: string;
    objectives: readonly string[];
    pending: Submission | null;
    prior: { key: string; digest: string; effect: string } | null | undefined;
  }>;

/** Consume only a service-resolved grant for this locked engagement and audience. */
export function decideReport(
  grant: DeliveryGrant | null,
  raw: unknown,
  frame: LockedReport,
  now: number,
) {
  const c = reportCommand(raw);
  if (
    !grant ||
    !c ||
    (c.action === 'review' && grant.actor !== frame.reviewer) ||
    !authorizeDelivery(grant, { ...frame.scope, action: c.action, audience: 'delivery' }, now)
  )
    return { status: 'unavailable' } as const;
  if (
    !calendarDay(frame.start) ||
    !calendarDay(frame.day) ||
    c.day < frame.start ||
    c.day > frame.day ||
    !ids(frame.evidence) ||
    c.evidence.some((id) => !frame.evidence.includes(id))
  )
    return { status: 'missing-proof' } as const;
  // A committed write moves the head, but cannot preserve a superseded
  // baseline or revive withdrawn recovery evidence on a lost reply.
  if (frame.baseline !== c.baseline) return { status: 'conflict' } as const;
  if (
    c.action === 'submit' &&
    ((c.recovery === 'verified' && frame.customerVerified !== true) ||
      !ids(frame.objectives) ||
      !frame.objectives.length ||
      c.complete.some((id) => !frame.objectives.includes(id)))
  )
    return { status: 'missing-proof' } as const;
  if (frame.prior === undefined) return { status: 'pending' } as const;
  const { workspace, customer, engagement, workload, actor, epoch } = grant;
  const digest = createHash('sha256')
    .update(
      JSON.stringify([workspace, customer, engagement, workload, actor, epoch, 'delivery', c]),
    )
    .digest('hex');
  if (frame.prior) {
    const { key, effect } = frame.prior;
    if (key !== c.key || frame.prior.digest !== digest || !validId(effect))
      return { status: 'conflict' } as const;
    return { status: 'committed', effect } as const;
  }
  if (frame.head !== c.expected) return { status: 'conflict' } as const;
  if (c.action === 'submit') {
    // A replacement requires a decision on the outstanding report first.
    if (frame.pending !== null) return { status: 'conflict' } as const;
    return { status: 'apply', state: 'pending', digest, command: c } as const;
  }
  const pending = frame.pending;
  if (
    !pending ||
    c.revision !== pending.revision ||
    c.day < pending.day ||
    c.evidence.length !== pending.evidence.length ||
    c.evidence.some((id) => !pending.evidence.includes(id))
  )
    return { status: 'conflict' } as const;
  const result = reviewReport(grant, pending, frame, now);
  if (result.status === 'unavailable' || result.status === 'conflict') return result;
  if (c.decision === 'approve' && result.status !== 'approve') return result;
  return {
    status: 'apply',
    state: c.decision === 'approve' ? 'approved' : 'returned',
    digest,
    command: c,
  } as const;
}
