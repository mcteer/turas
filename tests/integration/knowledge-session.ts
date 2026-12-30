import type { Client } from 'pg';
import type { Writer } from '../../src/server/data-command.ts';
import { shape } from '../../src/server/data-policy.ts';
import { intake, postgresIntake } from '../../src/server/knowledge-context.ts';
import type { KnowledgeGrant } from '../../src/server/knowledge-policy.ts';
import { reviewKnowledge } from '../../src/server/knowledge-review.ts';
import { tenants } from './data-fixtures.ts';
import { type KnowledgeTurn, knowledgeTurn } from './knowledge-turn.ts';
import { requireCondition as ensure } from './run.ts';

/** A short rollback-only UI fixture with a supervisor-selected reviewer.
 * No browser credentials, run identifiers or client-selected identities. */
export async function managementSession(
  client: Client,
  reviewer: string,
  contributor: string,
  expires: number,
  work: (manager: KnowledgeTurn, author: KnowledgeTurn) => Promise<void>,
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
          : ['contribute', 'receipt'],
        audiences: ['delivery', 'internal', 'shared'],
      };
      const submit = intake(grant, Date.now, postgresIntake(write, token, grant));
      return knowledgeTurn(
        submit,
        manager ? { subject: t.alder, read: reviewKnowledge(write, token, grant) } : undefined,
      );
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
      return manager(raw, signal);
    }, user);
    await tail;
  } finally {
    if (!closed) await client.query('ROLLBACK');
  }
}
