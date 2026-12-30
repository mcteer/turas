import assert from 'node:assert/strict';
import test from 'node:test';
import { withViewHost } from '../integration/view-host.ts';

test('only same-origin read requests reach the bound fixture session', async () => {
  let reads = 0;
  await withViewHost(
    async (_request, send) => {
      reads++;
      send({ status: 'unavailable' });
    },
    async (origin) => {
      const headers = { 'Content-Type': 'application/json', Origin: origin };
      const body = JSON.stringify({ version: 1, action: 'directory' });
      const url = `${origin}/view`;
      for (const request of [
        { method: 'GET' },
        { method: 'POST', headers: { ...headers, Origin: 'https://example.invalid' }, body },
        { method: 'POST', headers, body: '{}' },
        { method: 'POST', headers, body: ' '.repeat(65537) },
      ]) {
        const result = await fetch(url, request);
        assert.ok(result.status >= 400);
      }
      assert.equal(reads, 0);
      const result = await fetch(url, { headers, method: 'POST', body });
      assert.equal(result.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await result.json(), { status: 'unavailable' });
      assert.equal(reads, 1);
    },
  );
});

test('the isolated browser forwards only application pages and flat compiled chunks', async () => {
  const { fixtureTarget } = await import('../integration/view-join.ts');
  for (const path of [
    '/',
    '/customer-profiles',
    '/customer-profile-details?id=example',
    '/_next/static/chunks/a-0.js',
    '/_next/static/chunks/a_1.css',
  ])
    assert.ok(fixtureTarget(path));
  for (const path of [
    '/session',
    '/_next/static/chunks/../other.js',
    '/_next/static/chunks/%2e%2e/a.js',
    '/_next/static/chunks/nested/a.css',
    '/_next/static/chunks/a.js.map',
    '//other.invalid',
  ])
    assert.ok(!fixtureTarget(path));
});
