/**
 * Credential-resolution tests (feature 003, R183 repairs #19/#20/#21).
 *
 * Offline by construction: the CLI store and the OAuth refresh endpoint are
 * scripted through AuthPorts, so the refresh gate, the persistence validation
 * and the concurrent-refresher guard are exercised without network or the
 * owner's real credentials.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { type AuthPorts, resolveCredentials, type TokenResponse } from '../vercel-auth.ts';

const MINUTE = 60_000;

type Stored = { token?: string; refreshToken?: string; expiresAt?: Date };
type Persisted = { token: string; expiresAt: Date; refreshToken: string };

/** A linked-project fixture: readProjectScope reads <cwd>/.vercel/project.json. */
function projectDir(t: TestContext): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'vercel-auth-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.vercel'), { recursive: true });
  writeFileSync(
    join(dir, '.vercel', 'project.json'),
    JSON.stringify({
      projectId: 'prj_test123',
      orgId: 'team_test456',
      projectName: 'test-project',
    }),
  );
  return dir;
}

const validTokens = () => ({
  access_token: 'fresh-access',
  expires_in: 3600,
  refresh_token: 'fresh-refresh',
});

/** Scripted auth ports: `store` is the getAuth sequence (the last entry
 * repeats), `refresh` implements each OAuth refresh attempt. */
function makePorts(options: {
  store: Stored[];
  refresh?: (refreshToken: string, attempt: number) => unknown;
}) {
  const persisted: Persisted[] = [];
  const refreshes: string[] = [];
  let storeReads = 0;
  const ports: AuthPorts = {
    getAuth: () => {
      const entry = options.store[Math.min(storeReads, options.store.length - 1)];
      storeReads += 1;
      return entry ?? null;
    },
    oauthRefresh: async (refreshToken: string) => {
      refreshes.push(refreshToken);
      const handler = options.refresh ?? validTokens;
      return (await handler(refreshToken, refreshes.length)) as TokenResponse;
    },
    updateAuthConfig: (config) => {
      persisted.push(config);
    },
  };
  return { ports, persisted, refreshes, reads: () => storeReads };
}

const nearExpiry = (minutes: number): Date => new Date(Date.now() + minutes * MINUTE);

test('refreshes a token whose remaining life is inside the run contract (#19)', async (t) => {
  // A managed run may last up to plan.timeout (30 min); a 20-min token must
  // be refreshed before dispatch, not allowed to expire mid-run.
  const ports = makePorts({
    store: [{ token: 'old-access', refreshToken: 'old-refresh', expiresAt: nearExpiry(20) }],
  });
  const credentials = await resolveCredentials(projectDir(t), ports.ports);
  assert.deepEqual(ports.refreshes, ['old-refresh']);
  assert.equal(credentials.token, 'fresh-access');
  assert.equal(credentials.teamId, 'team_test456');
  assert.equal(credentials.projectId, 'prj_test123');
  assert.equal(ports.persisted.length, 1);
  assert.equal(ports.persisted[0].token, 'fresh-access');
  assert.equal(ports.persisted[0].refreshToken, 'fresh-refresh');
  // The persisted expiry must match the granted lifetime.
  const life = ports.persisted[0].expiresAt.getTime() - Date.now();
  assert.ok(life > 3590_000 && life <= 3600_000, `persisted life ${life} outside granted window`);
});

test('keeps a token whose remaining life covers the run contract (#19 boundary)', async (t) => {
  const ports = makePorts({
    store: [{ token: 'old-access', refreshToken: 'old-refresh', expiresAt: nearExpiry(36) }],
  });
  const credentials = await resolveCredentials(projectDir(t), ports.ports);
  assert.equal(credentials.token, 'old-access');
  assert.deepEqual(ports.refreshes, []);
  assert.deepEqual(ports.persisted, []);
});

test('uses a stored token that carries no expiry unchanged', async (t) => {
  const ports = makePorts({ store: [{ token: 'old-access' }] });
  const credentials = await resolveCredentials(projectDir(t), ports.ports);
  assert.equal(credentials.token, 'old-access');
  assert.deepEqual(ports.refreshes, []);
});

test('rejects malformed refresh responses without touching the store (#20)', async (t) => {
  const malformed: Array<[string, unknown]> = [
    ['null response', null],
    ['blank access_token', { ...validTokens(), access_token: ' \t' }],
    ['blank refresh_token', { ...validTokens(), refresh_token: ' \n' }],
    ['short lifetime', { ...validTokens(), expires_in: 1200 }],
    ['at the refresh boundary', { ...validTokens(), expires_in: 2100 }],
    ['invalid Date', { ...validTokens(), expires_in: 9e12 }],
    ['missing access_token', { expires_in: 3600 }],
    ['empty access_token', { access_token: '', expires_in: 3600 }],
    ['non-string access_token', { access_token: 42, expires_in: 3600 }],
    ['missing expires_in', { access_token: 'fresh-access' }],
    ['zero expires_in', { access_token: 'fresh-access', expires_in: 0 }],
    ['negative expires_in', { access_token: 'fresh-access', expires_in: -1 }],
    ['non-finite expires_in', { access_token: 'fresh-access', expires_in: Number.NaN }],
    ['non-numeric expires_in', { access_token: 'fresh-access', expires_in: '3600' }],
    [
      'non-string refresh_token',
      { access_token: 'fresh-access', expires_in: 3600, refresh_token: 7 },
    ],
    ['empty refresh_token', { access_token: 'fresh-access', expires_in: 3600, refresh_token: '' }],
  ];
  for (const [label, response] of malformed) {
    const ports = makePorts({
      store: [{ token: 'old-access', refreshToken: 'old-refresh', expiresAt: nearExpiry(5) }],
      refresh: () => response,
    });
    await assert.rejects(
      resolveCredentials(projectDir(t), ports.ports),
      /refresh response invalid/,
      `expected rejection for: ${label}`,
    );
    assert.deepEqual(ports.persisted, [], `store mutated for: ${label}`);
  }
});

