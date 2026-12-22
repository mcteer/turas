import { createHash, randomInt, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Client } from 'pg';
import {
  authorizedChange as authorized,
  type CommandAuthority,
  instant,
  shape,
  validateEnvelope,
  validId,
} from './data-policy.ts';

export type Change = Readonly<{
  key: string;
  customerId: string;
  targetId: string;
  expectedHead: string | null;
}>;
export type AssignmentCommand = Change &
  Readonly<{
    version: 1;
    action: 'changeAssignment';
    membershipId: string;
    validFrom: string;
    validTo: string | null;
    revoke: boolean;
  }>;
export type Receipt = Readonly<{
  id: string;
  operationId: string;
  effectId: string;
  resultKind: 'assignment';
  resultRevisionId: string;
  decidedAt: string;
}>;
export type PriorCommand = Readonly<{
  workspace: string;
  actor: string;
  command: AssignmentCommand;
  receipt: Receipt;
}>;
/** Null is an explicit creation precondition. Neither a counter nor a missing key can stand for a head. */
export function assignmentCommand(raw: unknown): raw is AssignmentCommand {
  return (
    validateEnvelope(raw) &&
    shape(raw, [
      'version',
      'action',
      'key',
      'customerId',
      'targetId',
      'membershipId',
      'expectedHead',
      'validFrom',
      'validTo',
      'revoke',
    ]) &&
    raw.version === 1 &&
    raw.action === 'changeAssignment' &&
    [raw.key, raw.customerId, raw.targetId, raw.membershipId].every(validId) &&
    typeof raw.revoke === 'boolean' &&
    (validId(raw.expectedHead) || (raw.expectedHead === null && !raw.revoke)) &&
    instant(raw.validFrom) &&
    (raw.validTo === null ||
      (instant(raw.validTo) && Date.parse(raw.validFrom) < Date.parse(raw.validTo)))
  );
}

export function canonicalDecimal(value: string) {
  if (typeof value !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(value)) throw Error('invalid decimal');
  const [whole, fraction = ''] = value.replace(/^-/, '').split('.');
  const digits = whole.replace(/^0+(?=\d)/, '');
  const remainder = fraction.replace(/0+$/, '');
  const sign = value.startsWith('-') && (digits !== '0' || remainder) ? '-' : '';
  return sign + digits + (remainder ? `.${remainder}` : '');
}

export function assignmentDigest(workspace: string, actor: string, c: AssignmentCommand) {
  if (!assignmentCommand(c) || !validId(workspace) || !validId(actor))
    throw Error('invalid command');
  const fields = [
    1,
    workspace.toLowerCase(),
    actor.toLowerCase(),
    c.action,
    c.customerId.toLowerCase(),
    c.targetId.toLowerCase(),
    c.expectedHead?.toLowerCase() ?? null,
    c.membershipId.toLowerCase(),
    new Date(c.validFrom).toISOString(),
    c.validTo === null ? null : new Date(c.validTo).toISOString(),
    c.revoke,
  ];
  return createHash('sha256').update(JSON.stringify(fields), 'utf8').digest('hex');
}
const withheld = { status: 'unavailable' } as const;
function visible(a: CommandAuthority, p: PriorCommand, key: string) {
  return (
    a.history === true &&
    a.actor === p.actor &&
    a.workspace === p.workspace &&
    assignmentCommand(p.command) &&
    p.command.key.toLowerCase() === key.toLowerCase() &&
    authorized(a, p.command.customerId) &&
    p.receipt.effectId.toLowerCase() === p.command.targetId.toLowerCase() &&
    p.receipt.resultKind === 'assignment' &&
    [p.receipt.id, p.receipt.operationId, p.receipt.resultRevisionId].every(validId) &&
    instant(p.receipt.decidedAt)
  );
}
export function committed<K extends string = 'assignment'>(
  r: Omit<Receipt, 'resultKind'> & { resultKind: K },
) {
  const { id, operationId, effectId, resultKind, resultRevisionId, decidedAt } = r;
  return {
    status: 'committed',
    receipt: { id, operationId, effectId, resultKind, resultRevisionId, decidedAt },
  } as const;
}
export function readReceipt(
  raw: unknown,
  a: CommandAuthority,
  p: PriorCommand | null,
  bufferedAccess = a.access,
) {
  if (
    !validateEnvelope(raw) ||
    !shape(raw, ['version', 'action', 'key', 'customerId', 'targetId', 'operation']) ||
    raw.version !== 1 ||
    raw.action !== 'readReceipt' ||
    raw.operation !== 'changeAssignment' ||
    !validId(raw.customerId) ||
    !validId(raw.targetId) ||
    !validId(raw.key) ||
    bufferedAccess !== a.access ||
    !authorized(a, raw.customerId) ||
    !p ||
    !visible(a, p, raw.key) ||
    raw.targetId.toLowerCase() !== p.command.targetId.toLowerCase()
  )
    return withheld;
  return committed(p.receipt);
}
export function decideCommand(
  raw: unknown,
  a: CommandAuthority,
  p: PriorCommand | null,
  head: string | null,
) {
  if (!assignmentCommand(raw)) return { status: 'invalid' } as const;
  if (!authorized(a, raw.customerId)) return withheld;
  if (p) {
    if (!visible(a, p, raw.key)) return withheld;
    if (
      assignmentDigest(a.workspace, a.actor, raw) !==
      assignmentDigest(a.workspace, a.actor, p.command)
    )
      return { status: 'conflict', reason: 'key_reuse' } as const;
    return committed(p.receipt);
  }
  if ((raw.expectedHead?.toLowerCase() ?? null) !== (head?.toLowerCase() ?? null))
    return { status: 'conflict', reason: 'stale' } as const;
  return { status: 'apply' } as const;
}

