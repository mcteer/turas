import { instant, validId } from './data-policy.ts';
import { independentHandoff } from './data-records.ts';

type Exception = {
  authority: string;
  scope: string;
  residual: string;
  expires: string;
  blocking: boolean;
};
type Readiness = {
  operator: Parameters<typeof independentHandoff>[1];
  // Resolve both stable relationship IDs and their active revisions under lock.
  deliveryMode: 'customer-led' | 'partner-assisted' | 'co-built';
  deliveryLead: string;
  leadIdentity: string;
  operatorIdentity: string;
  team: string;
  scope: string;
  test: string;
  baseline: string;
  acceptedBaseline: string;
  runbook: string | null;
  support: string | null;
  accessVerified: boolean;
  evidence: string | null;
  controlsVerified: boolean;
  track: 'engineering' | 'business';
  // Resolved from the same authorized observation as the operator's exercise.
  drill: {
    source: string;
    repeatedChange: boolean;
    interruption: boolean;
    denial: boolean;
    restored: boolean;
    assistance: number;
    rollback?: boolean;
    reconciliation?: boolean;
    manualFallback?: boolean;
  } | null;
  risksReviewed: boolean;
  operatorAcknowledged: boolean;
  owner: string | null;
  exceptions: readonly Exception[];
  asOf: string;
};

/** Use only independently resolved current facts. No gap means eligible for review, never automatic acceptance. */
export function handoffGap(exercise: unknown, f: Readiness) {
  if (!validId(f.baseline) || f.baseline !== f.acceptedBaseline || !validId(f.scope))
    return 'accepted baseline';
  const at = Date.parse(f.asOf);
  const { operator } = f;
  if (
    !instant(f.asOf) ||
    !instant(operator.validFrom) ||
    Date.parse(operator.validFrom) > at ||
    (operator.validTo !== null &&
      (!instant(operator.validTo) || Date.parse(operator.validTo) <= at))
  )
    return 'current operator';
  if (!validId(f.runbook)) return 'runbook';
  if (!validId(f.support)) return 'support path';
  if (f.accessVerified !== true || f.controlsVerified !== true) return 'operating access';
  if (f.risksReviewed !== true) return 'known risks';
  if (!independentHandoff(exercise, operator, f.team)) return 'independent demonstration';
  const record = exercise as {
    deliveryMode: string;
    deliveryLeadId: string;
    scopeRevisionId: string;
    acceptanceTest: string;
    exercisedAt: string;
    deliveryState: string;
    exerciseKind: string;
    acceptedAt: string | null;
    acceptedBy: string | null;
    proof: { evidenceRevisionId: string } | null;
  };
  if (
    record.deliveryMode !== f.deliveryMode ||
    record.deliveryLeadId !== f.deliveryLead ||
    !validId(f.leadIdentity) ||
    !validId(f.operatorIdentity) ||
    (f.deliveryMode !== 'customer-led' &&
      (f.leadIdentity.toLowerCase() === f.operatorIdentity.toLowerCase() ||
        f.deliveryLead.toLowerCase() === operator.revisionId.toLowerCase())) ||
    record.deliveryState !== 'complete' ||
    record.exerciseKind !== 'recovery' ||
    record.acceptedBy !== operator.revisionId ||
    !record.acceptedAt ||
    Date.parse(record.acceptedAt) < Date.parse(record.exercisedAt) ||
    Date.parse(record.acceptedAt) > at ||
    record.scopeRevisionId !== f.scope ||
    record.acceptanceTest !== f.test ||
    Date.parse(record.exercisedAt) > at
  )
    return 'independent demonstration';
  if (!validId(f.evidence) || record.proof?.evidenceRevisionId !== f.evidence)
    return 'current evidence';
  const drill = f.drill;
  if (
    !drill ||
    drill.source !== f.evidence ||
    drill.assistance !== 0 ||
    drill.repeatedChange !== true ||
    drill.interruption !== true ||
    drill.denial !== true ||
    drill.restored !== true ||
    (f.track === 'engineering'
      ? drill.rollback !== true
      : f.track !== 'business' || drill.manualFallback !== true || drill.reconciliation !== true)
  )
    return 'recovery drill';
  if (
    f.exceptions.some(
      (e) =>
        e.blocking !== false ||
        !validId(e.authority) ||
        e.scope !== f.scope ||
        !e.residual.trim() ||
        !instant(e.expires) ||
        Date.parse(e.expires) <= at,
    )
  )
    return 'exception';
  if (f.operatorAcknowledged !== true) return 'receiver acknowledgement';
  if (!validId(f.owner)) return 'follow-up owner';
  return null;
}

import { createHash, randomUUID } from 'node:crypto';
import { authorizeDelivery, type DeliveryGrant, type DeliveryRequest } from './delivery-policy.ts';
import { reviewDates } from './delivery-windows.ts';

type HandoffState = Omit<DeliveryRequest, 'actor' | 'action' | 'audience'> & {
  head: string;
  stage: 'proposed' | 'demonstrated' | 'accepted' | 'transferred';
  operator: string;
  deliveryMode: Readiness['deliveryMode'];
  deliveryLead: string;
  // Relationship revisions identify the operator. These membership IDs
  // independently bind who may acknowledge and transfer the workload.
  recorder: string;
  receiver: string;
  reviewer: string;
  transferLead: string;
  acceptedBy: string | null;
  scope: string;
  team: string;
  acceptanceTest: string;
  track: Readiness['track'];
  baseline: string;
  zone: string;
  proof: string | null;
  demonstrator: string | null;
  verifier: string | null;
};
type Transition = 'demonstrate' | 'verify' | 'accept' | 'transfer';

