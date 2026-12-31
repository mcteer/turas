import { createHash } from 'node:crypto';
import type { Client } from 'pg';
import { shape, validateEnvelope, validId } from './data-policy.ts';
import { handle } from './research-contract.ts';
import { approvedReferences, currentSubject, question, type RunMessage } from './run-session.ts';
import type { Access, directory } from './view-directory.ts';

type Subject = { id: string; revision: string };
type Operation =
  | { action: 'start'; canonicalRequest: string; subject?: Subject }
  | { action: 'identify'; canonicalRequest: string }
  | { action: 'status' }
  | { action: 'interrupt' | 'resume' | 'cancel' | 'finish' | 'fail'; expected: number };

const outcomes = [
  'vacant',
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
      'canonicalRequest' in operation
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
      (['busy', 'stale', 'conflict', 'vacant'].includes(outcome)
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

/** One dedicated connection. Lock and identify before resolving any prior
 * subject. Release the transaction before invoking a tool or model. */
export async function admitTurn(
  client: Client,
  capability: string,
  input: Extract<RunMessage, { action: 'start' }>,
  list: ReturnType<typeof directory>,
  access: Access,
  readReference: Parameters<typeof approvedReferences>[1],
) {
  const { chat, turn, text, hint, attachments = [] } = input;
  const intent = question(text);
  if (!intent || (intent.kind !== 'customer' && attachments.length))
    return { outcome: 'unavailable' } as const;
  const refs = approvedReferences(attachments, readReference, Date.now());
  if (!refs) return { outcome: 'unavailable' } as const;
  const canonicalRequest = JSON.stringify([
    2,
    'Turi',
    'account',
    access.audience,
    access.policy,
    access.access,
    text,
    hint,
    refs,
  ]);
  const ask = turnStore(client, capability);
  async function reserve() {
    const check = await ask(chat, turn, { action: 'identify', canonicalRequest });
    if (check.outcome !== 'vacant') {
      if (check.outcome === 'replay') return ask(chat, turn, { action: 'status' });
      return check;
    }
    if (intent?.kind === 'ambiguous') return { outcome: 'needs_input' } as const;
    let selection: string | undefined;
    let subject: Subject | undefined;
    if (intent?.kind === 'customer') {
      const prior = intent.label
        ? undefined
        : (await turnHistory(client, capability, chat))?.entries[0];
      selection = currentSubject(list, access, intent.label, prior, hint);
      if (selection === 'unavailable' || selection === 'needs_input')
        return { outcome: selection } as const;
      const item = list.resolve(access, selection);
      if (!item) return { outcome: 'unavailable' } as const;
      subject = { id: item.scope.id, revision: item.scope.revisionId };
    }
    const result = await ask(chat, turn, { action: 'start', canonicalRequest, subject });
    if (result.outcome !== 'started') return result;
    return { ...result, outcome: 'started', selection, refs } as const;
  }
  await client.query('BEGIN');
  try {
    const result = await reserve();
    await client.query(result.outcome === 'started' ? 'COMMIT' : 'ROLLBACK');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

/** One generation and step. The database serializes reservations across
 * workers, including after process replacement. Never release an unknown fee. */
export function chargeTurn(
  client: Client,
  capability: string,
  chat: string,
  turn: string,
  generation: number,
  step: string,
) {
  async function apply(
    prices: readonly number[] | null,
    ordinal: number | null,
    amount: number | null,
  ) {
    const { rows } = await client.query<{ accepted: boolean }>(
      'SELECT turi_run.charge($1,$2,$3,$4,$5,$6,$7,$8) AS accepted',
      [capability, chat, turn, generation, step, prices, ordinal, amount],
    );
    return rows.length === 1 && rows[0].accepted === true;
  }
  return {
    reserve(prices: readonly number[]) {
      if (
        !Array.isArray(prices) ||
        prices.length < 1 ||
        prices.length > 2 ||
        !Array.from(prices).every((n) => Number.isSafeInteger(n) && n > 0 && n <= 250000)
      )
        return Promise.resolve(false);
      return apply(prices, null, null);
    },
    settle(ordinal: 1 | 2, amount: number | 'unknown') {
      if (amount !== 'unknown' && (!Number.isSafeInteger(amount) || amount < 0 || amount > 250000))
        return Promise.resolve(false);
      return apply(null, ordinal, amount === 'unknown' ? null : amount);
    },
  };
}

/** One authenticated server operation in the isolated public research class.
 * Commit dispatch before egress. Never dispatch after an ambiguous response. */
export function chargeResearch(
  client: Client,
  capability: string,
  chat: string,
  turn: string,
  generation: number,
  scope: string,
  operation: string,
  provider: 'exa' | 'context' | 'embedding' | 'model',
  ceiling: number,
  key?: string,
  parent?: Readonly<{ operation: string; revision: string; passage: string }>,
  retry?: string,
) {
  async function apply(
    action: 'reserve' | 'dispatch' | 'unknown' | 'settle' | 'transient',
    amount: number | null = null,
    confirmation: Buffer | null = null,
  ) {
    if (
      ![capability, chat, turn, operation].every(validId) ||
      !Number.isSafeInteger(generation) ||
      generation < 1 ||
      generation > 2147483647 ||
      typeof scope !== 'string' ||
      !/^[0-9a-f]{64}$/.test(scope) ||
      !['context', 'embedding', 'model'].includes(provider) ||
      (provider === 'context' && (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key))) ||
      (retry !== undefined && !handle(retry)) ||
      (parent !== undefined &&
        (provider !== 'context' ||
          ![parent.operation, parent.revision, parent.passage].every(handle))) ||
      !Number.isSafeInteger(ceiling) ||
      ceiling < 1 ||
      ceiling > 2000000 ||
      ((action === 'settle' || action === 'transient') &&
        (amount === null || !Number.isSafeInteger(amount) || amount < 0 || amount > ceiling))
    )
      return false;
    const { rows } = await client.query<{ accepted: boolean }>(
      'SELECT turi_run.research_charge($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) AS accepted',
      [
        capability,
        chat,
        turn,
        generation,
        Buffer.from(scope, 'hex'),
        operation,
        provider,
        ceiling,
        action,
        amount,
        confirmation,
        parent?.operation ?? null,
        parent?.revision ?? null,
        parent?.passage ?? null,
        retry ?? null,
        key ? Buffer.from(key, 'hex') : null,
      ],
    );
    return rows.length === 1 && rows[0].accepted === true;
  }
  return {
    transient: (amount: number) => apply('transient', amount),
    reserve: () => apply('reserve'),
    dispatch: () => apply('dispatch'),
    // Only the protected adapter may attest the original passage. Billing
    // reconciliation by itself never supplies evidence, including zero cost.
    confirm(amount: number, source: unknown) {
      if (
        provider !== 'context' ||
        parent !== undefined ||
        !validateEnvelope(source) ||
        !shape(source, ['operation', 'revision', 'passage', 'origin', 'digest']) ||
        source.operation !== operation ||
        !handle(source.operation) ||
        !handle(source.revision) ||
        !handle(source.passage) ||
        !handle(source.origin) ||
        typeof source.digest !== 'string' ||
        !/^[a-f0-9]{64}$/.test(source.digest)
      )
        return Promise.resolve(false);
      const bytes =
        [operation, source.revision, source.passage, source.origin]
          .map((id) => id.replaceAll('-', ''))
          .join('') + source.digest;
      return apply(
        'settle',
        amount,
        createHash('sha256').update(Buffer.from(bytes, 'hex')).digest(),
      );
    },
    settle: (amount: number | 'unknown') =>
      amount === 'unknown' ? apply('unknown') : apply('settle', amount),
  };
}