/** The adapter supplies one checked READ COMMITTED client per callback. A failed
 * commit discards that connection before reconciliation on the writer. */
export type Writer = <T>(work: (client: Client) => Promise<T>, guard?: () => void) => Promise<T>;
export type Issuer = CommandAuthority & Readonly<{ principal: string; expires: number }>;
export type CommandOutcome =
  | 'created'
  | 'replayed'
  | 'stale'
  | 'key_reuse'
  | 'unavailable'
  | 'invalid'
  | 'unknown'
  | 'audit_failed'
  | 'rollback';
export async function executeAssignment(
  writer: Writer,
  a: Issuer,
  raw: unknown,
): Promise<CommandOutcome> {
  if (!assignmentCommand(raw)) return 'invalid';
  const c = structuredClone(raw);
  if (
    !authorized(a, c.customerId) ||
    !a.history ||
    !validId(a.principal) ||
    !Number.isSafeInteger(a.expires) ||
    a.expires <= Date.now()
  )
    return 'unavailable';
  const digest = assignmentDigest(a.workspace, a.actor, c);
  try {
    return await writer(
      async (client) => {
        const { rows } = await client.query(
          `SELECT customer_data.apply_assignment($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) AS created`,
          [
            a.workspace,
            a.actor,
            a.principal,
            a.access,
            c.key,
            c.customerId,
            c.targetId,
            c.membershipId,
            c.expectedHead,
            c.validFrom,
            c.validTo,
            c.revoke,
            digest,
            randomUUID(),
            new Date(a.expires),
          ],
        );
        if (rows.length !== 1 || typeof rows[0].created !== 'boolean')
          throw Error('unconfirmed operation');
        return rows[0].created ? ('created' as const) : ('replayed' as const);
      },
      () => {
        if (Date.now() >= a.expires) throw Error('expired');
      },
    );
  } catch (error) {
    const code = (error as { code?: string })?.code;
    if (code === 'P1001' || code === '23505' || code === '23P01') return 'unavailable';
    if (code === 'P1002') return 'key_reuse';
    if (code === 'P1003') return 'stale';
    if (code === '23514' && (error as { table?: string }).table === 'audit_event')
      return 'audit_failed';
    if (code === '40P01' || code === '40001') return 'rollback';
    // Only a matching durable operation proves an ambiguous commit. Absence
    // is inconclusive until another claim serializes behind this transaction.
    try {
      return await writer(async (client) => {
        const { rows } = await client.query(
          `SELECT o.id FROM customer_data.operation o
          JOIN customer_data.workspace w ON w.id=o.workspace_id
          JOIN customer_data.membership m ON (m.workspace_id,m.id)=(o.workspace_id,o.actor_id)
          JOIN customer_data.receipt r ON (r.workspace_id,r.operation_id,r.id)=(o.workspace_id,o.id,o.receipt_id)
          WHERE o.workspace_id=$1 AND o.key=$2 AND o.actor_id=$3 AND o.customer_id=$4 AND o.target_id=$5
          AND o.input_digest=$6 AND o.status='committed' AND w.state='active' AND w.policy_revision=1
          AND m.role='Admin' AND m.state='active' AND m.principal_id=$7 AND m.access_version=$8`,
          [a.workspace, c.key, a.actor, c.customerId, c.targetId, digest, a.principal, a.access],
        );
        return rows.length === 1 && Date.now() < a.expires
          ? ('replayed' as const)
          : ('unknown' as const);
      });
    } catch {
      return 'unknown';
    }
  }
}

async function denial(
  writer: Writer,
  a: Issuer,
  target: string,
  action: 'readReceipt' | 'changeAssignment',
  reason: 'unavailable' | 'stale' | 'key_reuse',
) {
  if (![a.workspace, a.actor, a.principal, target].every(validId)) return;
  await writer(async (client) => {
    await client.query('SELECT customer_data.record_denial($1,$2,$3,$4,$5,$6)', [
      a.workspace,
      a.actor,
      a.principal,
      target,
      action,
      reason,
    ]);
  });
}

