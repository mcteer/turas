/** Protected final WebKit admission only. This does not attest browser results. */
import { createHash, createPublicKey, type KeyObject, sign } from 'node:crypto';
import { fstatSync } from 'node:fs';
import { Socket } from 'node:net';
import { isDeepStrictEqual as same } from 'node:util';
import {
  type BrowserScope,
  responseBytes,
  verifyResponse,
} from '../../../scripts/baseline/ci-browser.ts';
import type { openRecords } from '../records.ts';
import type { HostStore } from './store.ts';

const repo = '/repos/mcteer/turas';
const repositoryId = 1504831682;
const writer = 14141920;
const effect = 'browser.status';
const states = ['success', 'failure', 'error'] as const;
type Exit = 0 | 1 | 2;
type Body = { context: string; description: string; state: (typeof states)[number] };
type Records = ReturnType<typeof openRecords>;

/** Protected installation ports, never task-supplied. The authority must independently
 * resolve the current challenge, attempt, commit-bound isolated Preview and reviewed
 * prerequisite decisions. Return exactly {scope, exit, digest, active:true} or deny. */
export type BrowserStatusPorts = {
  key: KeyObject;
  records: Records;
  authorize(scope: BrowserScope, signal: AbortSignal): Promise<unknown>;
  scope(ref: string, signal: AbortSignal): Promise<unknown>;
  /** Complete unfiltered authenticated status page, with no follow-up cursor. */
  read(head: string, signal: AbortSignal): Promise<Record<string, unknown>[]>;
  post(head: string, body: Body, signal: AbortSignal): Promise<void>;
};

function check(ok: unknown): asserts ok {
  if (!ok) throw Error('Browser status unavailable');
}

// Keep the provider readback hash and the execution binding in one atomic
// confirmation. A later reader need not hold the signing key or query GitHub.
function binding(attempt: string, challenge: string, digest: string, exit: Exit) {
  check([attempt, challenge, digest].every((id) => /^[0-9a-f]{64}$/.test(id)));
  return createHash('sha256')
    .update(JSON.stringify(['webkit-v1', attempt, challenge, digest, exit]))
    .digest('hex');
}

export function verifyBrowserReceipt(
  records: Records,
  attempt: string,
  challenge: string,
  digest: string,
) {
  const expected = binding(attempt, challenge, digest, 0);
  const row = records.effect(challenge, effect);
  check(row?.state === 'confirmed' && row.receipt);
  const receipt = row.receipt;
  check(receipt.startsWith(`${expected}.`) && /^[a-f0-9]{64}$/.test(receipt.slice(65)));
  check(
    [attempt, challenge, digest, receipt, receipt.slice(65)].every((id) => records.available(id)),
  );
}

/** One durable send slot per challenge, including across interrupted acknowledgements.
 * A pre-existing status cannot create a reservation or replace a confirmed receipt. */
