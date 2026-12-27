import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { type TestContext, test } from 'node:test';
import {
  type BrowserScope,
  gateBrowser,
  verifyResponse,
} from '../../../../scripts/baseline/ci-browser.ts';
import { initializeRecords, openRecords } from '../../records.ts';
import {
  type BrowserStatusPorts,
  githubBrowserStatusPorts,
  publishBrowserStatus,
  verifyBrowserReceipt,
} from '../browser-status.ts';
import { makeStore } from './host-fixture.ts';

const attempt = 'a'.repeat(64);

function setup(t: TestContext, exit: 0 | 1 | 2 = 0) {
  const store = makeStore(t);
  initializeRecords(store.ledgerPath, store.checkpointPath);
  const reopen = () => openRecords(store.ledgerPath, store.checkpointPath);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const scope: BrowserScope = {
    ref: `refs/heads/ci/managed/${publicKey.export({ format: 'raw-public' }).toString('hex')}`,
    head: 'a'.repeat(40),
    projection: 'b'.repeat(64),
    challenge: 'c'.repeat(64),
    origin: 'https://turas-123456789-team.vercel.app',
  };
  const digest = 'd'.repeat(64);
  const controller = new AbortController();
  const rows: Record<string, unknown>[] = [];
  const sent: unknown[] = [];
  const authorization = { active: true, scope: structuredClone(scope), exit, digest };
  const live = {
    repositoryId: 1504831682,
    ref: scope.ref,
    head: scope.head,
    writer: 14141920,
    exclusive: true,
  };
  const ports: BrowserStatusPorts = {
    records: reopen(),
    key: privateKey,
    scope: async () => structuredClone(live),
    authorize: async () => structuredClone(authorization),
    read: async () => structuredClone(rows),
    async post(head, body) {
      sent.push(body);
      rows.push({
        ...body,
        id: 91,
        creator: { id: 14141920 },
        target_url: null,
        url: `https://api.github.com/repos/mcteer/turas/statuses/${head}`,
      });
    },
  };
  const run = () => publishBrowserStatus(scope, exit, digest, ports, controller.signal, attempt);
  return { scope, digest, authorization, live, controller, rows, sent, ports, run, reopen, store };
}

for (const exit of [0, 1, 2] as const) {
  test(`signed browser exit ${exit} has only public fields and verifies with the native reader`, async (t) => {
    const s = setup(t, exit);
    const result = await s.run();
    assert.deepEqual(result, { digest: s.digest, exit, id: 91 });
    assert.deepEqual(verifyResponse(s.scope, s.rows[0]), result);
    assert.deepEqual(s.sent, [
      {
        context: `turas/webkit/${s.scope.challenge}`,
        description: s.rows[0].description,
        state: ['success', 'failure', 'error'][exit],
      },
    ]);
    assert.match(String(s.rows[0].description), /^v1:[A-Za-z0-9_-]{43}:[A-Za-z0-9_-]{86}$/);
    assert.throws(() =>
      verifyResponse({ ...s.scope, origin: 'https://turas-987654321-team.vercel.app' }, s.rows[0]),
    );
    s.ports.records = s.reopen();
    assert.deepEqual(await s.run(), result);
    assert.equal(s.sent.length, 1);
  });
}

test('a lost acknowledgement permits readback only, even after restart or a missing status', async (t) => {
  const s = setup(t);
  const send = s.ports.post;
  s.ports.post = async (...args) => {
    await send(...args);
    throw Error('lost');
  };
  await s.run();
  s.rows.length = 0;
  s.ports.records = s.reopen();
  await assert.rejects(s.run());
  assert.equal(s.sent.length, 1);
});

