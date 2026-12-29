import type { Candidate } from './records.ts';

type Revision = Pick<Candidate, 'pr' | 'head' | 'base'>;
export type Publication = { head: string; statusId: number; invocationId: string };
const repo = 'mcteer/turas';
const obj = (x: unknown): x is Record<string, unknown> =>
  !!x && typeof x === 'object' && !Array.isArray(x);
function current(x: unknown, p: Revision) {
  return (
    obj(x) &&
    x.number === p.pr &&
    x.state === 'open' &&
    obj(x.base) &&
    x.base.ref === 'main' &&
    x.base.sha === p.base &&
    obj(x.base.repo) &&
    x.base.repo.full_name === repo &&
    obj(x.head) &&
    x.head.sha === p.head &&
    obj(x.head.repo) &&
    x.head.repo.full_name === repo
  );
}

/** GitHub lists statuses newest first. Never search past a pending rerun or
 * another publisher of the required context. GitHub enforces App 8329 at merge.
 * The reader must issue uncached authenticated GETs relative to mcteer/turas. */
export async function observeCi(
  input: Revision,
  get: (path: string) => Promise<unknown>,
): Promise<Publication | null> {
  try {
    const p = { ...input };
    if (
      !Number.isSafeInteger(p.pr) ||
      p.pr < 1 ||
      ![p.head, p.base].every((s) => typeof s === 'string' && /^[a-f0-9]{40}$/.test(s))
    )
      return null;
    const path = `pulls/${p.pr}`;
    if (!current(await get(path), p)) return null;
    const rows = await get(`commits/${p.head}/statuses?per_page=100`);
    if (!Array.isArray(rows)) return null;
    for (const s of rows) {
      if (!obj(s) || typeof s.context !== 'string') return null;
      if (s.context.toLowerCase() !== 'vercel ci') continue;
      if (
        s.context !== 'Vercel CI' ||
        s.state !== 'success' ||
        typeof s.id !== 'number' ||
        !Number.isSafeInteger(s.id) ||
        s.id <= 0 ||
        s.url !== `https://api.github.com/repos/${repo}/statuses/${p.head}` ||
        !obj(s.creator) ||
        s.creator.type !== 'Bot' ||
        s.creator.login !== 'vercel[bot]' ||
        s.creator.id !== 35613825 ||
        typeof s.target_url !== 'string'
      )
        return null;
      const match = /^https:\/\/vercel\.com\/turas-6e414af3\/~\/ci\/([A-Za-z0-9_-]{1,160})$/.exec(
        s.target_url,
      );
      if (!match || !current(await get(path), p)) return null;
      return { head: p.head, statusId: s.id, invocationId: match[1] };
    }
  } catch {
    /* An unavailable provider cannot confirm a pass. */
  }
  return null;
}

type Workload = { VERCEL_ENV?: string; VERCEL_OIDC_TOKEN?: string; connector: string };
type Send = (url: string, init: RequestInit) => Promise<Response>;

/** Protected Production entry point. Use the existing workload identity only
 * with Connect. Never return credentials, provider payloads or raw errors. */
export async function productionCi(
  pin: Revision,
  env: Workload,
  cancel: AbortSignal,
  send: Send = fetch,
) {
  try {
    const { VERCEL_ENV, VERCEL_OIDC_TOKEN, connector } = env;
    if (VERCEL_ENV !== 'production' || !VERCEL_OIDC_TOKEN || !/^scl_[A-Za-z0-9]+$/.test(connector))
      return null;
    const signal = AbortSignal.any([cancel, AbortSignal.timeout(15000)]);
    const request = async (url: string, key: string, body?: string): Promise<unknown> => {
      signal.throwIfAborted();
      const r = await send(url, {
        method: body ? 'POST' : 'GET',
        body,
        signal,
        cache: 'no-store',
        redirect: 'error',
        headers: {
          Authorization: `Bearer ${key}`,
          Accept: 'application/json',
          'User-Agent': 'turas-read',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
      });
      if (!r.ok || !r.body) throw Error('Unavailable');
      const reader = r.body.getReader();
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let size = 0,
        text = '';
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) return JSON.parse(text + decoder.decode());
          size += value.byteLength;
          if (size > 1024 * 1024) throw Error('Oversize');
          text += decoder.decode(value, { stream: true });
        }
      } finally {
        await reader.cancel();
      }
    };
    const result = await request(
      `https://api.vercel.com/v1/connect/token/${connector}`,
      VERCEL_OIDC_TOKEN,
      JSON.stringify({ subject: { type: 'app' }, scopes: ['pull_requests:read', 'statuses:read'] }),
    );
    if (
      !obj(result) ||
      typeof result.token !== 'string' ||
      !result.token ||
      typeof result.expiresAt !== 'number' ||
      result.expiresAt <= Date.now()
    )
      return null;
    const token = result.token;
    const list = await request(
      'https://api.github.com/installation/repositories?per_page=2',
      token,
    );
    if (
      !obj(list) ||
      list.total_count !== 1 ||
      !Array.isArray(list.repositories) ||
      list.repositories.length !== 1 ||
      !obj(list.repositories[0]) ||
      list.repositories[0].full_name !== repo
    )
      return null;
    return await observeCi(pin, (path) =>
      request(`https://api.github.com/repos/${repo}/${path}`, token),
    );
  } catch {
    return null;
  }
}

// In Functions the live workload token can exist only on the request. Read
// it inside the step so credentials never cross a serialization boundary.
export async function workflowCi(
  pin: Revision,
  environment: string | undefined,
  connector: string,
  signal: AbortSignal,
  identity: () => string,
  send: Send = fetch,
) {
  if (environment !== 'production' || signal.aborted) return null;
  try {
    return await productionCi(
      pin,
      { VERCEL_ENV: environment, VERCEL_OIDC_TOKEN: identity(), connector },
      signal,
      send,
    );
  } catch {
    return null;
  }
}