test('retains the stored refresh token when the response omits it (#20)', async (t) => {
  const ports = makePorts({
    store: [{ token: 'old-access', refreshToken: 'old-refresh', expiresAt: nearExpiry(5) }],
    refresh: () => ({ access_token: 'fresh-access', expires_in: 3600 }),
  });
  const credentials = await resolveCredentials(projectDir(t), ports.ports);
  assert.equal(credentials.token, 'fresh-access');
  assert.equal(ports.persisted.length, 1);
  assert.equal(ports.persisted[0].refreshToken, 'old-refresh');
});

test('adopts a concurrently refreshed store after a failed refresh (#21)', async (t) => {
  // A concurrent refresher (interactive `vercel` CLI on the owner machine)
  // consumed our refresh token and already persisted a healthy replacement:
  // the re-read must adopt it instead of failing the run.
  const ports = makePorts({
    store: [
      { token: 'old-access', refreshToken: 'old-refresh', expiresAt: nearExpiry(5) },
      { token: 'peer-access', refreshToken: 'peer-refresh', expiresAt: nearExpiry(40) },
    ],
    refresh: () => {
      throw Error('invalid_grant: refresh token already used');
    },
  });
  const credentials = await resolveCredentials(projectDir(t), ports.ports);
  assert.equal(credentials.token, 'peer-access');
  assert.deepEqual(ports.refreshes, ['old-refresh']);
  assert.deepEqual(ports.persisted, []);
});

test('retries once against a concurrently rotated refresh token (#21)', async (t) => {
  // The peer rotated the family but its stored token is still inside the
  // margin; exactly one retry against the rotated refresh token is allowed.
  const ports = makePorts({
    store: [
      { token: 'old-access', refreshToken: 'rt-1', expiresAt: nearExpiry(5) },
      { token: 'peer-access', refreshToken: 'rt-2', expiresAt: nearExpiry(5) },
    ],
    refresh: (refreshToken, attempt) => {
      if (attempt === 1) throw Error(`invalid_grant: ${refreshToken} already used`);
      return { access_token: 'fresh-access', expires_in: 3600, refresh_token: 'rt-3' };
    },
  });
  const credentials = await resolveCredentials(projectDir(t), ports.ports);
  assert.equal(credentials.token, 'fresh-access');
  assert.deepEqual(ports.refreshes, ['rt-1', 'rt-2']);
  assert.equal(ports.persisted.length, 1);
  assert.equal(ports.persisted[0].token, 'fresh-access');
});

test('retains the token used for the successful retry when no replacement is returned (#21)', async (t) => {
  const ports = makePorts({
    store: [
      { token: 'old-access', refreshToken: 'rt-1', expiresAt: nearExpiry(5) },
      { token: 'peer-access', refreshToken: 'rt-2', expiresAt: nearExpiry(5) },
    ],
    refresh: (_, attempt) => {
      if (attempt === 1) throw Error('invalid_grant');
      return { access_token: 'fresh-access', expires_in: 3600 };
    },
  });
  await resolveCredentials(projectDir(t), ports.ports);
  assert.deepEqual(ports.refreshes, ['rt-1', 'rt-2']);
  assert.deepEqual(
    ports.persisted.map((entry) => entry.refreshToken),
    ['rt-2'],
  );
});

test('rejects malformed stored credentials without using them', async (t) => {
  for (const entry of [
    { token: ' \t' },
    { token: 'old-access', expiresAt: new Date(NaN) },
    { token: 'old-access', expiresAt: nearExpiry(5), refreshToken: ' \t' },
  ]) {
    const ports = makePorts({ store: [entry] });
    await assert.rejects(resolveCredentials(projectDir(t), ports.ports), /vercel login/);
    assert.deepEqual(ports.refreshes, []);
    assert.deepEqual(ports.persisted, []);
  }
});

test('bounds retries and redacts OAuth failures, including on retry (#21)', async (t) => {
  const original = { token: 'old-access', refreshToken: 'rt-1', expiresAt: nearExpiry(5) };
  for (const peer of [
    original,
    { ...original, refreshToken: 'rt-2' },
    { ...original, refreshToken: '  ' },
    { ...original, token: '  ', expiresAt: nearExpiry(40) },
  ]) {
    const ports = makePorts({
      store: [original, peer],
      refresh: (token) => {
        throw Error(`invalid_grant: ${token}`);
      },
    });
    await assert.rejects(resolveCredentials(projectDir(t), ports.ports), {
      message: 'Vercel token refresh failed; run `vercel login`',
    });
    assert.equal(ports.reads(), 2);
    assert.deepEqual(ports.refreshes, peer.refreshToken === 'rt-2' ? ['rt-1', 'rt-2'] : ['rt-1']);
    assert.deepEqual(ports.persisted, []);
  }
});

test('does not expose CLI store errors', async (t) => {
  for (const operation of ['getAuth', 'updateAuthConfig'] as const) {
    const { ports } = makePorts({
      store: [{ token: 'old-access', refreshToken: 'rt-1', expiresAt: nearExpiry(5) }],
    });
    ports[operation] = () => {
      throw Error('store error: synthetic-secret');
    };
    await assert.rejects(
      resolveCredentials(projectDir(t), ports),
      /^Error: Vercel credentials unavailable; run `vercel login`$/,
    );
  }
});