test('delayed acknowledgement settles only the original signed status, never another POST', async (t) => {
  const s = setup(t);
  const send = s.ports.post;
  let delayed: Record<string, unknown> | undefined;
  s.ports.post = async (...args) => {
    await send(...args);
    delayed = s.rows.pop();
    throw Error('lost');
  };
  await assert.rejects(s.run());
  s.ports.records = s.reopen();
  await assert.rejects(s.run());
  assert.ok(delayed);
  s.rows.push(delayed);
  assert.equal((await s.run()).id, 91);
  s.rows[0].id = 92;
  await assert.rejects(s.run());
  assert.equal(s.sent.length, 1);
});

test('concurrent publishers cannot both send a challenge', async (t) => {
  const s = setup(t);
  const results = await Promise.allSettled([s.run(), s.run()]);
  assert.equal(s.sent.length, 1);
  assert.ok(results.some((r) => r.status === 'fulfilled'));
});

test('only a current independently authorized exact live browser scope may be signed', async (t) => {
  for (const delta of [
    { repositoryId: 1 },
    { writer: 1 },
    { head: 'd'.repeat(40) },
    { ref: 'other' },
    { exclusive: false },
  ]) {
    const s = setup(t);
    Object.assign(s.live, delta);
    await assert.rejects(s.run());
    assert.equal(s.sent.length, 0);
  }
  for (const delta of [
    { active: false },
    { exit: 2 },
    { digest: '1'.repeat(64) },
    { extra: true },
  ]) {
    const s = setup(t);
    Object.assign(s.authorization, delta);
    await assert.rejects(s.run());
    assert.equal(s.sent.length, 0);
  }
  for (const key of ['ref', 'head', 'projection', 'challenge', 'origin'] as const) {
    const s = setup(t);
    s.authorization.scope[key] = 'other';
    await assert.rejects(s.run());
    assert.equal(s.sent.length, 0);
  }
});

test('wrong key, cancellation, withdrawal and ledger drift fail closed before posting', async (t) => {
  for (const change of [
    'key',
    'abort',
    'drift',
    'challenge',
    'digest',
    'projection',
    'revoke',
  ] as const) {
    const s = setup(t);
    if (change === 'key') s.ports.key = generateKeyPairSync('ed25519').privateKey;
    s.ports.read = async () => {
      if (change === 'abort') s.controller.abort();
      if (change === 'drift') s.ports.records.withdraw('e'.repeat(64));
      if (change === 'revoke') s.authorization.active = false;
      if (change === 'challenge' || change === 'projection')
        s.ports.records.withdraw(s.scope[change]);
      if (change === 'digest') s.ports.records.withdraw(s.digest);
      return [];
    };
    await assert.rejects(s.run());
    assert.equal(s.sent.length, 0);
  }
});

test('ambiguous or untrusted prior rows block rather than replace a status', async (t) => {
  for (const kind of ['duplicate', 'issuer', 'target', 'signature', 'full', 'malformed'] as const) {
    const s = setup(t);
    if (kind === 'full') s.rows.push(...Array(100).fill({ context: 'other' }));
    else if (kind === 'malformed') s.rows.push({ context: 1 });
    else {
      await s.run();
      const row = s.rows[0];
      if (kind === 'duplicate') s.rows.push({ ...row, context: String(row.context).toUpperCase() });
      if (kind === 'issuer') row.creator = { id: 1 };
      if (kind === 'target') row.target_url = s.scope.origin;
      if (kind === 'signature') row.description = 'v1:bad';
    }
    const count = s.sent.length;
    await assert.rejects(s.run());
    assert.equal(s.sent.length, count);
  }
});

test('no status is sent if it would fill the entire readback page', async (t) => {
  const s = setup(t);
  s.rows.push(...Array(99).fill({ context: 'other' }));
  await assert.rejects(s.run());
  assert.equal(s.sent.length, 0);
});

test('a signature alone cannot backfill an absent publication fence', async (t) => {
  const s = setup(t);
  await s.run();
  const other = makeStore(t);
  initializeRecords(other.ledgerPath, other.checkpointPath);
  s.ports.records = openRecords(other.ledgerPath, other.checkpointPath);
  await assert.rejects(s.run());
  assert.equal(s.ports.records.effect(s.scope.challenge, 'browser.status'), undefined);
  assert.equal(s.sent.length, 1);
});

