import pg from 'pg';
import { z } from 'zod';
import type { historyAccount } from '../../access';
import type { ViewResult } from '../../view/contracts.ts';
import {
  deliveryRequest,
  formatResearch,
  type PublicResult,
  type requestFor,
} from '../../view/public-companies.ts';
import { embedPublic } from './embedding.ts';
import { boundedJson, resolveResearch } from './search.ts';
import {
  checkedView,
  domainReference,
  projectWorkspace,
  resolveDomain,
  workspaceInput,
} from './workspace.ts';

const id = z.uuidv4().toLowerCase();
const threadList = z.array(z.object({ id, archived: z.boolean() })).max(1000);

// This is a spending preflight only. public_research.history independently
// enforces session_user ownership, archive state and unique turns on append.
export function writableThread(raw: unknown, request: { id: string; create: boolean }) {
  const threads = threadList.safeParse(raw);
  if (!threads.success) return false;
  const byId = new Map(threads.data.map((t) => [t.id, t.archived]));
  if (byId.size !== threads.data.length) return false;
  return request.create ? !byId.has(request.id) : byId.get(request.id) === false;
}

const revision = z.string().regex(/^[0-9]{1,19}$/);
const source = {
  revision,
  organization: z.string().regex(/^[A-Za-z0-9 ]{2,64}$/),
  source: z.string().max(512),
};
export const command = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('workspace'), request: z.unknown() }),
  z.strictObject({ action: z.literal('suggestGuidance'), ...source }),
  z.strictObject({ action: z.literal('publishGuidance'), revision, proposal: id }),
  z.strictObject({ action: z.literal('rejectGuidance'), revision, proposal: id }),
  z.strictObject({ action: z.literal('withdrawGuidance'), revision, proposal: id, confirm: id }),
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
  session?: string,
) {
  const parsed = command.safeParse(
    await boundedJson(stream, 24576, AbortSignal.any([signal, AbortSignal.timeout(3000)])).catch(
      () => null,
    ),
  );
  if (!parsed.success) return 400;
  const cmd = parsed.data;
  if (
    [
      'publishGuidance',
      'rejectGuidance',
      'withdrawGuidance',
      'pendingCount',
      'queue',
      'approve',
      'reject',
      'eraseSource',
    ].includes(cmd.action) &&
    !account.reviewer
  )
    return 403;
  if ((cmd.action === 'propose' || cmd.action === 'suggestGuidance') && account.reviewer)
    return 403;
  async function run(input: object, workspace = false, guidance = false) {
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
      await client.query('BEGIN');
      const { rows } = await client.query(
        guidance
          ? 'SELECT public_research.guidance($1::jsonb) AS result'
          : workspace
            ? 'SELECT delivery.workspace($1::jsonb) AS result'
            : 'SELECT public_research.history($1::jsonb) AS result',
        [input],
      );
      if (!workspace && rows[0].result.messages) {
        const cache = new Map<string, ViewResult>();
        for (const message of rows[0].result.messages) {
          if (!message.intent) continue;
          message.answer = await resolveDomain(message, async (request) => {
            const key = JSON.stringify(request);
            const cached = cache.get(key);
            if (cached) return cached;

            const value = (
              await client.query('SELECT delivery.workspace($1::jsonb) AS result', [request])
            ).rows[0].result;
            const scoped = projectWorkspace(request, value);
            cache.set(key, scoped);
            return scoped;
          });
          delete message.generation;
          delete message.intent;
          delete message.selection;
        }
      }
      if (lost || !(await allowed())) throw Error('expired');
      const failure =
        workspace && rows[0].result.status !== 'complete' && rows[0].result.status !== 'partial';
      await client.query(failure ? 'ROLLBACK' : 'COMMIT');
      return rows[0].result as {
        threads: { id: string; archived: boolean }[];
        revision: string;
        messages?: { question: string }[];
        queue?: { id: string | null }[];
        reservation?: string;
        recommendation?: string;
        guidance?: { id: string; series: string | null; recommendation: string }[];
      };
    } finally {
      await client.end();
    }
  }
  if (cmd.action === 'workspace') {
    const request = workspaceInput(cmd.request);
    if (!request) return 400;
    const value = await run(
      'review' in request && request.review ? { ...request, session } : request,
      true,
    );
    return checkedView(
      cmd.request as object,
      projectWorkspace(cmd.request as object, value as unknown as ViewResult),
    );
  }
  if (cmd.action === 'publishGuidance') {
    const proposal = await run({ ...cmd, action: 'reserveGuidance' }, false, true);
    if (!proposal.reservation || !proposal.recommendation) return 409;
    if (!(await allowed())) return 401;
    const batch = await embedPublic(
      [proposal.recommendation],
      AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    );
    if (!(await allowed())) return 401;
    return run(
      { ...cmd, reservation: proposal.reservation, embedding: batch.vectors[0] },
      false,
      true,
    );
  }
  if (cmd.action === 'withdrawGuidance' || cmd.action === 'rejectGuidance')
    return run(cmd, false, true);
  if (cmd.action === 'suggestGuidance') {
    await run(cmd, false, true);
    return run({ action: 'list' });
  }
  if (cmd.action === 'pendingCount' || cmd.action === 'queue') {
    const state = await run({ action: 'queue' });
    const extra = await run({ action: 'guidanceQueue' }, false, true);
    if (!state.queue || !extra.guidance || extra.revision !== state.revision) return 409;
    if (cmd.action === 'queue') return { ...state, guidance: extra.guidance };
    return {
      pendingCount:
        state.queue.filter((item) => item.id).length +
        extra.guidance.filter((item) => !item.series).length,
      revision: state.revision,
    };
  }
  if (cmd.action !== 'ask') return run(cmd);
  const state = await run(cmd.create ? { action: 'list' } : { action: 'open', id: cmd.id });
  if (!revision.safeParse(state.revision).success || !writableThread(state.threads, cmd))
    return 409;
  if (!(await allowed())) return 401;
  if (deliveryRequest(cmd.question)) {
    const ref = await domainReference(
      cmd.question,
      async (request) => (await run(request, true)) as unknown as ViewResult,
    );
    return run({
      ...cmd,
      action: 'append',
      question: ref.intent === 'assessment' ? 'Maturity assessment' : 'Delivery request',
      reply: { ...ref, revision: state.revision },
    });
  }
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
      answer: /^what is (a )?rollback\??$/i.test(cmd.question)
        ? 'A rollback restores a previous working version after a change causes a problem.'
        : 'Which public company or Vercel product should I research? Try “What does Notion use?” or “How should I isolate agent code?”',
    };
  }
  return run({ ...cmd, action: 'append', reply });
}
