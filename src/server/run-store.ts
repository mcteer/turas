import { createHash } from 'node:crypto';
import type { Client } from 'pg';

import { validId } from './data-policy.ts';

type Subject = { id: string; revision: string };
type Operation =
  | { action: 'start'; canonicalRequest: string; subject?: Subject }
  | { action: 'status' }
  | { action: 'interrupt' | 'resume' | 'cancel' | 'finish' | 'fail'; expected: number };

const outcomes = [
  'started',
  'active',
  'interrupted',
  'resumed',
  'cancelled',
  'finished',
  'failed',
  'expired',
  'replay',
  'busy',
  'conflict',
  'stale',
] as const;
type Outcome = (typeof outcomes)[number];

/** Bind only inside the supervised server. No browser-supplied digest or identity. */
export function turnStore(client: Client, capability: string) {
  return async (chat: string, turn: string, operation: Operation) => {
    const subject = operation.action === 'start' ? operation.subject : undefined;
    const digest =
      operation.action === 'start'
        ? createHash('sha256').update(operation.canonicalRequest).digest()
        : null;
    const { rows } = await client.query<{ outcome: Outcome; generation: number | null }>(
      'SELECT outcome,generation FROM turi_run.transition($1,$2,$3,$4,$5,$6,$7,$8)',
      [
        capability,
        chat,
        turn,
        operation.action,
        digest,
        'expected' in operation ? operation.expected : null,
        subject?.id ?? null,
        subject?.revision ?? null,
      ],
    );
    if (!rows.length) return { outcome: 'unavailable' as const, generation: null };
    const { outcome, generation } = rows[0];
    if (
      rows.length !== 1 ||
      !outcomes.includes(outcome) ||
      (['busy', 'stale', 'conflict'].includes(outcome)
        ? generation !== null
        : generation === null || !Number.isSafeInteger(generation) || generation < 1)
    )
      throw Error('invalid turn result');
    return { outcome, generation };
  };
}

/** Private history only. Resolve each handle under the current grant before
 * exposing even the existence of an entry to a browser or model. */
export async function turnHistory(
  client: Client,
  capability: string,
  chat: string,
  cursor?: string,
) {
  if (!validId(chat) || (cursor !== undefined && !validId(cursor))) return null;
  const { rows } = await client.query<{
    turn_id: string;
    state: string;
    generation: number;
    subject_id: string | null;
    subject_revision: string | null;
    next_page: string | null;
  }>('SELECT * FROM turi_run.history($1,$2,$3)', [capability, chat, cursor ?? null]);
  if (!rows.length) return null;
  const next = rows[0].next_page;
  if (
    rows.length > 20 ||
    (next !== null && (!validId(next) || next === cursor || rows.length !== 20)) ||
    new Set(rows.map((r) => r.turn_id)).size !== rows.length
  )
    throw Error('invalid history page');
  const entries = rows.map((row) => {
    if (
      !validId(row.turn_id) ||
      !['active', 'interrupted', 'cancelled', 'finished', 'failed', 'expired'].includes(
        row.state,
      ) ||
      !Number.isSafeInteger(row.generation) ||
      row.generation < 1 ||
      row.next_page !== next
    )
      throw Error('invalid history state');
    let subject: Subject | null = null;
    if (row.subject_id !== null || row.subject_revision !== null) {
      if (!validId(row.subject_id) || !validId(row.subject_revision))
        throw Error('invalid history reference');
      subject = { id: row.subject_id, revision: row.subject_revision };
    }
    return { turn: row.turn_id, state: row.state, generation: row.generation, subject };
  });
  return { entries, cursor: next };
}
