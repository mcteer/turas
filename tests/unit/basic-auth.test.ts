import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { allowed, provision } from '../../src/access.ts';

const pairs = ['Admin', 'User', 'Partner'].map((name) => ({ name, password: randomUUID() + ':ä' }));
test('three distinct build accounts, exact password including colon and UTF-8', async () => {
  const config = await provision(pairs);
  for (const { name, password } of pairs) {
    assert.ok(!config.includes(name) && !config.includes(password));
    assert.ok(await allowed({ name, password }, config));
  }
  assert.ok(!(await allowed({ name: pairs[0].name, password: pairs[1].password }, config)));
  assert.ok(!(await allowed({ name: 'other', password: pairs[1].password }, config)));
});
test('missing, damaged, duplicate and incomplete account sets deny access', async () => {
  const valid = pairs[0];
  for (const value of [undefined, '', '{}', '[]', 'null', 'x'.repeat(2000)])
    assert.ok(!(await allowed(valid, value)));
  await assert.rejects(provision(pairs.slice(1)));
  await assert.rejects(provision([pairs[0], pairs[0], pairs[1]]));
  await assert.rejects(provision([...pairs.slice(1), { name: 'bad:name', password: 'x' }]));
});
test('malformed or oversized credentials never grant access', async () => {
  const config = await provision(pairs);
  for (const name of ['', 'a:b', 'a'.repeat(2048)])
    assert.ok(!(await allowed({ name, password: pairs[0].password }, config)));
});
test('a session expires at eight hours and binds to the account bundle and signing key', async () => {
  const { startSession, validSession, sessionSubject, historyAccount } = await import(
    '../../src/access.ts'
  );
  const bundle = await provision(pairs);
  const key = '1'.repeat(64);
  const now = 1_800_000_000;
  const session = await startSession(pairs[0], bundle, key, now);
  assert.ok(session);
  const subject = await sessionSubject(session, bundle, key, now);
  assert.equal(subject, bundle.split(':')[0]);
  const registry = JSON.stringify(
    bundle.split(',').map((entry, index) => ({
      subject: entry.split(':')[0],
      password: String(index).repeat(64),
    })),
  );
  // One stale account must invalidate the entire binding, including the reviewer.
  const entries = JSON.parse(registry);
  const stale = JSON.stringify([
    entries[0],
    entries[1],
    { ...entries[2], subject: 'a'.repeat(64) },
  ]);
  assert.equal(historyAccount(subject, bundle, stale), null);
  assert.equal(historyAccount(subject, undefined, registry), null);
  assert.equal(
    historyAccount(subject, bundle.split(',').reverse().join(','), registry)?.user,
    'turas_build_reviewer',
  );
  assert.equal(
    historyAccount(subject, bundle, JSON.stringify([entries[0], entries[1], entries[1]])),
    null,
  );
  assert.equal(historyAccount(subject, bundle, registry)?.user, 'turas_build_reviewer');
  assert.equal(
    historyAccount(await sessionSubject(session, bundle, key, now + 28800), bundle, registry),
    null,
  );
  assert.equal(historyAccount(subject, bundle, registry.slice(1)), null);
  assert.equal(
    historyAccount(bundle.split(',')[2].split(':')[0], bundle, registry)?.user,
    'turas_build_member2',
  );
  assert.ok(await validSession(session, bundle, key, now + 28799));
  assert.ok(!(await validSession(session, bundle, key, now + 28800)));
  assert.ok(!(await validSession(session, bundle, '2'.repeat(64), now)));
  assert.ok(!(await validSession(session, await provision(pairs), key, now)));
  assert.ok(!(await validSession('invalid', bundle, key, now)));
  assert.ok(!(await startSession(pairs[0], bundle, '', now)));
  assert.ok(!(await startSession({ name: pairs[0].name, password: 'wrong' }, bundle, key, now)));
});

test('development can recover after missing accounts are configured', async () => {
  const { configuration } = await import('../../src/access.ts');
  const original = process.env;
  try {
    process.env = { NODE_ENV: 'development' };
    await assert.rejects(configuration());
    for (const { name, password } of pairs) {
      process.env[name.toUpperCase() + '_USERNAME'] = name;
      process.env[name.toUpperCase() + '_PASSWORD'] = password;
    }
    const current = await configuration();
    assert.ok(await allowed(pairs[0], current.bundle));
    assert.deepEqual(await configuration(), current);
  } finally {
    process.env = original;
    Reflect.deleteProperty(globalThis, 'turasDevelopment');
  }
});

