import type { CiApproval, ManagedPlan } from './ci.ts';
import { candidateId, type openRecords, preflightId } from './records.ts';
import { attemptId, dispatchBinding, type Preflight } from './release.ts';

/** Historical request retained for decoding protected records, not execution. */
export type ManagedRequest = {
  /** Historical pre-PR accounting only. Never used as the integration base. */
  priorPreflightBase?: string;
  approved: CiApproval | (Preflight & { invocationId: string });
  operation: string;
  plan: ManagedPlan;
  challenge: string;
  requestedAt: number;
};

/** Active review grants bind project scope and an independent evidence reference only. */
export type NativeRequest = Omit<ManagedRequest, 'plan'> & {
  plan: Pick<ManagedPlan, 'reference' | 'projectId'>;
};

/** First push retains the original per-head ceiling. A separately approved
 * repeat is limited to one exact provider invocation and attempt. */
export function managedAttemptBudget(approved: ManagedRequest['approved']) {
  const id = attemptId(approved);
  return {
    unit: 'attempts' as const,
    limit: 1,
    scope: approved.attempt === 1 ? `managed.${approved.candidate.head}` : `managed.retry.${id}`,
  };
}
/** The previous provider attempt must have both a terminal settlement and
 * a confirmed managed receipt. A replayed push cannot stand in for either. */
export function priorManagedSettled(
  approved: ManagedRequest['approved'],
  records: ReturnType<typeof openRecords>,
  priorPreflightBase?: string,
) {
  if (approved.attempt === 1) return priorPreflightBase === undefined;
  if (!('pr' in approved.candidate)) return false;
  const prior = { ...approved, attempt: approved.attempt - 1 };
  let bindings = managedBindings(prior);
  if (priorPreflightBase !== undefined) {
    // Only the original preflight could predate the PR comparison. Match its
    // precise ledger binding, never an alternative PR or a different tree.
    if (
      approved.attempt !== 2 ||
      typeof priorPreflightBase !== 'string' ||
      !/^[a-f0-9]{40}$/.test(priorPreflightBase) ||
      priorPreflightBase === approved.candidate.base
    )
      return false;
    const { pr: _, ...first } = approved.candidate;
    bindings = managedBindings({ ...prior, candidate: { ...first, base: priorPreflightBase } });
  }
  return records.settledNative(managedAttemptBudget(prior).scope, bindings, attemptId(prior));
}
/** Direct binding first, then the permitted first-push reservation, if any. */
function managedBindings(approved: ManagedRequest['approved']) {
  const { invocationId: _, candidate, ...pin } = approved;
  const bindings: string[] = [];
  if ('pr' in candidate)
    bindings.push(dispatchBinding({ ...approved, candidate }, candidateId(candidate)));
  if (approved.attempt === 1) {
    const { pr: __, ...first } = 'pr' in candidate ? candidate : { ...candidate, pr: undefined };
    bindings.push(dispatchBinding({ ...pin, candidate: first }, preflightId(first)));
  }
  return bindings;
}
