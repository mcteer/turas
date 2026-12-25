/**
 * GitHub status transport for the protected managed host (feature 003).
 *
 * Implements the `StatusPorts` contract of `../managed-status.ts` against the
 * real GitHub API as user 14141920 (repository 1504831682):
 *   scope()     independent authenticated observation of the repository, the
 *               registered `ci/managed` ref, its live head and the writer,
 *   authorize() reload of the retained execution evidence for one pin,
 *   read()      the complete unfiltered status page (pagination rejected),
 *   post()      single-send status creation; a lost acknowledgement is
 *               recovered by readback, never by a second POST.
 *
 * Every request is abortable, redirect-rejecting, byte-capped and never
 * retried. The token is injected by the driver and never logged.
 */
import type { StatusBody, StatusPorts } from '../managed-status.ts';
import type { HostStore } from './store.ts';

const API = 'https://api.github.com';
const REPOSITORY = 'mcteer/turas';
const REPOSITORY_ID = 1504831682;
const WRITER = 14141920;
const MAX_BYTES = 1024 * 1024;

async function call(
  token: string,
  method: 'GET' | 'POST',
  path: string,
  signal: AbortSignal,
  body?: unknown,
): Promise<unknown> {
  signal.throwIfAborted();
  const response = await fetch(`${API}${path}`, {
    method,
    redirect: 'error',
    signal,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'accept-encoding': 'identity',
      'user-agent': 'turas-managed-host',
      'x-github-api-version': '2022-11-28',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw Error(`GitHub ${method} ${path} returned ${response.status}`);
  if (response.headers.has('link')) throw Error(`GitHub ${method} ${path} paginated`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_BYTES) throw Error(`GitHub ${method} ${path} exceeded the byte cap`);
    chunks.push(chunk);
  }
  signal.throwIfAborted();
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

export function githubStatusPorts(token: string, store: HostStore): StatusPorts {
  const get = (path: string, signal: AbortSignal) => call(token, 'GET', path, signal);
  return {
    key: store.loadKey(),

    async scope(ref: string, signal: AbortSignal) {
      if (!/^refs\/heads\/ci\/managed\/[0-9a-f]{64}$/.test(ref)) throw Error('ref invalid');
      // Independent authenticated observations; the registry binds the ref to
      // this host as its exclusive writer lane, never to a candidate push.
      const entry = store.findRef(ref);
      if (!entry || entry.ref !== ref) throw Error(`ref not registered: ${ref}`);
      const repository = (await get(`/repos/${REPOSITORY}`, signal)) as { id?: unknown };
      if (repository.id !== REPOSITORY_ID) throw Error('repository identity mismatch');
      const live = (await get(
        `/repos/${REPOSITORY}/git/ref/heads/ci/managed/${ref.slice('refs/heads/ci/managed/'.length)}`,
        signal,
      )) as { ref?: unknown; object?: { type?: unknown; sha?: unknown } };
      if (
        live.ref !== ref ||
        live.object?.type !== 'commit' ||
        live.object?.sha !== entry.head
      )
        throw Error('live ref observation mismatch');
      const me = (await get('/user', signal)) as { id?: unknown };
      if (me.id !== WRITER) throw Error('writer identity mismatch');
      return {
        repositoryId: REPOSITORY_ID,
        ref,
        head: entry.head,
        writer: WRITER,
        exclusive: true,
      };
    },

    async authorize(pin, signal) {
      signal.throwIfAborted();
      return store.loadEvidence(pin.challenge);
    },

    async read(head: string, signal: AbortSignal) {
      if (!/^[0-9a-f]{40}$/.test(head)) throw Error('head invalid');
      const rows = await get(`/repos/${REPOSITORY}/commits/${head}/statuses?per_page=100`, signal);
      if (!Array.isArray(rows)) throw Error('status page invalid');
      return rows as Record<string, unknown>[];
    },

    async post(head: string, body: StatusBody, signal: AbortSignal) {
      signal.throwIfAborted();
      const created = (await call(
        token,
        'POST',
        `/repos/${REPOSITORY}/statuses/${head}`,
        signal,
        body,
      )) as Record<string, unknown>;
      // Single-send: the response must be the acknowledgement itself.
      if (
        created.context !== body.context ||
        created.state !== body.state ||
        created.description !== body.description ||
        (created.creator as { id?: unknown })?.id !== WRITER ||
        typeof created.id !== 'number'
      )
        throw Error('status acknowledgement unconfirmed');
    },
  };
}