test('authority changes at final send and after readback prevent confirmation', async (t) => {
  for (const phase of ['before', 'after']) {
    const s = setup(t);
    let checks = 0;
    s.ports.authorize = async () => {
      if (phase === 'before' ? ++checks === 2 : s.sent.length) return null;
      return s.authorization;
    };
    await assert.rejects(s.run());
    assert.equal(s.sent.length, phase === 'before' ? 0 : 1);
    assert.equal(
      s.reopen().effect(s.scope.challenge, 'browser.status')?.state,
      phase === 'before' ? undefined : 'uncertain',
    );
    s.ports.records = s.reopen();
    s.ports.authorize = async () => s.authorization;
    await s.run();
    assert.equal(s.sent.length, 1);
  }
});

function github(t: TestContext, fault = '') {
  const s = setup(t);
  const { scope, ports } = s;
  const repo = 'https://api.github.com/repos/mcteer/turas';
  const calls: { url: string; options: RequestInit }[] = [];
  if (fault !== 'unregistered')
    s.store.addRef({ ref: scope.ref, head: scope.head, writer: 14141920, createdAt: 1 });
  const send: typeof fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    const headers = new Headers({ 'content-type': 'application/json; charset=utf-8' });
    let data: unknown;
    if (url === repo) data = { id: fault === 'repository' ? 1 : 1504831682 };
    else if (url === 'https://api.github.com/user')
      data = { id: fault === 'writer' ? 1 : 14141920 };
    else if (url === `${repo}/git/ref/${scope.ref.slice(5)}`)
      data = {
        ref: scope.ref,
        object: { type: 'commit', sha: fault === 'head' ? 'e'.repeat(40) : scope.head },
      };
    else if (url === `${repo}/commits/${scope.head}/statuses?per_page=100`) {
      if (fault === 'pagination') headers.set('link', 'next');
      data = s.rows;
    } else if (url === `${repo}/statuses/${scope.head}`) {
      await ports.post(scope.head, JSON.parse(String(options.body)), s.controller.signal);
      data = s.rows[0];
    } else throw Error('unexpected URL');
    if (fault === 'transport') throw Error('private supplier detail');
    if (fault === 'location') headers.set('location', 'https://example.org');
    const text =
      fault === 'ambiguous' && url === repo
        ? '{"id":1,"\\u0069d":1504831682}'
        : fault === 'large'
          ? ' '.repeat(1024 * 1024) + JSON.stringify(data)
          : JSON.stringify(data);
    const response = new Response(text, { status: options.method === 'POST' ? 201 : 200, headers });
    if (fault === 'followed') Object.defineProperty(response, 'redirected', { value: true });
    return Object.defineProperty(response, 'url', {
      value: fault === 'redirect' ? 'https://example.org' : url,
    });
  };
  const live = githubBrowserStatusPorts(
    'offline-fixture',
    { loadKey: () => ports.key, findRef: (r) => s.store.findRef(r) },
    ports.records,
    ports.authorize,
    send,
  );
  return {
    ...s,
    calls,
    live,
    run: () => publishBrowserStatus(scope, 0, s.digest, live, s.controller.signal, attempt),
  };
}

