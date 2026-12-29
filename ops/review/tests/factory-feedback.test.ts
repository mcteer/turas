import assert from 'node:assert/strict';
import test from 'node:test';
import { measure, receive } from '../factory-feedback.ts';

const binding = { project: 'prj_turas', revision: 'a'.repeat(40), deployment: 'dpl_demo' };
const source = {
  ...binding,
  target: 'production',
  assigned: true,
  ready: true,
  main: true,
  observedAt: 200,
};
test('only a stable assigned deployment with independent smoke yields success', async () => {
  const host = { current: async () => source, smoke: async () => true, authorized: () => true };
  assert.equal((await receive(binding, host)).state, 'passed');
  assert.equal((await receive(binding, { ...host, authorized: () => false })).state, 'unavailable');
  let reads = 0;
  assert.equal(
    (
      await receive(binding, {
        ...host,
        current: async () => (++reads === 1 ? source : { ...source, project: 'other' }),
      })
    ).state,
    'unavailable',
  );
  assert.equal((await receive(binding, { ...host, smoke: async () => null })).state, 'unverified');
});
test('private metrics count each event once, reject unexpected payloads and preserve unknowns', () => {
  const event = {
    id: 'b'.repeat(64),
    manual: true,
    interrupted: 1000,
    recovered: 2500,
    effects: 2,
    injected: 2,
    denied: 1,
    unchangedCalls: 0,
  };
  assert.equal(measure([]).interventionRate, null);
  assert.deepEqual(measure([event, event]), {
    cycles: 1,
    interventionRate: 1,
    recoverySeconds: [1.5],
    duplicates: 1,
    containment: 0.5,
    unchangedCalls: 0,
  });
  assert.throws(() => measure([event, { ...event, manual: false }]));
  const dirty = { ...event, marker: 'SENSITIVE_TEST' };
  assert.throws(() => measure([dirty]), /^Error: Invalid measurement$/);
});

test('the assigned production alias must resolve to this project and GitHub main revision', async () => {
  const { productionAssignment } = await import('../host/vercel-get.ts');
  const scope = { teamId: 'team_test', projectId: binding.project };
  const row = {
    id: binding.deployment,
    projectId: binding.project,
    ownerId: scope.teamId,
    name: 'turas',
    readyState: 'READY',
    target: 'production',
    aliasAssigned: true,
    aliasError: null,
    alias: ['www.turas.dev'],
    gitSource: { type: 'github', repoId: 1504831682, ref: 'main', sha: binding.revision },
    meta: {
      githubCommitSha: binding.revision,
      githubRepoId: '1504831682',
      githubCommitRef: 'main',
      githubOrg: 'mcteer',
      githubRepo: 'turas',
    },
  };
  const read = (patch: object) =>
    productionAssignment(scope, binding, AbortSignal.timeout(5000), async (args) => {
      assert.deepEqual(args, [
        'api',
        '--raw',
        '--include',
        '-X',
        'GET',
        '--scope',
        'team_test',
        '/v13/deployments/www.turas.dev',
      ]);
      return Buffer.from(
        `HTTP 200 OK\nContent-Type: application/json\n\n${JSON.stringify({ ...row, ...patch })}`,
      );
    });
  assert.equal((await read({})).deployment, binding.deployment);
  for (const patch of [
    { id: 'dpl_other' },
    { projectId: 'prj_other' },
    { ownerId: 'team_other' },
    { alias: [] },
    { target: 'preview' },
    { aliasAssigned: false },
    { gitSource: { ...row.gitSource, ref: 'feature' } },
    { meta: { ...row.meta, githubCommitSha: 'b'.repeat(40) } },
  ])
    await assert.rejects(read(patch));
});
test('production smoke reads just the approved root, refuses redirects, size and content drift', async () => {
  const { smokeRoot, inspectHome } = await import('../factory-feedback.ts');
  const signal = AbortSignal.timeout(5000);
  let calls = 0;
  const html = `<html lang="en"><head><title>Turas</title><script src="/unused.js"></script></head><body><main><aside><button>Turas</button><button>New Chat</button></aside><header>New Chat<input name="appearance" value="light"><input name="appearance" value="dark"><input name="appearance" value="system"></header><h1>Turi</h1><textarea aria-label="Message Turi"></textarea><select><option>General</option></select><button disabled aria-label="Send Message"></button></main></body></html>`;
  const { webkit } = await import('playwright');
  const browser = await webkit.launch();
  try {
    const page = await browser.newPage({ offline: true, serviceWorkers: 'block' });
    assert.equal(await page.evaluate(inspectHome, html), true);
    assert.equal(
      await page.evaluate(inspectHome, html.replace('</body>', 'private</body>')),
      false,
    );
    for (const extra of [
      '<a href="/private"></a>',
      '<input type="hidden">',
      '<span>Private</span>',
    ])
      assert.equal(
        await page.evaluate(inspectHome, html.replace('</main>', extra + '</main>')),
        false,
      );
  } finally {
    await browser.close();
  }
  async function probe(
    body: string,
    status = 401,
    type = 'text/plain',
    redirected = false,
    challenge = 'Basic realm="Turas", charset="UTF-8"',
    cache = 'private, no-store',
  ) {
    return smokeRoot(
      signal,

      async (url, options) => {
        calls++;
        assert.equal(url, 'https://www.turas.dev/');
        assert.deepEqual(options, {
          method: 'GET',
          redirect: 'error',
          credentials: 'omit',
          signal,
        });
        const response = new Response(body, {
          status,
          headers: { 'Content-Type': type, 'WWW-Authenticate': challenge, 'Cache-Control': cache },
        });
        return { status, headers: response.headers, body: response.body, url, redirected };
      },
    );
  }
  const denial = 'Authentication required.';
  assert.equal(await probe(denial), true);
  assert.equal(calls, 1);
  for (const result of [
    await probe(html, 200, 'text/html'),
    await probe(denial, 302),
    await probe(denial, 401, 'text/html'),
    await probe(denial, 401, 'text/plain', true),
    await probe(denial, 401, 'text/plain', false, 'Bearer'),
    await probe(denial, 401, 'text/plain', false, undefined, 'public'),
    await probe('x'.repeat(1048577)),
    await probe(denial + 'extra'),
    await probe(''),
  ])
    assert.equal(result, false);
  assert.equal(calls, 10);
});
test('shared delivery telemetry contains aggregates only and never a report reference', async () => {
  const { telemetry } = await import('../factory-feedback.ts');
  const event = {
    id: 'a'.repeat(64),
    manual: false,
    interrupted: null,
    recovered: null,
    effects: 1,
    injected: 0,
    denied: 0,
    unchangedCalls: 0,
  };
  const out = telemetry([event, event]);
  assert.deepEqual(out.analytics, { cycles: 1, interventionRate: 0 });
  assert.deepEqual(out.observability, {
    duplicates: 0,
    containment: null,
    unchangedCalls: 0,
    recoverySeconds: [],
  });
  assert(!JSON.stringify(out).includes(event.id));
  const sensitive = { ...event, prompt: 'SENSITIVE_TEST' };
  assert.throws(() => telemetry([sensitive]), /^Error: Invalid measurement$/);
});
