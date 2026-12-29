import assert from 'node:assert/strict';
import test from 'node:test';
import { observeCi } from '../factory-status.ts';

const pin = { pr: 18, head: 'a'.repeat(40), base: 'b'.repeat(40) };
const repo = { full_name: 'mcteer/turas' };
const pr = {
  state: 'open',
  number: 18,
  base: { repo, ref: 'main', sha: pin.base },
  head: { repo, sha: pin.head },
};
const status = {
  context: 'Vercel CI',
  id: 42,
  state: 'success',
  url: `https://api.github.com/repos/mcteer/turas/statuses/${pin.head}`,
  creator: { type: 'Bot', login: 'vercel[bot]', id: 35613825 },
  target_url: 'https://vercel.com/turas-6e414af3/~/ci/abc',
};
const read = (rows: unknown, after: unknown = pr) => {
  let seen = false;
  return async (path: string) => {
    if (path === 'pulls/18') {
      if (seen) return after;
      seen = true;
      return pr;
    }
    assert.equal(path, `commits/${pin.head}/statuses?per_page=100`);
    return rows;
  };
};
test('read only the latest Vercel publication on the current head', async () => {
  assert.deepEqual(await observeCi(pin, read([{ ...status, context: 'Vercel' }, status])), {
    head: pin.head,
    statusId: 42,
    invocationId: 'abc',
  });
  for (const state of ['pending', 'failure', 'error', 'unknown'])
    assert.equal(await observeCi(pin, read([{ ...status, id: 43, state }, status])), null);
});
test('reject wrong publisher, URL, SHA, malformed or missing status', async () => {
  for (const change of [
    { creator: null },
    { creator: { ...status.creator, id: 8329 } },
    { target_url: `${status.target_url}?x` },
    { target_url: status.target_url.replace('vercel.com', 'example.org') },
    { url: status.url.replace(pin.head, pin.base) },
    { id: 0 },
    { context: 'vercel ci' },
  ])
    assert.equal(await observeCi(pin, read([{ ...status, ...change }, status])), null);
  for (const rows of [[], null, [null, status], {}])
    assert.equal(await observeCi(pin, read(rows)), null);
});
test('hold on withdrawal, inaccessible GitHub or a moving PR', async () => {
  for (const change of [
    { state: 'closed' },
    { number: 19 },
    { base: { ...pr.base, ref: 'other' } },
    { base: { ...pr.base, sha: pin.head } },
    { head: { ...pr.head, sha: pin.base } },
    { head: { ...pr.head, repo: null } },
  ])
    assert.equal(await observeCi(pin, read([status], { ...pr, ...change })), null);
  assert.equal(
    await observeCi(pin, async () => {
      throw Error('unavailable');
    }),
    null,
  );
  assert.equal(await observeCi({ ...pin, head: 'main' }, read([status])), null);
});

import { productionCi, workflowCi } from '../factory-status.ts';

test('only a Production workload can request a scoped app token and read one repository', async () => {
  const env = {
    VERCEL_ENV: 'production',
    VERCEL_OIDC_TOKEN: 'synthetic',
    connector: 'scl_fixture',
  };
  const calls: string[] = [];
  const send = async (url: string, init: RequestInit) => {
    calls.push(url);
    assert.equal(init.redirect, 'error');
    assert.equal(init.cache, 'no-store');
    if (url === 'https://api.vercel.com/v1/connect/token/scl_fixture') {
      assert.equal(init.method, 'POST');
      assert.deepEqual(JSON.parse(String(init.body)), {
        subject: { type: 'app' },
        scopes: ['pull_requests:read', 'statuses:read'],
      });
      return Response.json({ token: 'example', expiresAt: Date.now() + 60_000 });
    }
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer example');
    if (url === 'https://api.github.com/installation/repositories?per_page=2')
      return Response.json({ total_count: 1, repositories: [repo] });
    if (url === 'https://api.github.com/repos/mcteer/turas/pulls/18') return Response.json(pr);
    assert.equal(
      url,
      `https://api.github.com/repos/mcteer/turas/commits/${pin.head}/statuses?per_page=100`,
    );
    return Response.json([status]);
  };
  const signal = AbortSignal.timeout(5000);
  assert.equal(await productionCi(pin, { ...env, VERCEL_ENV: 'preview' }, signal, send), null);
  assert.equal(calls.length, 0);
  assert.equal((await productionCi(pin, env, signal, send))?.statusId, 42);
  assert.equal(calls.length, 5);
  calls.length = 0;
  let reads = 0;
  const identity = () => {
    reads++;
    return 'synthetic-request';
  };
  assert.equal(await workflowCi(pin, 'preview', env.connector, signal, identity, send), null);
  assert.equal(reads, 0);
  assert.equal(
    await workflowCi(
      pin,
      'production',
      env.connector,
      signal,
      () => {
        throw Error('Missing context');
      },
      send,
    ),
    null,
  );
  assert.equal(calls.length, 0);
  const observed = await workflowCi(
    pin,
    'production',
    env.connector,
    signal,
    identity,
    async (url, init) => {
      if (url.includes('/connect/'))
        assert.equal(new Headers(init.headers).get('authorization'), 'Bearer synthetic-request');
      return send(url, init);
    },
  );
  assert.equal(reads, 1);
  assert.equal(observed?.statusId, 42);
  assert.equal(calls.length, 5);
  assert.equal(
    await productionCi(pin, env, signal, async (url, init) =>
      url.includes('/installation/')
        ? Response.json({ total_count: 2, repositories: [repo, repo] })
        : send(url, init),
    ),
    null,
  );
  assert.equal(
    await productionCi(pin, env, signal, async () => new Response('', { status: 403 })),
    null,
  );
});
