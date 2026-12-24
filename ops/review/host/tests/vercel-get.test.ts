import assert from 'node:assert/strict';
import test from 'node:test';
import { vercelGet } from '../driver.ts';
import { response } from './host-fixture.ts';

test('parses JSON through an authenticated single-send', async () => {
  const calls: Array<[string, RequestInit | undefined]> = [];
  const get = vercelGet('tok', 'team_test1', (async (
    url: string | URL | Request,
    init?: RequestInit,
  ) => {
    calls.push([String(url), init]);
    return response(200, { ok: 1 });
  }) as typeof fetch);
  const out = await get('/v1/vercel-ci/invocations/inv_1', AbortSignal.timeout(1_000));
  assert.deepEqual(out, { ok: 1 });
  assert.equal(calls.length, 1);
  const [url, init] = calls[0];
  // Provider resources are team-scoped; the read must carry the owning team.
  assert.equal(url, 'https://api.vercel.com/v1/vercel-ci/invocations/inv_1?teamId=team_test1');
  assert.equal(init?.redirect, 'error');
  const headers = init?.headers as Record<string, string>;
  assert.equal(headers.authorization, 'Bearer tok');
});

test('keeps an existing query while adding the team scope', async () => {
  const calls: string[] = [];
  const get = vercelGet('tok', 'team_test1', (async (url: string | URL | Request) => {
    calls.push(String(url));
    return response(200, {});
  }) as typeof fetch);
  await get('/v1/vercel-ci/invocations/inv_1/tree?attempt=1', AbortSignal.timeout(1_000));
  const url = new URL(calls[0]);
  assert.equal(url.pathname, '/v1/vercel-ci/invocations/inv_1/tree');
  assert.equal(url.searchParams.get('attempt'), '1');
  assert.equal(url.searchParams.get('teamId'), 'team_test1');
});

test('rejects an invalid team scope before sending', async () => {
  let sent = 0;
  const get = vercelGet('tok', 'user_wrong', (async () => {
    sent += 1;
    return response(200, {});
  }) as typeof fetch);
  await assert.rejects(get('/v1/x', AbortSignal.timeout(1_000)), /team invalid/);
  assert.equal(sent, 0);
});

test('rejects non-OK responses', async () => {
  const get = vercelGet('tok', 'team_test1', (async () =>
    response(404, {})) as unknown as typeof fetch);
  await assert.rejects(get('/v1/x', AbortSignal.timeout(1_000)), /returned 404/);
});

test('rejects malformed provider paths', async () => {
  const get = vercelGet('tok', 'team_test1', (async () =>
    response(200, {})) as unknown as typeof fetch);
  for (const path of ['', 'v1/x', '//evil.example/x', '/x/../y']) {
    await assert.rejects(get(path, AbortSignal.timeout(1_000)), /path invalid/);
  }
});

test('enforces the response byte cap', async () => {
  const big = Buffer.alloc(4 * 1024 * 1024 + 1, 0x61);
  const get = vercelGet(
    'tok',
    'team_test1',
    (async () =>
      ({
        ok: true,
        status: 200,
        body: (async function* () {
          yield big;
        })(),
      }) as unknown as Response) as unknown as typeof fetch,
  );
  await assert.rejects(get('/v1/big', AbortSignal.timeout(5_000)), /byte cap/);
});

test('honors cancellation before sending', async () => {
  let sent = 0;
  const get = vercelGet('tok', 'team_test1', (async () => {
    sent += 1;
    return response(200, {});
  }) as typeof fetch);
  await assert.rejects(get('/v1/x', AbortSignal.abort()));
  assert.equal(sent, 0);
});