// An OS pipe is not Node's default socketpair. Run in a separate process so
// the test never touches the test runner's own descriptor 3 or real network.
function installed(
  input: string | Buffer,
  mode: 'pipe' | 'stdin' | 'file' | 'aborted' | 'stalled' = 'pipe',
) {
  const script = `
    import { githubCliBrowserStatusPorts } from ${JSON.stringify(new URL('../browser-status.ts', import.meta.url).href)};
    import { generateKeyPairSync } from 'node:crypto';
    let calls = 0;
    globalThis.fetch = async (url, options) => {
      calls++;
      if (url !== 'https://api.github.com/repos/mcteer/turas/commits/' + 'a'.repeat(40) + '/statuses?per_page=100' ||
          options.redirect !== 'error' || options.credentials !== 'omit' ||
          new Headers(options.headers).get('authorization') !== 'Bearer offline-fixture') throw Error('unexpected request');
      return Object.defineProperty(Response.json([]), 'url', {value: url});
    };
    const store = {loadKey: () => generateKeyPairSync('ed25519').privateKey, findRef: () => null};
    const signal = ${mode === 'aborted' ? 'AbortSignal.abort()' : mode === 'stalled' ? 'AbortSignal.timeout(50)' : 'AbortSignal.timeout(2000)'};
    try {
      const ports = await githubCliBrowserStatusPorts(store, {}, signal);
      await ports.read('a'.repeat(40), signal);
      console.log(Object.keys(ports).sort().join(','), calls);
    } catch (error) {
      console.log(error.message, calls);
    }
  `;
  const redirect = mode === 'stdin' ? '3<&0' : mode === 'file' ? '3</dev/null' : '3<&0 </dev/null';
  const relay =
    mode === 'stalled'
      ? 'process.stdin.pipe(process.stdout, {end: false}); setTimeout(() => {}, 500)'
      : 'process.stdin.pipe(process.stdout)';
  const result = spawnSync(
    '/bin/sh',
    [
      '-c',
      `"$1" -e "$2" | "$1" --input-type=module -e "$3" ${redirect}`,
      'sh',
      process.execPath,
      relay,
      script,
    ],
    {
      input,
      timeout: 5000,
      encoding: 'utf8',
      env: {},
    },
  );
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  return result.stdout.trim();
}

test('installed transport accepts only the supervisor pipe and supplies no ledger or authorization callback', () => {
  assert.equal(installed('offline-fixture'), 'key,post,read,scope 1');
});

test('invalid, aliased or aborted supervisor input fails before network with no diagnostic detail', () => {
  for (const input of [
    '',
    'offline-fixture\n',
    'other extra',
    'x'.repeat(4097),
    Buffer.from([0xff]),
  ])
    assert.equal(installed(input), 'Browser status unavailable 0');
  for (const mode of ['stdin', 'file', 'aborted', 'stalled'] as const)
    assert.equal(installed('offline-fixture', mode), 'Browser status unavailable 0', mode);
});

test('the transport refuses a direct status send without its pending ledger reservation', async (t) => {
  const s = github(t);
  const body = {
    context: `turas/webkit/${s.scope.challenge}`,
    state: 'success' as const,
    description: `v1:${'a'.repeat(43)}:${'b'.repeat(86)}`,
  };
  await assert.rejects(s.live.post(s.scope.head, body, s.controller.signal));
  assert.equal(s.calls.length, 0);
  await s.run();
  await assert.rejects(s.live.post(s.scope.head, body, s.controller.signal));
  assert.equal(s.sent.length, 1);
});

test('authenticated GitHub adapter sends only a signed admission to the exact commit, once', async (t) => {
  const s = github(t);
  assert.equal((await s.run()).id, 91);
  assert.equal((await s.run()).id, 91);
  const writes = s.calls.filter((c) => c.options.method === 'POST');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].url, `https://api.github.com/repos/mcteer/turas/statuses/${s.scope.head}`);
  assert.deepEqual(JSON.parse(String(writes[0].options.body)), s.sent[0]);
  for (const { options } of s.calls) {
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.credentials, 'omit');
    assert.ok(options.signal);
    assert.equal(new Headers(options.headers).get('authorization'), 'Bearer offline-fixture');
  }
});

