import { createHash } from 'node:crypto';
import type { Client } from 'pg';

type Operation =
  | { action: 'start'; canonicalRequest: string }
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
    const digest =
      operation.action === 'start'
        ? createHash('sha256').update(operation.canonicalRequest).digest()
        : null;
    const { rows } = await client.query<{ outcome: Outcome; generation: number | null }>(
      'SELECT outcome,generation FROM turi_run.transition($1,$2,$3,$4,$5,$6)',
      [
        capability,
        chat,
        turn,
        operation.action,
        digest,
        'expected' in operation ? operation.expected : null,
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
