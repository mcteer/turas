import { isDeepStrictEqual } from 'node:util';
import type { Writer } from '../server/data-command.ts';
import { instant, shape, validateEnvelope, validId } from '../server/data-policy.ts';
import { createRunHandle } from '../server/operation.ts';
import { runWorker } from './main.ts';

const subjects = {
  'access.changed': 'assignment',
  'record.changed': 'record',
  'scope.changed': 'scope',
  'evidence.proposed': 'evidence',
  'evidence.admitted': 'evidence',
  'evidence.disputed': 'evidence',
  'evidence.withdrawn': 'evidence',
  'evidence.expired': 'evidence',
  'evidence.conflicted': 'evidence',
  'assessment.issued': 'assessment',
  'requirement.accepted': 'assessment',
  'requirement.disputed': 'assessment',
} as const;
export type CustomerEventV1 = Readonly<{
  version: 1;
  eventId: string;
  workspaceId: string;
  customerId: string;
  subjectKind: (typeof subjects)[keyof typeof subjects];
  aggregateId: string;
  aggregateRevision: number;
  position: number;
  type: keyof typeof subjects;
  occurredAt: string;
  operationId: string;
}>;
export type Recipient = 'posture-refresh' | 'draft-refresh';
export type Lease = { event: CustomerEventV1; recipient: Recipient; lease: string; until: number };
/** Compare with stored only when it came from an independent outbox read. */
export function validEvent(value: unknown, stored?: unknown): value is CustomerEventV1 {
  if (
    !validateEnvelope(value) ||
    !shape(value, [
      'version',
      'eventId',
      'workspaceId',
      'customerId',
      'subjectKind',
      'aggregateId',
      'aggregateRevision',
      'position',
      'type',
      'occurredAt',
      'operationId',
    ])
  )
    return false;
  return (
    value.version === 1 &&
    [
      value.eventId,
      value.workspaceId,
      value.customerId,
      value.aggregateId,
      value.operationId,
    ].every(validId) &&
    [value.aggregateRevision, value.position].every(
      (n) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0,
    ) &&
    instant(value.occurredAt) &&
    typeof value.type === 'string' &&
    Object.hasOwn(subjects, value.type) &&
    value.subjectKind === subjects[value.type as keyof typeof subjects] &&
    (stored === undefined || isDeepStrictEqual(value, stored))
  );
}
export type Fence = {
  position: number;
  cursor: number;
  lease: string;
  currentLease: string | null;
  until: number;
  now: number;
  received: boolean;
  authority: 'current' | 'unknown' | 'changed';
};
export function deliveryDecision(f: Fence) {
  if (f.received || f.position <= f.cursor) return 'duplicate';
  if (!validId(f.lease) || f.lease !== f.currentLease || !(f.now < f.until)) return 'fenced';
  if (f.authority === 'unknown') return 'pause';
  if (f.position !== f.cursor + 1) return 'repair';
  return f.authority === 'current' ? 'apply' : 'suppress';
}

function claimBatch(
  writer: Writer,
  recipient: Recipient,
  deadline: number,
  limit: number,
  recovery: boolean,
) {
  if (
    !['posture-refresh', 'draft-refresh'].includes(recipient) ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 10 ||
    !Number.isSafeInteger(deadline) ||
    deadline <= Date.now()
  )
    throw Error('invalid lease');
  return writer(async (client) => {
    const sql = recovery
      ? 'SELECT * FROM customer_data.recover_uncertain($1,$2,$3)'
      : 'SELECT * FROM customer_data.lease_due($1,$2,$3)';
    const result = await client.query<Lease>(sql, [
      recipient,
      new Date(Math.min(deadline, Date.now() + 30000)),
      limit,
    ]);
    return result.rows;
  });
}

export async function leaseDue(writer: Writer, recipient: Recipient, deadline: number, limit = 10) {
  return claimBatch(writer, recipient, deadline, limit, false);
}

/** Rotate expired dispatch fences without consuming an attempt. These claims
 * permit reconciliation only; the database must confirm absence before send. */
export async function recoverUncertain(
  writer: Writer,
  recipient: Recipient,
  deadline: number,
  limit = 10,
) {
  return claimBatch(writer, recipient, deadline, limit, true);
}

export async function deliverLocal(writer: Writer, lease: Lease, shutdown?: AbortSignal) {
  const { event, recipient, lease: token } = structuredClone(lease);
  if (
    !validEvent(event) ||
    !validId(token) ||
    !['posture-refresh', 'draft-refresh'].includes(recipient)
  )
    return 'refused';
  // The lease is not an independent event source. apply_delivery compares the
  // payload with the stored outbox envelope under the database transaction.
  let pending: Promise<string> | undefined;
  const attempt = await runWorker(
    createRunHandle(async (signal) => {
      pending = writer(
        async (client) => {
          signal.throwIfAborted();
          const { rows } = await client.query(
            `SELECT customer_data.apply_delivery($1,$2,$3,$4,$5) AS result`,
            [event.workspaceId, event.eventId, recipient, token, event],
          );
          signal.throwIfAborted();
          return rows[0].result as string;
        },
        () => signal.throwIfAborted(),
      );
      await pending;
    }),
    shutdown,
  );
  const settled = await pending?.catch(() => 'incomplete');
  return attempt.status === 'completed' && settled ? settled : 'incomplete';
}

/** Leases come from the owner log, not the incoming message. A missing position
 * pauses this recipient only. Each repair re-enters the same fenced write. */
export async function deliverOrdered(
  writer: Writer,
  requested: Lease,
  history: readonly Lease[],
  signal?: AbortSignal,
) {
  const first = await deliverLocal(writer, requested, signal);
  if (first !== 'repair') return first;
  const e = requested.event;
  const earlier = history
    .filter(
      ({ event: x, recipient }) =>
        recipient === requested.recipient &&
        x.workspaceId === e.workspaceId &&
        x.customerId === e.customerId &&
        x.aggregateId === e.aggregateId &&
        x.subjectKind === e.subjectKind &&
        x.position < e.position,
    )
    .sort((a, b) => a.event.position - b.event.position);
  if (!earlier.length) return 'pause';
  for (const lease of earlier) {
    const result = await deliverLocal(writer, lease, signal);
    if (!['applied', 'suppressed', 'duplicate'].includes(result)) return 'pause';
  }
  const final = await deliverLocal(writer, requested, signal);
  return final === 'repair' ? 'pause' : final;
}

export function destinationDecision(
  receipt: 'confirmed' | 'absent' | 'unknown',
  eligible: boolean,
  attempt: number,
) {
  if (receipt === 'confirmed') return 'settle';
  if (receipt !== 'absent') return 'pause';
  if (!eligible) return 'suppress';
  return attempt >= 3 ? 'blocked' : 'retry';
}

/** Separate commits for intent, simulated handoff and destination reconciliation.
 * An unavailable receipt provider cannot authorize another attempt. */
export async function destinationStep(
  writer: Writer,
  lease: Lease,
  step: 'prepare' | 'send' | 'reconcile' | 'unknown',
) {
  if (step === 'unknown') return 'pause';
  const { event, recipient, lease: token } = structuredClone(lease);
  if (
    !validEvent(event) ||
    !validId(token) ||
    !['posture-refresh', 'draft-refresh'].includes(recipient)
  )
    return 'refused';
  // destination performs the same stored-envelope comparison before effects.
  return writer(async (client) => {
    const { rows } = await client.query(
      'SELECT customer_data.destination($1,$2,$3,$4,$5,$6) AS outcome',
      [event.workspaceId, event.eventId, recipient, token, step, event],
    );
    return rows[0].outcome as string;
  });
}
