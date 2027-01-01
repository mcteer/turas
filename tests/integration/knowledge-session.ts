import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import type { Writer } from '../../src/server/data-command.ts';
import { shape } from '../../src/server/data-policy.ts';
import { intake, postgresIntake } from '../../src/server/knowledge-context.ts';
import { parseKnowledge } from '../../src/server/knowledge-contract.ts';
import { lookupPractice } from '../../src/server/knowledge-delivery.ts';
import type { KnowledgeGrant } from '../../src/server/knowledge-policy.ts';
import { reviewKnowledge } from '../../src/server/knowledge-review.ts';
import { parseRun } from '../../src/server/run-session.ts';
import { tenants } from './data-fixtures.ts';
import { type KnowledgeTurn, knowledgeTurn } from './knowledge-turn.ts';
import { broadTrial, trialExpansion } from './research-turn.ts';
import { requireCondition as ensure } from './run.ts';

export type Procurement = {
  pair: import('./data-fixtures.ts').Pair;
  read: (
    grant: KnowledgeGrant,
    signal: AbortSignal,
  ) => Promise<import('../../src/view/contracts.ts').Profile | null>;
};

/** A short rollback-only UI fixture with a supervisor-selected reviewer.
 * No browser credentials, run identifiers or client-selected identities. */