test('shared password limit requires an explicit allow and sends only the platform IP', async (t) => {
  const { passwordLimit } = await import('../../src/access.ts');
  const original = process.env;
  const ip = '192.0.2.7';
  const incoming = new Headers({
    'x-real-ip': ip,
    host: 'other.invalid',
    cookie: 'unrelated',
    authorization: 'unrelated',
  });
  let status = 204;
  const requests: Request[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push(new Request(url, init));
    if (!status) throw Error('unavailable');
    return new Response(null, { status });
  });
  try {
    process.env = { NODE_ENV: 'production' };
    assert.equal(await passwordLimit(new Headers()), 503);
    assert.equal(await passwordLimit(new Headers({ 'x-real-ip': 'invalid' })), 503);
    assert.equal(requests.length, 0);
    assert.equal(await passwordLimit(incoming), 200);
    const request = requests[0];
    assert.equal(
      request.url,
      'https://www.turas.dev/.well-known/vercel/rate-limit-api/turas-password',
    );
    assert.equal(request.redirect, 'manual');
    assert.ok(request.headers.get('x-vercel-rate-limit-key')?.startsWith(ip + '-'));
    assert.ok(!JSON.stringify([...request.headers]).includes('unrelated'));
    for (status of [429, 403, 404, 500, 0]) {
      assert.equal(await passwordLimit(incoming), status === 429 ? 429 : 503);
    }
    process.env = { NODE_ENV: 'development' };
    assert.equal(await passwordLimit(incoming), 503);
    assert.equal(requests.length, 6);
  } finally {
    process.env = original;
  }
});

test('Preview requires a signed CI assertion for this project, repository, task, ref and deployment', async (t) => {
  const { previewClaims, previewSession, sessionSubject } = await import('../../src/access.ts');
  const claims = {
    owner_id: 'team_0749UEimtvZX3pzATqdf9gLx',
    repository_id: 'github:1504831682',
    ref: 'refs/heads/feature',
    task: '//#ci:webkit',
    invocation_id: 'invo1_example',
  };
  assert.ok(previewClaims(claims, 'feature'));
  for (const key of Object.keys(claims)) {
    assert.ok(!previewClaims({ ...claims, [key]: 'other' }, 'feature'));
  }
  assert.ok(!previewClaims(claims, 'main'));
  assert.ok(!previewClaims({ ...claims, ref: 'refs/heads/main' }, 'main'));

  const { SignJWT, generateKeyPair, exportJWK } = await import('jose');
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = await exportJWK(publicKey);
  const original = process.env;
  const host = 'turas-a1b2c3d4e-turas-6e414af3.vercel.app';
  const audience = 'https://' + host;
  const issuer = 'https://oidc.vercel.com/~vercel-ci';
  const sign = (aud: string, exp: string, iss = issuer) =>
    new SignJWT({ ...claims, act: { sub: 'synthetic' } })
      .setProtectedHeader({ alg: 'RS256' })
      .setIssuedAt()
      .setIssuer(iss)
      .setSubject('ci')
      .setAudience(aud)
      .setExpirationTime(exp)
      .sign(privateKey);
  const token = await sign(audience, '5m');
  t.mock.method(globalThis, 'fetch', async (url: string | URL) => {
    assert.equal(String(url), 'https://oidc.vercel.com/.well-known/jwks');
    return Response.json({ keys: [jwk] });
  });
  try {
    process.env = {
      ...original,
      VERCEL: '1',
      VERCEL_ENV: 'preview',
      VERCEL_URL: host,
      VERCEL_PROJECT_ID: 'prj_QA7qjF0H4M9rwVb4sPJlgsK7IQc0',
      VERCEL_GIT_REPO_ID: '1504831682',
      VERCEL_GIT_COMMIT_REF: 'feature',
    };
    assert.ok(await previewSession(token, host));
    assert.equal(await sessionSubject(token, undefined, undefined), null);
    assert.equal(await previewSession(token, 'www.turas.dev'), false);
    for (const invalid of [
      token + '.',
      await sign(audience, '-1s'),
      await sign('other', '5m'),
      await sign(audience, '5m', 'other'),
    ]) {
      assert.equal(await previewSession(invalid, host), false);
    }
    process.env.VERCEL_ENV = 'production';
    assert.equal(await previewSession(token, host), false);
    assert.equal(await sessionSubject(token, undefined, undefined), null);
  } finally {
    process.env = original;
  }
});
