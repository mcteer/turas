import { randomUUID } from 'node:crypto';
import { shape, validateEnvelope, validId } from '../../src/server/data-policy.ts';
import {
  parseKnowledge,
  type ReceiptReply,
  validKnowledgeReply,
} from '../../src/server/knowledge-contract.ts';
import type { reviewKnowledge } from '../../src/server/knowledge-review.ts';

export type KnowledgeTurn = (
  raw: unknown,
  signal: AbortSignal,
) => Promise<
  | { status: 'complete'; general: string }
  | ReceiptReply
  | { key: string }
  | { subject: string; pending: number }
  | Awaited<ReturnType<ReturnType<typeof reviewKnowledge>>>
  | null
>;
/** Construct once per controlled session. Both Turi and form requests enter
 * this service with the same authority and server-issued operation keys. */
export function knowledgeTurn(
  submit: (raw: unknown, signal: AbortSignal) => Promise<ReceiptReply>,
  manager?: { subject: string; read: ReturnType<typeof reviewKnowledge> },
): KnowledgeTurn {
  const intents = new Map<string, string>();
  const blocked = { status: 'blocked' } as const;
  return async (raw, signal) => {
    if (signal.aborted || !validateEnvelope(raw)) return null;
    if (
      manager &&
      shape(raw, ['version', 'action']) &&
      raw.version === 3 &&
      raw.action === 'context'
    ) {
      const result = await manager.read({
        version: 1,
        subject: manager.subject,
        action: 'list',
        tab: 'pending',
        page: 0,
        filters: {},
      });
      return !signal.aborted && result && 'pending' in result
        ? { subject: manager.subject, pending: result.pending }
        : blocked;
    }
    if (
      shape(raw, ['version', 'action', 'subject']) &&
      raw.version === 3 &&
      raw.action === 'intent' &&
      validId(raw.subject)
    ) {
      if (intents.size >= 128) return blocked;
      const key = randomUUID();
      intents.set(key, raw.subject);
      return { key };
    }
    if (
      !shape(raw, ['version', 'action', 'request']) ||
      raw.version !== 3 ||
      raw.action !== 'knowledge'
    )
      return null;
    const request = parseKnowledge(raw.request);
    if (!request) return null;
    if (
      manager &&
      (request.action === 'list' || request.action === 'inspect' || request.action === 'decide')
    ) {
      if (
        request.subject !== manager.subject ||
        (request.action === 'decide' && intents.get(request.key) !== request.subject)
      )
        return blocked;
      const result = await manager.read(request);
      return !signal.aborted && result && Buffer.byteLength(JSON.stringify(result)) <= 65536
        ? result
        : blocked;
    }
    if (request.action !== 'contribute' && request.action !== 'receipt') return null;
    if (intents.get(request.key) !== request.subject) return blocked;
    const reply = await submit(request, signal);
    return !signal.aborted && validKnowledgeReply(reply) ? reply : blocked;
  };
}

import type { Client } from 'pg';
import { intake, postgresIntake } from '../../src/server/knowledge-context.ts';
import type { KnowledgeGrant } from '../../src/server/knowledge-policy.ts';
import { tenants } from './data-fixtures.ts';
import { knowledgeOracle } from './knowledge-oracle.ts';
import { requireCondition as ensure } from './run.ts';

/** Use real SQL locks, identities and constraints. Roll back the synthetic
 * intake before the original account cleanup and its independent inventory. */
export async function inspectIntake(
  client: Client,
  capability: string,
  role: KnowledgeGrant['role'],
  expires: number,
) {
  const t = tenants[0];
  const actor = role === 'Partner' ? t.assigned : role === 'User' ? t.user : t.admin;
  const grant: KnowledgeGrant = {
    ...actor,
    role,
    subject: t.alder,
    policy: 1,
    access: role === 'Partner' ? 2 : 1,
    expires,
    permissions: ['contribute', 'receipt'],
    audiences: role === 'Partner' ? ['delivery'] : ['internal', 'delivery', 'shared'],
  };
  await client.query('BEGIN');
  try {
    const store = postgresIntake(async (work) => work(client), capability, grant);
    const act = intake(grant, Date.now, store);
    const key = randomUUID();
    const request = {
      version: 1,
      key,
      subject: t.alder,
      action: 'contribute',
      audience: 'delivery',
      category: 'process',
      text: knowledgeOracle.submission.text,
      observed: knowledgeOracle.submission.observed,
    };
    const first = await act(request);
    ensure(first.status === 'partial');
    const again = await act(request);
    ensure(again.status === 'partial' && again.receipt === first.receipt);
    const status = await act({ version: 1, key, subject: t.alder, action: 'receipt' });
    ensure(status.status === 'partial' && status.receipt === first.receipt);
    for (const change of [
      { audience: 'internal' },
      { audience: 'shared', support: randomUUID() },
      { text: 'Other' },
      { subject: t.birch },
      { origin: 'research' },
    ])
      ensure((await act({ ...request, ...change })).status === 'blocked');
    if (role === 'Partner') {
      ensure(
        (await act({ ...request, key: randomUUID(), audience: 'internal' })).status === 'blocked',
      );
      const denied = await client.query('SELECT * FROM knowledge.authority($1,$2)', [
        capability,
        t.birch,
      ]);
      ensure(denied.rowCount === 0);
    }
  } finally {
    await client.query('ROLLBACK');
  }
}
