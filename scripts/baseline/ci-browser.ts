import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createPublicKey, randomBytes, verify } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { inventoryForCi } from './ci-setup.ts';
import { previewOrigin, testPreview } from './ci-webkit.ts';
import { fingerprint } from './evidence.ts';

// The native command is terminated after 900s. Bound admission (including
// network delays) to 510s, leaving 240s for setup and 150s for startup and WebKit.
const pollWindow = 480_000;
const admissionTimeout = pollWindow + 30_000;
const api = 'https://api.github.com/repos/mcteer/turas';
const prefix = 'refs/heads/ci/managed/';
const states = ['success', 'failure', 'error'] as const;
export type BrowserScope = {
  ref: string;
  head: string;
  projection: string;
  challenge: string;
  origin: string;
};
export function responseBytes(scope: BrowserScope, exit: 0 | 1 | 2, digest: string) {
  const { ref, head, projection, challenge } = scope;
  assert.ok(/^refs\/heads\/ci\/managed\/[0-9a-f]{64}$/.test(ref) && /^[0-9a-f]{40}$/.test(head));
  assert.ok([projection, challenge, digest].every(fingerprint) && states[exit]);
  return Buffer.from(
    JSON.stringify([
      'turas-webkit/v1',
      scope.origin,
      1504831682,
      ref,
      head,
      projection,
      challenge,
      states[exit],
      digest,
    ]),
  );
}
function decode(text: string, size: number) {
  const bytes = Buffer.from(text, 'base64url');
  assert.equal(bytes.length, size);
  assert.equal(bytes.toString('base64url'), text);
  return bytes;
}
function route(value: unknown) {
  const { ref, object } = value as { ref: string; object: { type: string; sha: string } };
  assert.ok(typeof ref === 'string' && /^refs\/heads\/ci\/managed\/[a-f0-9]{64}$/.test(ref));
  assert.ok(
    object.type === 'commit' && typeof object.sha === 'string' && /^[a-f0-9]{40}$/.test(object.sha),
  );
  return { ref, head: object.sha };
}
/** Public routing is not admission. The protected operator independently pins the
 * ref, signer, commit and live task before accepting this one-time challenge. */