/** Reopen on the writer. Never use a receipt cached with the earlier command. */
export async function deliverReceipt(
  writer: Writer,
  a: Issuer,
  raw: unknown,
  send: (result: ReturnType<typeof committed<'assignment'>> | typeof withheld) => void,
  bufferedAccess = a.access,
) {
  if (
    !validateEnvelope(raw) ||
    !shape(raw, ['version', 'action', 'key', 'customerId', 'targetId', 'operation']) ||
    raw.version !== 1 ||
    raw.action !== 'readReceipt' ||
    raw.operation !== 'changeAssignment' ||
    !validId(raw.customerId) ||
    !validId(raw.targetId) ||
    !validId(raw.key)
  )
    return send(withheld);
  const { customerId, targetId, key } = raw;
  const permitted = () =>
    authorized(a, customerId) &&
    a.history === true &&
    bufferedAccess === a.access &&
    Date.now() < a.expires;
  const sent =
    permitted() &&
    (await writer(async (client) => {
      const rows = await client.query(
        `SELECT id,operation_id AS "operationId",effect_id AS "effectId",result_kind AS "resultKind",
      result_revision_id AS "resultRevisionId",decided_at AS "decidedAt" FROM customer_data.authorized_receipt($1,$2,$3,$4,$5,$6,$7)`,
        [a.workspace, a.actor, a.principal, a.access, key, customerId, targetId],
      );
      if (rows.rowCount !== 1 || !permitted()) return false;
      const r = rows.rows[0];
      send(committed({ ...r, decidedAt: r.decidedAt.toISOString() }));
      return true;
    }));
  if (!sent) {
    await denial(writer, a, targetId, 'readReceipt', 'unavailable');
    send(withheld);
  }
}

/** Consume the committed result only through a new, locked authorization check. */
export async function changeAssignment(
  writer: Writer,
  a: Issuer,
  raw: unknown,
  send: (
    result: ReturnType<typeof committed<'assignment'>> | { status: string; reason?: string },
  ) => void,
) {
  if (!assignmentCommand(raw)) return send({ status: 'invalid' });
  const c = structuredClone(raw);
  const signal = AbortSignal.timeout(30000);
  const outcome = await recoverCommand(c.key, {
    signal,
    expires: a.expires,
    now: Date.now,
    pause: (ms) => delay(ms, undefined, { signal }),
    async attempt(_key, deadline) {
      const result = await executeAssignment(writer, { ...a, expires: deadline }, c);
      return result === 'created' || result === 'replayed' ? 'committed' : result;
    },
    // executeAssignment already reopened the writer. Never infer absence when it could not confirm.
    async reconcile() {
      return 'unknown';
    },
  });
  if (outcome === 'committed')
    return deliverReceipt(
      writer,
      a,
      {
        version: 1,
        action: 'readReceipt',
        operation: c.action,
        key: c.key,
        targetId: c.targetId,
        customerId: c.customerId,
      },
      send,
    );
  if (outcome === 'unavailable' || outcome === 'stale' || outcome === 'key_reuse') {
    await denial(writer, a, c.targetId, c.action, outcome);
    if (outcome === 'unavailable') return send(withheld);
    return writer(async (client) => {
      const check = await client.query(
        'SELECT customer_data.current_issuer($1,$2,$3,$4,$5) AS valid',
        [a.workspace, a.actor, a.principal, a.access, c.customerId],
      );
      if (!check.rows[0]?.valid || !authorized(a, c.customerId) || Date.now() >= a.expires)
        return send(withheld);
      send({ status: 'conflict', reason: outcome });
    });
  }
  send({ status: 'incomplete' });
}

type Attempt =
  | 'committed'
  | 'unknown'
  | 'rollback'
  | 'stale'
  | 'audit_failed'
  | 'key_reuse'
  | 'unavailable'
  | 'invalid';
type RetryControls = {
  signal: AbortSignal;
  expires: number;
  now: () => number;
  pause: (ms: number) => Promise<void>;
  attempt: (key: string, deadline: number) => Promise<Attempt>;
  reconcile: (key: string) => Promise<'absent' | 'committed' | 'unknown' | 'unavailable'>;
};
export async function recoverCommand(key: string, c: RetryControls) {
  const deadline = Math.min(c.expires, c.now() + 30000);
  const stopped = () => c.signal.aborted || !(c.now() < deadline);
  for (let n = 0; n < 3 && !stopped(); n++) {
    const result = await c.attempt(key, deadline);
    if (stopped()) return 'incomplete';
    if (result === 'unknown') {
      const prior = await c.reconcile(key);
      if (stopped() || prior === 'unknown') return 'incomplete';
      if (prior !== 'absent') return prior;
    } else if (result !== 'rollback') return result;
    if (n < 2) {
      try {
        await c.pause(Math.min(Math.max(0, deadline - c.now()), randomInt(1, 1001)));
      } catch (error) {
        if (!c.signal.aborted) throw error;
        return 'incomplete';
      }
    }
  }
  return 'incomplete';
}
