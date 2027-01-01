import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { shape, validateEnvelope, validId } from './data-policy.ts';
import { authorizeDelivery, type DeliveryGrant, type DeliveryRequest } from './delivery-policy.ts';

export function calendarDay(day: unknown): day is string {
  return (
    typeof day === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(day) &&
    Number.isFinite(Date.parse(day)) &&
    new Date(day).toISOString().slice(0, 10) === day
  );
}
function text(value: unknown, limit: number): value is string {
  return (
    typeof value === 'string' &&
    value.length <= limit &&
    !value.includes('\0') &&
    value.isWellFormed()
  );
}

/** Accept only user-editable fields. Both dates come from the engagement calendar. */
export function entryCommand(raw: unknown, start: string, today: string) {
  if (!validateEnvelope(raw)) return null;
  const fields = ['action', 'key', 'expected'];
  if (shape(raw, [...fields, 'text'])) {
    if (
      raw.action !== 'note' ||
      !validId(raw.key) ||
      !validId(raw.expected) ||
      !text(raw.text, 2000) ||
      !raw.text.trim()
    )
      return null;
    return { action: 'note', key: raw.key, expected: raw.expected, text: raw.text.trim() } as const;
  }
  if (
    !shape(raw, [
      ...fields,
      'day',
      'hours',
      'minutes',
      'work',
      'diagnosis',
      'solution',
      'result',
    ]) ||
    raw.action !== 'activity' ||
    !validId(raw.key) ||
    !validId(raw.expected) ||
    !calendarDay(start) ||
    !calendarDay(today) ||
    !calendarDay(raw.day) ||
    raw.day < start ||
    raw.day > today ||
    typeof raw.hours !== 'number' ||
    typeof raw.minutes !== 'number' ||
    !Number.isInteger(raw.hours) ||
    !Number.isInteger(raw.minutes) ||
    raw.hours < 0 ||
    raw.hours > 24 ||
    raw.minutes < 0 ||
    raw.minutes > 59 ||
    !text(raw.work, 750) ||
    !raw.work.trim() ||
    !text(raw.diagnosis, 3000) ||
    !text(raw.solution, 3000) ||
    !text(raw.result, 3000)
  )
    return null;
  const duration = raw.hours * 60 + raw.minutes;
  if (duration < 1 || duration > 1440) return null;
  return {
    action: 'activity',
    key: raw.key,
    expected: raw.expected,
    day: raw.day,
    duration,
    work: raw.work.trim(),
    diagnosis: raw.diagnosis.trim(),
    solution: raw.solution.trim(),
    result: raw.result.trim(),
  } as const;
}

type Entry = NonNullable<ReturnType<typeof entryCommand>>;
type Receipt = { key: string; digest: string; effect: string };
/** Decide under lock. A missing lookup response (undefined) is distinct from verified absence (null). */
export function decideEntry(
  grant: DeliveryGrant | null,
  r: DeliveryRequest,
  now: number,
  c: Entry,
  head: string,
  prior: Receipt | null | undefined,
) {
  if (
    !authorizeDelivery(grant, r, now) ||
    r.action !== c.action ||
    r.audience !== (c.action === 'note' ? 'team' : 'delivery')
  )
    return { status: 'unavailable' } as const;
  if (prior === undefined) return { status: 'pending' } as const;
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        r.workspace,
        r.customer,
        r.engagement,
        r.workload,
        r.actor,
        r.epoch,
        r.audience,
        c,
      ]),
    )
    .digest('hex');
  if (prior !== null) {
    if (prior.key !== c.key || prior.digest !== digest || !validId(prior.effect))
      return { status: 'conflict' } as const;
    return { status: 'committed', effect: prior.effect } as const;
  }
  if (head !== c.expected) return { status: 'conflict' } as const;
  return { status: 'apply', digest } as const;
}

type ReviewBinding = DeliveryRequest & { chat: string };
type ReadyChange = {
  status: 'apply';
  digest: string;
  command: Readonly<{ key: string; expected: string; action: string }>;
};

/** Keep consume in the authenticated session. Only the presentation and an opaque token
 * leave the service. Recompute the decision under the write lock before consuming it.
 * A lost acknowledgement must use receipt reconciliation, never repeat approval. */
export function prepareDeliveryReview(
  grant: DeliveryGrant | null,
  binding: ReviewBinding,
  decision: ReadyChange,
  now: number,
) {
  const { command, digest } = decision;
  if (
    !grant ||
    !authorizeDelivery(grant, binding, now) ||
    !validId(binding.chat) ||
    binding.action === 'read' ||
    !validateEnvelope(command) ||
    !validId(command.key) ||
    !validId(command.expected) ||
    binding.action !== command.action ||
    !/^[a-f0-9]{64}$/.test(digest)
  )
    return null;
  const issued = structuredClone(binding);
  const exact = structuredClone(command);
  const token = randomUUID();
  const expires = Math.min(grant.until, now + 300000);
  let pending = true;
  return {
    preview: {
      token,
      expires,
      customer: issued.customer,
      engagement: issued.engagement,
      workload: issued.workload,
      audience: issued.audience,
      command: structuredClone(exact),
    },
    consume(
      current: DeliveryGrant | null,
      scope: ReviewBinding,
      reply: unknown,
      locked: ReadyChange,
      at: number,
    ) {
      if (
        !pending ||
        !isDeepStrictEqual(issued, scope) ||
        !validateEnvelope(reply) ||
        !shape(reply, ['action', 'token']) ||
        reply.token !== token
      )
        return 'unavailable';
      if (reply.action === 'cancel') {
        pending = false;
        return 'cancelled';
      }
      if (
        reply.action !== 'confirm' ||
        at < now ||
        at >= expires ||
        !authorizeDelivery(current, issued, at) ||
        locked.status !== 'apply' ||
        locked.digest !== digest ||
        !isDeepStrictEqual(locked.command, exact)
      )
        return 'unavailable';
      pending = false;
      return 'confirmed';
    },
  };
}