/** Compute the next record under the repository lock. The caller must persist
 * its new head, receipt and both due dates in the same transaction. */
export function advanceHandoff(
  grant: DeliveryGrant | null,
  current: HandoffState,
  action: Transition,
  expected: string,
  exercise: unknown,
  facts: Readiness,
  now: number,
  key: string,
) {
  if (
    !validId(key) ||
    !grant?.assigned ||
    !instant(facts.asOf) ||
    Date.parse(facts.asOf) > now ||
    !validId(current.recorder) ||
    !authorizeDelivery(grant, { ...current, actor: grant.actor, action, audience: 'delivery' }, now)
  )
    return { status: 'unavailable' } as const;
  if (
    !validId(expected) ||
    current.head !== expected ||
    !validId(current.receiver) ||
    !validId(current.reviewer) ||
    !validId(current.transferLead) ||
    facts.deliveryMode !== current.deliveryMode ||
    facts.deliveryLead !== current.deliveryLead ||
    facts.track !== current.track ||
    facts.scope !== current.scope ||
    facts.team !== current.team ||
    facts.test !== current.acceptanceTest ||
    (action === 'transfer' && current.acceptedBy !== current.receiver) ||
    facts.baseline !== current.baseline ||
    current.operator !== facts.operator.revisionId
  )
    return { status: 'conflict' } as const;
  // A verifier cannot record or accept their own demonstration, even
  // if one membership has been assigned multiple duties.
  const roles = [current.recorder, current.reviewer, current.receiver];
  if (new Set(roles.map((id) => id.toLowerCase())).size !== roles.length)
    return { status: 'unavailable' } as const;
  if (
    (current.stage === 'proposed' &&
      (current.proof !== null || current.demonstrator !== null || current.verifier !== null)) ||
    ((current.stage === 'proposed' || current.stage === 'demonstrated') &&
      current.acceptedBy !== null)
  )
    return { status: 'conflict' } as const;
  const next =
    current.stage === 'proposed'
      ? 'demonstrate'
      : current.stage === 'demonstrated'
        ? current.verifier
          ? 'accept'
          : 'verify'
        : current.stage === 'accepted'
          ? 'transfer'
          : null;
  if (action !== next) return { status: 'conflict' } as const;
  if (
    (action === 'demonstrate'
      ? current.recorder !== grant.actor
      : current.demonstrator !== current.recorder) ||
    (action === 'verify' && grant.actor !== current.reviewer) ||
    ((action === 'accept' || action === 'transfer') &&
      (current.verifier !== current.reviewer ||
        current.receiver.toLowerCase() === current.demonstrator?.toLowerCase())) ||
    (action === 'accept' && grant.actor !== current.receiver) ||
    (action === 'transfer' && grant.actor !== current.transferLead)
  )
    return { status: 'unavailable' } as const;
  const gap = handoffGap(exercise, { ...facts, asOf: new Date(now).toISOString() });
  if (gap && !(gap === 'follow-up owner' && action !== 'transfer'))
    return { status: 'gap', gap } as const;
  if (
    action !== 'demonstrate' &&
    (!validId(current.demonstrator) || current.proof !== facts.evidence)
  )
    return { status: 'conflict' } as const;
  if (action === 'verify' && current.demonstrator?.toLowerCase() === grant.actor.toLowerCase())
    return { status: 'unavailable' } as const;
  if (
    (action === 'accept' || action === 'transfer') &&
    (!validId(current.verifier) ||
      current.verifier.toLowerCase() === current.demonstrator?.toLowerCase())
  )
    return { status: 'conflict' } as const;
  const state: HandoffState = { ...current, head: randomUUID() };
  switch (action) {
    case 'demonstrate':
      state.proof = facts.evidence;
      state.demonstrator = grant.actor;
      state.stage = 'demonstrated';
      break;
    case 'verify':
      state.verifier = grant.actor;
      break;
    case 'accept':
      state.acceptedBy = grant.actor;
      state.stage = 'accepted';
      break;
    case 'transfer':
      state.stage = 'transferred';
      break;
  }
  // The next revision is allocated on each read. Confirm the current
  // revision and the exact effect, including a change of local calendar day.
  const dates = action === 'transfer' ? reviewDates(new Date(now).toISOString(), state.zone) : [];
  const command = {
    key,
    expected,
    action,
    dates,
    receiver: current.receiver,
    reviewer: current.reviewer,
    operator: current.operator,
    baseline: current.baseline,
    test: facts.test,
    exercisedAt: (exercise as { exercisedAt: string }).exercisedAt,
    evidence: facts.evidence,
    exceptions: facts.exceptions,
    owner: facts.owner,
    runbook: facts.runbook,
    support: facts.support,
    scope: facts.scope,
    demonstrator: state.demonstrator,
    verifier: state.verifier,
    acceptedBy: state.acceptedBy,
  };
  return {
    status: 'apply',
    command,
    digest: createHash('sha256').update(JSON.stringify(command)).digest('hex'),
    state,
    dates,
  } as const;
}