export function verifyResponse(scope: BrowserScope, row: Record<string, unknown>) {
  const { description, state, id, creator } = row;
  assert.ok(
    row.context === `turas/webkit/${scope.challenge}` &&
      row.url === `${api}/statuses/${scope.head}` &&
      row.target_url === null,
  );
  assert.ok(
    typeof id === 'number' &&
      Number.isSafeInteger(id) &&
      id > 0 &&
      (creator as { id: number }).id === 14141920,
  );
  assert.ok(
    typeof description === 'string' && /^v1:[A-Za-z0-9_-]{43}:[A-Za-z0-9_-]{86}$/.test(description),
  );
  const [, encoded, sig] = description.split(':');
  const digest = decode(encoded, 32).toString('hex');
  assert.ok(state === 'success' || state === 'failure' || state === 'error');
  const exit = states.indexOf(state);
  assert.ok(exit === 0 || exit === 1 || exit === 2);
  const message = responseBytes(scope, exit, digest);
  const x = Buffer.from(scope.ref.slice(prefix.length), 'hex').toString('base64url');
  const key = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x } });
  assert.ok(verify(null, message, key, decode(sig, 64)));
  return { digest, exit, id };
}
type Port = {
  signal: AbortSignal;
  get(path: string): Promise<unknown>;
  emit(line: string): void;
  launch(): Promise<void>;
  pause(ms: number): Promise<void>;
};
export async function gateBrowser(projection: string, origin: string, p: Port) {
  p.signal.throwIfAborted();
  assert.ok(fingerprint(projection));
  assert.match(origin, /^https:\/\/[a-z0-9-]+\.vercel\.app$/);
  const refs = await p.get('/git/matching-refs/heads/ci/managed/');
  // At most two active lanes (frozen and rehearsal). Revisions of one PR
  // retain its ref; a content-equivalent correction is not the frozen attempt.
  assert.ok(Array.isArray(refs) && refs.length > 0 && refs.length <= 2);
  const routes = refs.map(route);
  assert.equal(new Set(routes.map((r) => r.ref)).size, routes.length);
  assert.equal(new Set(routes.map((r) => r.head)).size, routes.length);
  const challenge = randomBytes(32).toString('hex');
  p.signal.throwIfAborted();
  p.emit(`TURAS_WEBKIT_REQUEST_V1 ${challenge} ${projection}`);
  // Reserve two reads for discovery/readback and four for rate-limit retries.
  // Space complete rounds over the polling window, accounting for time spent reading both lanes.
  const rounds = 54 / routes.length;
  const started = performance.now();
  for (let i = 0; i < rounds; i++) {
    if (i)
      await p.pause(Math.max(0, started + (i * pollWindow) / (rounds - 1) - performance.now()));
    let result: { target: ReturnType<typeof route>; digest: string; exit: number } | undefined;
    for (const target of routes) {
      p.signal.throwIfAborted();
      const rows = await p.get(`/commits/${target.head}/statuses?per_page=100`);
      assert.ok(Array.isArray(rows) && rows.length < 100);
      for (const row of rows) {
        if (row.context.toLowerCase() !== `turas/webkit/${challenge}`) continue;
        assert.ok(!result);
        result = { target, ...verifyResponse({ ...target, projection, challenge, origin }, row) };
      }
    }
    if (result) {
      const { target } = result;
      assert.deepEqual(route(await p.get(`/git/ref/${target.ref.slice(5)}`)), target);
      p.signal.throwIfAborted();
      p.emit(`TURAS_WEBKIT_GATE_V1 ${result.digest}`);
      if (result.exit === 0) await p.launch();
      return result.exit;
    }
  }
  throw Error('controller unavailable');
}
/** One anonymous request budget for the entire handoff, including retries. */
export function publicReader(
  signal: AbortSignal,
  send: typeof fetch = fetch,
  pause = (ms: number) => delay(ms, undefined, { signal }),
) {
  let retries = 4;
  return async (path: string) => {
    for (;;) {
      signal.throwIfAborted();
      const response = await send(api + path, {
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
        headers: {
          Accept: 'application/vnd.github+json',
          'Accept-Encoding': 'identity',
          'User-Agent': 'turas-ci',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      });
      if (response.status === 403 || response.status === 429) {
        const seconds = response.headers.get('retry-after');
        await response.body?.cancel();
        if (!seconds || !/^\d{1,2}$/.test(seconds) || Number(seconds) > 30 || !retries)
          throw Error('public status unavailable');
        retries--;
        await pause(Math.max(1, Number(seconds)) * 1000);
        continue;
      }
      assert.ok(response.status === 200 && !response.headers.has('link') && response.body);
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        assert.ok(size <= 524288);
        chunks.push(chunk);
      }
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    }
  };
}

// Use the provider's immutable deployment mapping, never a caller URL, alias or
// local web server. Installation and WebKit are both downstream of admission.
if (import.meta.main) {
  const signal = AbortSignal.timeout(admissionTimeout);
  let stage = 'admission';
  try {
    assert.equal(process.versions.node, '24.24.0');
    assert.equal(process.argv.length, 2);
    const origin = previewOrigin(
      process.env.VERCEL_DEPLOYMENT_URLS ?? '',
      process.env.VERCEL_DEPLOYMENT_TARGETS ?? '',
    );
    const { projection } = inventoryForCi(process.cwd());
    process.exitCode = await gateBrowser(projection, origin, {
      signal,
      get: publicReader(signal),
      emit: (line) => console.log(line),
      pause: (ms) => delay(ms, undefined, { signal }),
      async launch() {
        stage = 'prerequisites';
        const setup = spawnSync('/bin/bash', ['-p', 'scripts/baseline/ci-dependencies.sh'], {
          stdio: 'ignore',
          timeout: 240000,
          killSignal: 'SIGKILL',
        });
        assert.equal(setup.status, 0);
        stage = 'WebKit';
        await testPreview(origin);
        console.log('TURAS_WEBKIT_V1 passed');
      },
    });
  } catch {
    console.error(`Preview check failed: ${stage}`);
    process.exitCode = stage === 'WebKit' ? 1 : 2;
  }
}