export async function managementSession(
  client: Client,
  reviewer: string,
  contributor: string,
  expires: number,
  work: (manager: KnowledgeTurn, author: KnowledgeTurn) => Promise<void>,
  procurement: Procurement,
) {
  const t = tenants[0];
  await client.query('BEGIN');
  let closed = false;
  try {
    let tail: Promise<unknown> = Promise.resolve();
    const write: Writer = (body) => {
      const result = tail.then(async () => {
        if (closed) throw Error('expired browser session');
        await client.query('SAVEPOINT view_command');
        try {
          const value = await body(client);
          await client.query('RELEASE SAVEPOINT view_command');
          return value;
        } catch (error) {
          await client.query('ROLLBACK TO SAVEPOINT view_command');
          throw error;
        }
      });
      tail = result.catch(() => undefined);
      return result;
    };
    const session = (token: string, manager: boolean) => {
      const grant: KnowledgeGrant = {
        ...(manager ? t.secondAdmin : t.user),
        subject: t.alder,
        policy: 1,
        access: 1,
        expires,
        permissions: manager
          ? ['list', 'inspect', 'contribute', 'decide', 'receipt']
          : ['contribute', 'receipt', 'search'],
        audiences: ['delivery', 'internal', 'shared'],
      };
      const submit = intake(grant, Date.now, postgresIntake(write, token, grant));
      const service = knowledgeTurn(
        submit,
        manager ? { subject: t.alder, read: reviewKnowledge(write, token, grant) } : undefined,
      );
      if (manager) return service;
      const used = new Map<string, { key: string; observed: string }>();
      const user: KnowledgeTurn = async (raw, signal) => {
        const input = parseRun(raw);
        if (input?.action !== 'start') return service(raw, signal);
        if (input.attachments || input.hint || signal.aborted || closed) return null;
        const blocked = { status: 'blocked' } as const;
        const interrupted = input.text === 'Recheck Alder Procurement after interruption.';
        const broad = input.text === 'Research Alder’s relationship with Vercel.';
        if (broad || interrupted || input.text === 'Evaluate Alder Procurement expansion.') {
          const cmd = parseKnowledge({
            version: 1,
            subject: grant.subject,
            action: 'search',
            query: 'Procurement',
            keys: [],
          });
          if (cmd?.action !== 'search') return blocked;
          const current = () => !closed && !signal.aborted && Date.now() < grant.expires;
          const read = async () => {
            const rows = await write((client) => lookupPractice(client, token, grant, cmd, signal));
            return rows?.some(
              (row) => row.text === 'Verify the approver before the Procurement rehearsal.',
            )
              ? JSON.stringify(rows)
              : null;
          };
          const { actor, workspace, principal, role, subject, policy, access } = grant;
          const identity = { actor, workspace, principal, role, subject, policy, access };
          if (broad) {
            const pinned = await read();
            if (!pinned || !current())
              return { status: 'complete', general: 'Current support required.' };
            const result = await broadTrial(current, false, identity).request('primary');
            if (!result || (await read()) !== pinned || !current()) return blocked;
            return { status: 'complete', general: result };
          }
          const { pair } = procurement;
          const trial = await trialExpansion(read, current, interrupted, {
            identity: {
              ...identity,
              turn: input.turn,
              workload: pair.workloadId,
              revision: pair.workloadRevisionId,
              projection: pair.scopeRevisionId,
              investigation: randomUUID(),
            },
            team: pair.teamId,
            signal,
            profile: () => procurement.read(grant, signal),
          });
          if (!current()) return blocked;
          return {
            status: 'complete',
            general:
              trial ?? (interrupted ? 'Risk check incomplete.' : 'Current support required.'),
          };
        }
        const find = /^Find approved Alder context for (.{1,500})$/u.exec(input.text);
        if (find) {
          const cmd = parseKnowledge({
            version: 1,
            subject: grant.subject,
            action: 'search',
            query: find[1],
            keys: [],
          });
          if (cmd?.action !== 'search') return blocked;
          const rows = await write((client) => lookupPractice(client, token, grant, cmd, signal));
          if (signal.aborted) return blocked;
          return {
            status: 'complete',
            general: rows
              ? rows
                  .map((r) => {
                    const scope = 'scope' in r && r.scope === 'shared' ? 'Shared' : 'Alder';
                    return `${scope} · Reviewed ${r.checked.slice(0, 10)} · ${r.text}`;
                  })
                  .join('\n') + '\nKeyword results only. Semantic search is unavailable.'
              : 'No current approved context.',
          };
        }
        const add = /^Submit Alder context: (.+)$/u.exec(input.text);
        if (!add) return null;
        const prior = used.get(input.turn);
        if (!prior && used.size >= 128) return blocked;
        const intent = prior ?? { key: randomUUID(), observed: new Date().toISOString() };
        used.set(input.turn, intent);
        const result = await submit({
          version: 1,
          subject: grant.subject,
          action: 'contribute',
          ...intent,
          audience: 'delivery',
          category: 'Process',
          text: add[1],
        });
        return !signal.aborted && result.status === 'partial'
          ? { status: 'complete', general: 'Submitted for review.' }
          : blocked;
      };
      return user;
    };
    const user = session(contributor, false);
    for (const text of [
      'Check the rollback procedure.',
      'Verify the approver before the Procurement rehearsal.',
    ]) {
      const signal = AbortSignal.timeout(5000);
      const intent = await user({ version: 3, action: 'intent', subject: t.alder }, signal);
      ensure(intent && 'key' in intent);
      const response = await user(
        {
          version: 3,
          action: 'knowledge',
          request: {
            version: 1,
            action: 'contribute',
            key: intent.key,
            subject: t.alder,
            category: 'Process',
            text,
            audience: 'delivery',
            observed: '2026-03-01T00:00:00.000Z',
          },
        },
        signal,
      );
      ensure(response && 'status' in response && response.status === 'partial');
    }
    const manager = session(reviewer, true);
    await work(async (raw, signal) => {
      if (closed) return null;
      if (shape(raw, ['version', 'action']) && raw.version === 3 && raw.action === 'finish') {
        closed = true;
        await tail;
        await client.query('ROLLBACK');
        return { status: 'blocked' };
      }
      // Display only the synthetic contributor's label. Keep immutable
      // principal identifiers on the service side of this view.
      const cmd =
        shape(raw, ['version', 'action', 'request']) &&
        raw.version === 3 &&
        raw.action === 'knowledge'
          ? parseKnowledge(raw.request)
          : null;
      if (cmd?.action === 'list' && cmd.filters.author) {
        const name = cmd.filters.author.trim().toLowerCase();
        const author = 'synthetic user'.includes(name) ? t.user.principal : 'unknown';
        raw = {
          version: 3,
          action: 'knowledge',
          request: { ...cmd, filters: { ...cmd.filters, author } },
        };
      }
      const result = await manager(raw, signal);
      if (result && 'author' in result)
        return {
          ...result,
          author: result.author === t.user.principal ? 'Synthetic user' : 'Contributor',
        };
      return result;
    }, user);
    await tail;
  } finally {
    if (!closed) await client.query('ROLLBACK');
  }
}
