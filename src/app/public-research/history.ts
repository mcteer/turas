import pg from 'pg';
import { z } from 'zod';
import type { historyAccount } from '../../access';
import {
  deliveryRequest,
  formatResearch,
  type PublicResult,
  type requestFor,
} from '../../view/public-companies.ts';
import { boundedJson, resolveResearch } from './search.ts';

const id = z.uuidv4();
const revision = z.string().regex(/^[0-9]{1,19}$/);
const source = {
  revision,
  organization: z.string().regex(/^[A-Za-z0-9 ]{2,64}$/),
  source: z.string().max(512),
};
export const command = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('open'), id, before: z.number().int().positive().optional() }),
  z.strictObject({
    action: z.literal('ask'),
    id,
    create: z.boolean(),
    turn: id,
    question: z.string().trim().min(1).max(4000),
  }),
  z.strictObject({ action: z.literal('rename'), id, title: z.string().trim().min(1).max(80) }),
  z.strictObject({ action: z.literal('archive'), id, archived: z.boolean() }),
  z.strictObject({ action: z.literal('erase'), id, confirm: id }),
  z.strictObject({ action: z.literal('propose'), ...source, product: z.string().min(1).max(64) }),
  z.strictObject({ action: z.literal('queue') }),
  z.strictObject({ action: z.literal('pendingCount') }),
  z.strictObject({ action: z.literal('approve'), revision, proposal: id }),
  z.strictObject({ action: z.literal('reject'), revision, proposal: id }),
  z.strictObject({ action: z.literal('eraseSource'), ...source, confirm: z.string().max(512) }),
]);

// Run only short database operations. Never hold a transaction across discovery.
export async function savedChat(
  stream: ReadableStream<Uint8Array> | null,
  signal: AbortSignal,
  account: NonNullable<ReturnType<typeof historyAccount>>,
  host: string,
  database: string,
  allowed: () => Promise<boolean>,
  search: (body: NonNullable<ReturnType<typeof requestFor>> & { id: string }) => Promise<Response>,
) {
  const parsed = command.safeParse(
    await boundedJson(stream, 24576, AbortSignal.any([signal, AbortSignal.timeout(3000)])).catch(
      () => null,
    ),
  );
  if (!parsed.success) return 400;
  const cmd = parsed.data;
  if (
    ['pendingCount', 'queue', 'approve', 'reject', 'eraseSource'].includes(cmd.action) &&
    !account.reviewer
  )
    return 403;
  if (cmd.action === 'propose' && account.reviewer) return 403;
  async function run(input: object) {
    const client = new pg.Client({
      host,
      database,
      user: account.user,
      password: account.password,
      port: 5432,
      ssl: { rejectUnauthorized: true },
      connectionTimeoutMillis: 4000,
      statement_timeout: 4000,
      query_timeout: 5000,
    });
    let lost = false;
    client.on('error', () => {
      lost = true;
    });
    try {
      await client.connect();
      if (lost || !(await allowed())) throw Error('expired');
      const { rows } = await client.query('SELECT public_research.history($1::jsonb) AS result', [
        input,
      ]);
      if (lost || !(await allowed())) throw Error('expired');
      return rows[0].result as {
        threads: { id: string; archived: boolean }[];
        revision: string;
        messages?: { question: string }[];
        queue?: { id: string | null }[];
      };
    } finally {
      await client.end();
    }
  }
  if (cmd.action === 'pendingCount') {
    // Reuse the reviewer's scoped queue without sending source details to unrelated pages.
    const { queue, revision } = await run({ action: 'queue' });
    if (!queue) return 503;
    return { pendingCount: queue.filter((item) => item.id).length, revision };
  }
  if (cmd.action !== 'ask') return run(cmd);
  const state = await run(cmd.create ? { action: 'list' } : { action: 'open', id: cmd.id });
  // Check writability before spending. The transaction rechecks it after discovery.
  const current = state.threads.find((t) => t.id === cmd.id);
  if (cmd.create ? !!current : !current || current.archived) return 409;
  const subject = await resolveResearch(cmd.question, state.messages?.at(-1)?.question, signal);
  if (!(await allowed())) return 401;
  let reply: object;
  if (subject) {
    // Only the canonical selection can reach paid discovery. Never send the saved transcript.
    const response = await search({ ...subject, id: cmd.turn });
    if (response.status === 429 || response.status === 503) {
      return run({
        ...cmd,
        action: 'append',
        reply: {
          revision: state.revision,
          answer:
            response.status === 429
              ? 'The shared research limit was reached. Please try again in a minute.'
              : 'Public research is unavailable right now.',
        },
      });
    }
    if (!response.ok) return response.status;
    const data: PublicResult & { series?: string[] } = await response.json();
    reply = {
      ...formatResearch(cmd.question, subject, data),
      revision: data.revision,
      series: data.series,
    };
  } else {
    reply = {
      revision: state.revision,
      answer: deliveryRequest(cmd.question)
        ? 'This account has no access to engagement records or private maturity assessments. No changes were made.'
        : /^what is (a )?rollback\??$/i.test(cmd.question)
          ? 'A rollback restores a previous working version after a change causes a problem.'
          : 'Which public company or Vercel product should I research? Try “What does Notion use?” or “How should I isolate agent code?”',
    };
  }
  return run({ ...cmd, action: 'append', reply });
}