export async function publishBrowserStatus(
  input: BrowserScope,
  exit: Exit,
  digest: string,
  ports: BrowserStatusPorts,
  signal: AbortSignal,
  attempt: string,
) {
  try {
    signal.throwIfAborted();
    const scope = structuredClone(input);
    const { ref, head, challenge, projection, origin } = scope;
    const { key, records } = ports;
    check(
      same(scope, { ref, head, challenge, projection, origin }) &&
        typeof origin === 'string' &&
        /^https:\/\/[a-z0-9-]+\.vercel\.app$/.test(origin) &&
        typeof head === 'string' &&
        (exit === 0 || exit === 1 || exit === 2) &&
        !Object.is(exit, -0),
    );
    check(key.type === 'private' && key.asymmetricKeyType === 'ed25519');
    const pub = createPublicKey(key).export({ format: 'raw-public' });
    check(ref === `refs/heads/ci/managed/${pub.toString('hex')}`);
    const execution = binding(attempt, challenge, digest, exit);
    const bytes = responseBytes(scope, exit, digest);
    const context = `turas/webkit/${challenge}`;
    let unchanged = records.fence();
    const prior = records.effect(challenge, effect);
    function guard() {
      signal.throwIfAborted();
      check(
        [attempt, challenge, head, projection, digest].every((value) => records.available(value)) &&
          unchanged(),
      );
    }
    async function current() {
      guard();
      check(
        same(await ports.scope(ref, signal), { repositoryId, ref, head, writer, exclusive: true }),
      );
      guard();
      check(
        same(await ports.authorize(structuredClone(scope), signal), {
          scope,
          exit,
          digest,
          active: true,
        }),
      );
      guard();
    }
    async function read() {
      const rows = await ports.read(head, signal);
      guard();
      check(Array.isArray(rows) && rows.length < 100);
      const matches = rows.filter((row) => {
        check(typeof row.context === 'string');
        return row.context.toLowerCase() === context;
      });
      if (!matches.length) {
        // The native reader rejects a full page; leave room for our own row.
        check(rows.length < 99);
        return null;
      }
      check(matches.length === 1);
      const result = verifyResponse(scope, matches[0]);
      check(result.digest === digest && result.exit === exit);
      return result;
    }
    await current();
    let status = await read();
    if (!prior) {
      check(!status);
      // Finish all asynchronous authorization before reserving a send. A
      // transient denial has no external effect and can be freshly evaluated.
      await current();
      guard();
      const signature = sign(null, bytes, key).toString('base64url');
      const description = `v1:${Buffer.from(digest, 'hex').toString('base64url')}:${signature}`;
      records.reserve(challenge, effect, 0);
      unchanged = records.fence();
      guard();
      try {
        await ports.post(head, { context, state: states[exit], description }, signal);
      } catch {
        // The provider may already have accepted the write. Never send again.
        guard();
      }
      status = await read();
    }
    check(status);
    await current();
    guard();
    const readback = createHash('sha256').update(bytes).update(`:${status.id}`).digest('hex');
    const receipt = `${execution}.${readback}`;
    check(records.available(readback) && records.available(receipt));
    if (prior?.state === 'confirmed') check(prior.receipt === receipt);
    else records.confirm(challenge, effect, receipt, 0, (value) => value === receipt);
    return status;
  } catch {
    // Do not propagate provider bodies, credentials, signed inputs or private paths.
    throw Error('Browser status unavailable');
  }
}

// Count wire members outside strings before trusting
// a parsed GitHub response. JSON.parse alone silently discards duplicate keys.
function decode(raw: Uint8Array): unknown {
  const text = new TextDecoder('utf8', { fatal: true }).decode(raw);
  let members = 0;
  const value: unknown = JSON.parse(text, (_, item: unknown) => {
    if (item && typeof item === 'object' && !Array.isArray(item))
      members += Object.keys(item).length;
    return item;
  });
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === '\\') i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ':') members--;
  }
  check(members === 0);
  return value;
}

type StatusStore = Pick<HostStore, 'loadKey' | 'findRef'>;
type StatusTransport = Omit<BrowserStatusPorts, 'authorize' | 'records'>;

/** Installed writer only. Its authorized supervisor supplies a single ASCII
 * credential on an inherited pipe (fd 3, EOF terminated, no newline). gh api
 * cannot disable redirects; use the same fixed-origin transport as injection.
 * Never acquire credentials from the task, stdin, disk, argv or environment. */
export async function githubCliBrowserStatusPorts(
  store: StatusStore,
  records: Records,
  signal: AbortSignal,
): Promise<StatusTransport> {
  const bytes = Buffer.alloc(4096);
  try {
    const source = fstatSync(3, { bigint: true });
    const stdin = fstatSync(0, { bigint: true });
    check(source.isFIFO() && (source.dev !== stdin.dev || source.ino !== stdin.ino));
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
    // A stream on a pipe can be interrupted even if the supervisor stalls.
    const pipe = new Socket({ fd: 3, readable: true, writable: false });
    const stop = () => pipe.destroy();
    deadline.addEventListener('abort', stop, { once: true });
    try {
      deadline.throwIfAborted();
      let size = 0;
      for await (const chunk of pipe) {
        try {
          check(size + chunk.length <= bytes.length);
          size += chunk.copy(bytes, size);
        } finally {
          chunk.fill(0);
        }
      }
      deadline.throwIfAborted();
      return githubTransport(bytes.toString('latin1', 0, size), store, records, fetch);
    } finally {
      deadline.removeEventListener('abort', stop);
      pipe.destroy();
    }
  } catch {
    throw Error('Browser status unavailable');
  } finally {
    bytes.fill(0);
  }
}