test('unregistered, wrong issuer, drift, unsafe response or supplier failure cannot publish or leak details', async (t) => {
  for (const fault of [
    'unregistered',
    'repository',
    'writer',
    'head',
    'redirect',
    'followed',
    'location',
    'pagination',
    'transport',
    'large',
    'ambiguous',
  ]) {
    const s = github(t, fault);
    await assert.rejects(s.run(), { message: 'Browser status unavailable' });
    assert.equal(s.calls.filter((c) => c.options.method === 'POST').length, 0, fault);
  }
});

test('missing admission fails before the native setup and WebKit time reserve', async (t) => {
  const s = setup(t);
  const route = { ref: s.scope.ref, object: { type: 'commit', sha: s.scope.head } };
  const waits: number[] = [];
  const events: string[] = [];
  await assert.rejects(
    gateBrowser(s.scope.projection, s.scope.origin, {
      signal: s.controller.signal,
      emit: (line) => events.push(line),
      pause: async (ms) => {
        waits.push(ms);
      },
      launch: async () => assert.fail('unexpected launch'),
      get: async (path) => (path === '/git/matching-refs/heads/ci/managed/' ? [route] : []),
    }),
    /controller unavailable/,
  );
  assert.equal(events.length, 1);
  assert.equal(waits.length, 53);
  // No real sleeps: each requested delay is relative to the same start time.
  assert.ok(Math.max(...waits) <= 480_000);
});

test('the native gate consumes the bound status, not a claim of completed WebKit work', async (t) => {
  const s = setup(t);
  const events: string[] = [];
  const route = { ref: s.scope.ref, object: { type: 'commit', sha: s.scope.head } };
  const exit = await gateBrowser(s.scope.projection, s.scope.origin, {
    signal: s.controller.signal,
    emit: (line) => events.push(line),
    pause: async () => assert.fail('unexpected wait'),
    launch: async () => {
      events.push('launch');
    },
    async get(path) {
      if (path === '/git/matching-refs/heads/ci/managed/') return [route];
      if (path === `/git/ref/${s.scope.ref.slice(5)}`) return route;
      assert.equal(path, `/commits/${s.scope.head}/statuses?per_page=100`);
      const challenge = events[0].split(' ')[1];
      s.scope.challenge = challenge;
      s.authorization.scope.challenge = challenge;
      await s.run();
      return structuredClone(s.rows);
    },
  });
  assert.equal(exit, 0);
  assert.deepEqual(events, [
    `TURAS_WEBKIT_REQUEST_V1 ${s.scope.challenge} ${s.scope.projection}`,
    `TURAS_WEBKIT_GATE_V1 ${s.digest}`,
    'launch',
  ]);
});

test('reject malformed or extended scopes before invoking a protected port', async (t) => {
  const s = setup(t);
  let calls = 0;
  s.ports.scope = async () => {
    calls++;
    return s.live;
  };
  for (const change of [
    { origin: 'https://example.org' },
    { origin: `${s.scope.origin}/?private=1` },
    { head: 'not-a-commit' },
    { challenge: '' },
    { projection: 'unbound' },
    { internal: 'unexpected' },
  ]) {
    await assert.rejects(
      publishBrowserStatus(
        { ...s.scope, ...change },
        0,
        s.digest,
        s.ports,
        s.controller.signal,
        attempt,
      ),
    );
  }
  assert.equal(calls, 0);
  assert.equal(s.sent.length, 0);
});

test('terminal browser proof requires a confirmed, current success for the exact attempt and gate', async (t) => {
  for (const exit of [0, 1, 2] as const) {
    const s = setup(t, exit);
    const verify = (id = attempt, digest = s.digest) =>
      verifyBrowserReceipt(s.reopen(), id, s.scope.challenge, digest);
    assert.throws(() => verify());
    await s.run();
    if (exit !== 0) {
      assert.throws(() => verify());
      continue;
    }
    verify();
    assert.throws(() => verify('b'.repeat(64)));
    assert.throws(() => verify(attempt, 'e'.repeat(64)));
    s.ports.records.withdraw(s.digest);
    assert.throws(() => verify());
  }
});
