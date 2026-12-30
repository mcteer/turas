import { isDeepStrictEqual } from 'node:util';
import type { Writer } from './data-command.ts';
import { type Reviewer, reviewIntent, reviewRequirement } from './data-customer.ts';
import { shape, validateEnvelope, validId } from './data-policy.ts';
import { turnStore } from './run-store.ts';

export type ReviewTurn = { capability: string; chat: string; turn: string; target: string };

/** Caller supplies a trusted, single-transaction writer. Hold the original
 * turn lock through the qualified service's existing atomic commit. */
export function commitReview(write: Writer, ref: ReviewTurn, actor: Reviewer, command: unknown) {
  const canonicalRequest = reviewIntent(actor, command, ref.target);
  if (!canonicalRequest) throw Error('missing review authority');
  return reviewRequirement(
    (work, guard) =>
      write(async (client) => {
        const ask = turnStore(client, ref.capability);
        const same = await ask(ref.chat, ref.turn, { action: 'identify', canonicalRequest });
        if (same.outcome !== 'replay' || same.generation !== 1) throw Error('review mismatch');
        const state = await ask(ref.chat, ref.turn, { action: 'status' });
        if (state.outcome !== 'active') throw Error('review no longer active');
        const value = await work(client);
        const held = await ask(ref.chat, ref.turn, { action: 'interrupt', expected: 1 });
        if (
          held.outcome !== 'interrupted' ||
          reviewIntent(actor, command, ref.target) !== canonicalRequest
        )
          throw Error('review expired');
        return value;
      }, guard),
    actor,
    command,
  );
}

/** An unavailable receipt proves nothing. There is intentionally no write
 * callback on this path. Only a fenced continuation may consume the result. */
export async function reconcileReview(
  target: string,
  current: () => Promise<boolean>,
  lookup: () => Promise<unknown>,
  claim: () => Promise<boolean>,
) {
  if (!validId(target) || !(await current())) return null;
  const value = await lookup();
  if (
    !validateEnvelope(value) ||
    !shape(value, ['status', 'receipt']) ||
    value.status !== 'committed'
  )
    return null;
  const r = value.receipt;
  if (
    !shape(r, ['id', 'operationId', 'effectId', 'resultKind', 'resultRevisionId', 'decidedAt']) ||
    ![r.id, r.operationId, r.resultRevisionId].every(validId) ||
    r.effectId !== target ||
    r.resultKind !== 'assessment' ||
    typeof r.decidedAt !== 'string' ||
    !Number.isFinite(Date.parse(r.decidedAt)) ||
    new Date(r.decidedAt).toISOString() !== r.decidedAt
  )
    return null;
  const saved = structuredClone(r);
  if (!(await current()) || !(await claim()) || !(await current())) return null;
  // Claiming a turn can wait on another transaction. Reopen the original
  // actor- and command-scoped read before handing the receipt to that worker.
  const fresh = await lookup();
  if (
    !validateEnvelope(fresh) ||
    !isDeepStrictEqual(fresh, { status: 'committed', receipt: saved }) ||
    !(await current())
  )
    return null;
  return saved;
}
