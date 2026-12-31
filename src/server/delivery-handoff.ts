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
    proof: { evidenceRevisionId: string } | null;
  };
  if (
    (record.deliveryMode !== 'customer-led' &&
      record.deliveryLeadId.toLowerCase() === operator.revisionId.toLowerCase()) ||
    record.scopeRevisionId !== f.scope ||
    record.acceptanceTest !== f.test ||
    Date.parse(record.exercisedAt) > at
  )
    return 'independent demonstration';
  if (!validId(f.evidence) || record.proof?.evidenceRevisionId !== f.evidence)
    return 'current evidence';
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