/** Use only the existing host credential and registered signing lane. No credential
 * acquisition, configurable origin, redirects, retries or pagination. */
export function githubBrowserStatusPorts(
  token: string,
  store: StatusStore,
  records: Records,
  authorize: BrowserStatusPorts['authorize'],
  send: typeof fetch = fetch,
): BrowserStatusPorts {
  return { ...githubTransport(token, store, records, send), records, authorize };
}

function githubTransport(
  token: string,
  store: StatusStore,
  records: Records,
  send: typeof fetch,
): StatusTransport {
  check(typeof token === 'string' && /^[A-Za-z0-9._~-]{1,4096}$/.test(token));
  async function call(path: string, signal: AbortSignal, body?: Body) {
    signal.throwIfAborted();
    const url = `https://api.github.com${path}`;
    const response = await send(url, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'accept-encoding': 'identity',
        'user-agent': 'turas-browser-host',
        'x-github-api-version': '2022-11-28',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const reader = response.body?.getReader();
    check(reader);
    try {
      check(
        response.status === (body ? 201 : 200) &&
          response.url === url &&
          !response.redirected &&
          !response.headers.has('link') &&
          !response.headers.has('location') &&
          /^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? ''),
      );
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const part = await reader.read();
        signal.throwIfAborted();
        if (part.done) break;
        size += part.value.byteLength;
        check(size <= 1024 * 1024);
        chunks.push(part.value);
      }
      const length = response.headers.get('content-length');
      check(length === null || length === String(size));
      return decode(Buffer.concat(chunks, size));
    } finally {
      await reader.cancel().catch(() => {});
    }
  }
  return {
    key: store.loadKey(),
    async scope(ref, signal) {
      check(/^refs\/heads\/ci\/managed\/[0-9a-f]{64}$/.test(ref));
      const entry = store.findRef(ref);
      check(entry?.ref === ref && entry.writer === writer);
      const repository = (await call(repo, signal)) as { id: unknown };
      check(repository.id === repositoryId);
      const user = (await call('/user', signal)) as { id: unknown };
      check(user.id === writer);
      const live = (await call(`${repo}/git/ref/${ref.slice(5)}`, signal)) as {
        ref: unknown;
        object: { type: unknown; sha: unknown };
      };
      check(
        live.ref === ref &&
          live.object.type === 'commit' &&
          live.object.sha === entry.head &&
          same(entry, store.findRef(ref)),
      );
      return { repositoryId, ref, head: entry.head, writer, exclusive: true };
    },
    async read(head, signal) {
      check(/^[0-9a-f]{40}$/.test(head));
      const rows = await call(`${repo}/commits/${head}/statuses?per_page=100`, signal);
      check(Array.isArray(rows));
      return rows;
    },
    async post(head, body, signal) {
      const { context, description, state } = body;
      check(
        /^[0-9a-f]{40}$/.test(head) &&
          /^turas\/webkit\/[0-9a-f]{64}$/.test(context) &&
          /^v1:[A-Za-z0-9_-]{43}:[A-Za-z0-9_-]{86}$/.test(description) &&
          states.includes(state) &&
          records.effect(context.slice('turas/webkit/'.length), effect)?.state === 'uncertain',
      );
      const created = (await call(`${repo}/statuses/${head}`, signal, {
        context,
        description,
        state,
      })) as Record<string, unknown>;
      check(
        created.context === body.context &&
          created.description === body.description &&
          created.state === body.state &&
          (created.creator as { id: unknown }).id === writer &&
          Number.isSafeInteger(created.id),
      );
    },
  };
}
