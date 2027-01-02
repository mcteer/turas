import { checkRateLimit } from '@vercel/firewall';
import type { NextRequest } from 'next/server';
import pg from 'pg';
import {
  configuration,
  cookieName,
  historyAccount,
  sessionBinding,
  sessionSubject,
  validSession,
} from '../../access';
import { type requestFor, topicNamed } from '../../view/public-companies';
import { savedChat } from './history';
import { anonymous, retrieve } from './retrieve';
import {
  boundedJson,
  discover,
  requestSchema,
  schemaForSelection,
  storyPath,
  verifyPci,
  verifyStory,
  videoRequest,
} from './search';

export const maxDuration = 75;
const host = 'www.turas.dev';
const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };
const deny = (status: number) => new Response(null, { status, headers });

async function handle(
  request: NextRequest,
  selection?: NonNullable<ReturnType<typeof requestFor>> & { id: string },
): Promise<Response> {
  const history =
    request.method === 'POST' && request.headers.get('x-turas-research') === 'history';
  const post = request.method === 'POST';
  const revisionOnly =
    request.method === 'GET' && request.headers.get('x-turas-research') === 'revision';
  if (!post && request.method !== 'GET') return deny(405);
  if (
    request.nextUrl.pathname !== '/public-research' ||
    request.nextUrl.search ||
    request.headers.get('host') !== host ||
    (!history && !revisionOnly && request.headers.get('x-turas-research') !== '1') ||
    (post && request.headers.get('origin') !== `https://${host}`)
  )
    return deny(403);
  const { bundle, secret } = await configuration();
  const token = request.cookies.get(cookieName)?.value;
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(60000)]);
  const allowed = async () => !signal.aborted && (await validSession(token, bundle, secret));
  if (!(await allowed())) return deny(401);
  const binding = request.headers.get('x-turas-binding');
  if ((history || binding) && (!token || binding !== sessionBinding(token))) return deny(401);
  const {
    TURAS_RESEARCH_PASSWORD: password,
    PGHOST_UNPOOLED: dbHost,
    PGDATABASE: database,
    CONTEXT_API_KEY: api,
  } = process.env;
  if (
    process.env.NODE_ENV !== 'production' ||
    process.env.VERCEL_ENV !== 'production' ||
    process.env.VERCEL_PROJECT_ID !== 'prj_QA7qjF0H4M9rwVb4sPJlgsK7IQc0' ||
    process.env.VERCEL !== '1' ||
    !dbHost ||
    !/^ep-[a-z0-9-]+(?:\.[a-z0-9-]+)+\.neon\.tech$/.test(dbHost) ||
    !database ||
    !password ||
    !/^[a-f0-9]{64}$/.test(password) ||
    !api
  )
    return deny(503);

  // The shared paid limit also covers discovery from saved conversations.
  // Nonbillable history reads and writes have a stable bucket per build account.
  const account = history
    ? historyAccount(await sessionSubject(token, bundle, secret), bundle)
    : null;
  if (history && !account) return deny(401);
  const limit = await checkRateLimit('turas-public-research', {
    headers: { host },
    rateLimitKey:
      account && !selection
        ? 'history-' + account.user
        : post
          ? 'search'
          : revisionOnly
            ? 'revision'
            : 'profiles',
    timeout: 2000,
  });
  if (limit.error !== undefined || typeof limit.rateLimited !== 'boolean') return deny(503);
  if (limit.rateLimited) return deny(429);
  if (post && request.headers.get('content-type') !== 'application/json') return deny(415);
  if (account && !selection) {
    const output = await savedChat(
      request.body,
      signal,
      account,
      dbHost,
      database,
      allowed,
      (input) => handle(request, input),
      binding ?? undefined,
    ).catch((error: unknown) => {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : null;
      return code === '42501'
        ? 403
        : code === '40001' || code === '23505' || code === 'P0002'
          ? 409
          : 503;
    });
    if (!(await allowed())) return deny(401);
    return typeof output === 'number' ? deny(output) : Response.json(output, { headers });
  }
  // Only savedChat can supply a typed selection. HTTP bodies always go through
  // the fixed schema, including bodies claiming to come from the catalogue.
  const parsed = selection
    ? schemaForSelection(selection.company).safeParse(selection)
    : post
      ? requestSchema.safeParse(
          await boundedJson(
            request.body,
            256,
            AbortSignal.any([signal, AbortSignal.timeout(3000)]),
          ).catch(() => null),
        )
      : null;
  if (post && !parsed?.success) return deny(400);
  const body = parsed?.data;
  const target = body && 'target' in body ? body.target : undefined;
  const company = body && 'company' in body ? body.company : null;
  const topic = body && 'product' in body ? topicNamed(body.product) : undefined;
  const focus = body && 'focus' in body ? body.focus : 'general';
  if (post && !company && !topic) return deny(400);
  if (!(await allowed())) return deny(401);
  const client = new pg.Client({
    host: dbHost,
    port: 5432,
    database,
    user: 'turas_public_reader',
    password,
    ssl: { rejectUnauthorized: true },
    connectionTimeoutMillis: 5000,
    statement_timeout: 4000,
    query_timeout: 5000,
  });
  let disconnected = false;
  client.on('error', () => {
    disconnected = true;
  });
  try {
    await client.connect();
    const currentRevision = async () => {
      await client.query('SELECT public_research.purge_expired()');
      const { rows } = await client.query('SELECT version::text FROM public_research.revision');
      if (rows.length !== 1 || !/^\d+$/.test(rows[0].version)) throw Error('Missing revision');
      return rows[0].version as string;
    };
    const revision = await currentRevision();
    if (!(await allowed())) return deny(401);
    if (revisionOnly) return Response.json({ revision }, { headers });
    const hints = new Map<string, string[]>();
    let matched = new Set<string>();
    let complete = false;
    const subject = company ?? topic;
    if (subject && body) {
      const requestId = body.id;
      if (!(await allowed())) return deny(401);
      const start = await client.query(
        'INSERT INTO public_research.lookups(request,organization) VALUES ($1,$2) ON CONFLICT DO NOTHING',
        [requestId, 'Research'],
      );
      if (start.rowCount !== 1) return deny(409);
      let checkedStory = false;
      try {
        matched = await discover(subject, signal, {
          allowed: async () => !disconnected && (await allowed()),
          hints,
          capture: async (row, clip) => {
            if (!company || company !== row.organization || !(await allowed()))
              throw Error('expired');
            // Let the parent policy and trigger arbitrate removal and competing corrections.
            // Only a subsequent scoped read can expose or index a saved passage.
            await client.query(
              `INSERT INTO public_research.excerpts(organization,source,product,timecode,reported,excerpt)
               VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
              [company, row.source, clip.product, clip.time, clip.reported, clip.excerpt],
            );
          },
          target,
          readVideo: async (source) => {
            const active = await client.query(
              'SELECT 1 FROM public_research.evidence WHERE organization=$1 AND source=$2',
              [company, source],
            );
            if (!active.rowCount || !(await allowed())) throw Error('source unavailable');
            const res = await fetch('https://api.context.dev/v1/web/scrape', {
              method: 'POST',
              headers: { Authorization: `Bearer ${api}`, 'Content-Type': 'application/json' },
              cache: 'no-store',
              redirect: 'error',
              signal: AbortSignal.any([signal, AbortSignal.timeout(14000)]),
              body: JSON.stringify(videoRequest(source)),
            });
            if (!res.ok) {
              await res.body?.cancel();
              throw Error('captions unavailable');
            }
            return boundedJson(res.body, 524288, signal);
          },
          search: async (query) => {
            const res = await fetch('https://api.context.dev/v1/search', {
              method: 'POST',
              headers: { Authorization: `Bearer ${api}`, 'Content-Type': 'application/json' },
              cache: 'no-store',
              redirect: 'error',
              signal: AbortSignal.any([signal, AbortSignal.timeout(14000)]),
              body: JSON.stringify({
                query: topic
                  ? `${focus === 'pci' ? 'PCI DSS validation' : focus === 'banking' ? 'banking agent isolation' : ''} ${query}`.trim()
                  : query,
                index: { id: 'web', highlights: { maxCharacters: 400 } },
                limit: 10,
              }),
            });
            if (!res.ok) {
              await res.body?.cancel();
              throw Error('search unavailable');
            }
            return boundedJson(res.body, 131072);
          },
          record: async (step, receipt, credits, leads) => {
            await client.query(
              'INSERT INTO public_research.receipts(request,step,receipt,credits) VALUES ($1,$2,$3,$4)',
              [requestId, step, receipt, credits],
            );
            if (topic) return;
            for (const lead of leads) {
              if (!(await allowed())) throw Error('expired');
              await client.query(
                'INSERT INTO public_research.evidence(organization,source,published,products) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
                [lead.organization, lead.source, lead.published, lead.products],
              );
              // A correction or withdrawal may have won the race. Read through
              // RLS before checking the publisher and again at the actual write.
              const candidate = !checkedStory && storyPath(lead.organization, lead.source);
              const signals = lead.products.filter((product) => product !== 'Vercel');
              if (candidate) {
                const current = await client.query(
                  'SELECT 1 FROM public_research.evidence WHERE organization=$1 AND source=$2 AND finding IS NULL',
                  [lead.organization, lead.source],
                );
                if (current.rowCount && (await allowed())) {
                  checkedStory = true;
                  if (await verifyStory(lead, signal)) signals.push('customer story');
                }
              }
              if (!signals.length) continue;
              if (!(await allowed())) throw Error('expired');
              await client.query(
                `INSERT INTO public_research.profile_observations(organization,source,signal)
                 SELECT e.organization,e.source,s FROM public_research.evidence e CROSS JOIN unnest($3::text[]) AS hints(s)
                 WHERE e.organization=$1 AND e.source=$2 AND NOT s=ANY(e.products)
                 ON CONFLICT DO NOTHING`,
                [lead.organization, lead.source, signals],
              );
            }
          },
        });
        complete = true;
      } catch {
        // No retry on unknown charges. A partial lookup may still show dated, saved evidence.
        console.warn('Public discovery incomplete');
        complete = false;
      }
    }
    if (!(await allowed())) return deny(401);
    const query = topic?.query ?? `${company} reported ${target ?? 'Vercel product'} deployments`;
    if (focus === 'pci' && (!complete || !(await verifyPci(signal)))) return deny(503);
    const result = topic
      ? await anonymous(
          client,
          topic.product,
          focus,
          body && 'context' in body ? body.context : undefined,
          complete ? `${focus} ${query} ${[...matched].join(' ')}` : null,
          signal,
          allowed,
        )
      : await retrieve(client, company, target ?? null, complete ? query : null, signal, allowed);
    if (!(await allowed())) return deny(401);
    if (revision !== (await currentRevision()) || !(await allowed())) return deny(409);
    const visible = result.reports
      .filter((row) => matched.has(row.source))
      .map((row) => row.source);
    const reports = result.reports.map((row) => ({ ...row, captionTimes: hints.get(row.source) }));
    return Response.json({ ...result, reports, revision, complete, matched: visible }, { headers });
  } finally {
    await client.end();
  }
}
export async function GET(request: NextRequest) {
  return handle(request).catch(() => deny(503));
}
export async function POST(request: NextRequest) {
  return handle(request).catch(() => deny(503));
}
