import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import test from 'node:test';
import { interact } from './home.spec.ts';

const host = '127.0.0.1';
const startPort = 3000;
export const smokePort = 3109;
const localOrigin = `http://${host}:${smokePort}`;
const excluded = [
  '/design-references/visual-mocks/home.html',
  '/AGENTS.md',
  '/docs/baseline/sources.md',
  '/evidence/inventory.json',
  '/tests/browser/smoke.spec.ts',
  '/src/worker/main.ts',
  '/view',
  '/context-management',
  '/context-management.css',
  '/api/knowledge',
  '/api/research',
  '/tests/browser/research.spec.ts',
  '/tests/integration/migrations/005-research.sql',
  '/tests/integration/migrations/006-research-followups.sql',
  '/tests/integration/migrations/007-delivery.sql',
  '/tests/browser/context-management.tsx',
  '/tests/integration/migrations/004-knowledge.sql',
  '/worker',
  '/reset',
  '/test',
  '/api/worker',
  '/api/reset',
  '/api/test',
  '/api/storage',
];

/** Caller proves local listener ownership or admits the exact CI Preview first. */
export async function assertHomePage(
  inspectAsset: (body: Buffer) => void,
  origin = localOrigin,
  report?: (stage: string) => void,
  localCredentials: { name: string; password: string }[] = [],
) {
  const inspectHosted = (body: Buffer) => {
    inspectAsset(body);
    for (const marker of [
      'x-view-ticket',
      '/private/view-management',
      'Synthetic reviewer',
      'Verify the approver before the Procurement rehearsal.',
      'knowledge.decide(',
      'knowledge.authority(',
      'turi_run.research_charge(',
      'turi_run.public_history(',
      'turi_run.public_finding(',
      'turi_run.withdraw_public(',
      'Evaluate Alder Procurement expansion.',
      'Alder Procurement · Trial only.',
      'Inspect synthetic coverage.',
    ]) {
      assert.equal(body.includes(marker), false, 'isolated knowledge fixture in hosted response');
    }
  };
  const { webkit } = await import('playwright');
  const { assertNoUnexpectedContent, registerSmokeSelector } = await import(
    '../../scripts/baseline/empty-page.ts'
  );
  await registerSmokeSelector();
  report?.('launch');
  const browser = await webkit.launch({ headless: true });
  try {
    // Preview toolbar injection is disabled at project level. Reject all foreign requests.
    report?.('context');
    const context = await browser.newContext({ serviceWorkers: 'block', ignoreHTTPSErrors: false });
    context.setDefaultTimeout(10_000);
    const local = origin === localOrigin;
    assert.equal(localCredentials.length, local ? 3 : 0);
    report?.('anonymous sign-in');
    for (const method of ['GET', 'POST']) {
      const research = await context.request.fetch(origin + '/public-research', {
        method,
        headers: { 'x-turas-research': '1', origin },
        maxRedirects: 0,
      });
      assert.ok([401, 403].includes(research.status()));
      assert.equal((await research.body()).length, 0);
      assert.match(research.headers()['cache-control'], /no-store/);
    }
    for (const path of [
      '/',
      '/customer-profiles',
      '/customer-profile-details',
      '/current-engagements',
      '/engagement-details',
    ]) {
      const reply = await context.request.get(origin + path, { maxRedirects: 0, timeout: 10000 });
      assert.equal(reply.status(), 303);
      assert.equal(new URL(reply.headers().location, origin).href, origin + '/login');
      assert.match(reply.headers()['cache-control'], /no-store/);
      assert.equal(reply.headers()['www-authenticate'], undefined);
      assert.equal(reply.headers()['set-cookie'], undefined);
      const body = await reply.text();
      assert.ok(
        body === '' ||
          body === 'Redirecting...\n' ||
          body === '/login' ||
          body === origin + '/login',
      );
    }
    report?.('excluded routes');
    for (const path of excluded) {
      const result: import('playwright').APIResponse = await context.request.get(origin + path, {
        maxRedirects: 0,
        timeout: 5000,
      });
      assert.equal(result.status(), 404, `unexpected route: ${path}`);
      inspectHosted(await result.body());
    }
    // Expose fixed categories only, never page messages, paths or response content.
    const violations = new Set<string>();
    function violation(reason: string) {
      violations.add(reason);
      report?.([...violations].join(' '));
    }
    await context.routeWebSocket('**/*', async (socket) => {
      violation('socket');
      await socket.close();
    });
    let documentPath = '/login';
    await context.route('**/*', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const allowed =
        request.resourceType() === 'document'
          ? url.href === origin + documentPath
          : url.pathname.startsWith('/_next/static/') &&
            ['script', 'stylesheet', 'font'].includes(request.resourceType());
      if (!allowed || url.origin !== origin || request.method() !== 'GET') {
        if (url.origin !== origin) {
          if (url.origin === 'https://vercel.live') violation('toolbar origin');
          else if (url.hostname.endsWith('.vercel.app')) violation('other deployment');
          else if (url.protocol !== 'https:') violation('non https');
          else violation('foreign origin');
        } else if (request.method() !== 'GET') violation('method');
        else if (url.pathname === '/favicon.ico') violation('favicon');
        else if (url.pathname.startsWith('/_next/')) violation('next resource');
        else if (url.pathname.startsWith('/_vercel/')) violation('vercel resource');
        else violation('other route');
        return route.abort();
      }
      // Inspect the bytes actually served. Never follow redirects around the origin check.
      let reason = 'fetch';
      try {
        const response = await route.fetch({ maxRedirects: 0, timeout: 10000 });
        reason = 'asset status';
        assert.equal(response.status(), 200);
        reason = 'asset inspection';
        inspectHosted(await response.body());
        reason = 'fulfillment';
        await route.fulfill({ response });
      } catch {
        violation(reason);
        await route.abort();
      }
    });
    const page = await context.newPage();
    page.on('pageerror', (error) => {
      violation(
        /hydration|Minified React error #418/i.test(error.message)
          ? 'hydration'
          : /syntax/i.test(error.name)
            ? 'syntax'
            : /chunk/i.test(error.message)
              ? 'chunk'
              : 'page error',
      );
    });
    report?.('login');
    const login = await page.goto(origin + '/login');
    assert.equal(login?.status(), 200);
    assert.match(login.headers()['cache-control'], /no-store/);
    assert.equal(login.headers()['www-authenticate'], undefined);
    assert.equal(await page.locator('form').count(), 1);
    assert.equal(await page.locator('form[method="post"][action="/session"]').count(), 1);
    assert.equal(await page.locator('textarea,iframe,[formaction],a,object,embed').count(), 0);
    assert.equal(await page.getByRole('heading', { name: 'Sign in to Turas' }).count(), 1);
    await page.getByLabel('Username').fill('reader');
    await page.locator('input[name=password]').fill('synthetic');
    await page.getByRole('button', { name: 'Show password' }).click();
    assert.equal(await page.locator('input[name=password]').getAttribute('type'), 'text');
    await page.getByRole('button', { name: 'Hide password' }).click();
    assert.equal(await page.locator('input[name=password]').getAttribute('type'), 'password');
    await assertNoUnexpectedContent(page);
    if (!local) {
      assert.equal(violations.size, 0);
      await context.close();
      return;
    }
    const submit = (form: Record<string, string>, source = origin) =>
      context.request.post(origin + '/session', {
        form,
        headers: { origin: source },
        maxRedirects: 0,
      });
    assert.equal((await submit({ action: 'logout' }, 'https://example.invalid')).status(), 403);
    const unexpectedDestination = await context.request.post(origin + '/session?extra=1', {
      form: { action: 'logout' },
      headers: { origin },
      maxRedirects: 0,
    });
    assert.equal(unexpectedDestination.status(), 400);
    const invalid = await submit({ username: 'unknown', password: 'incorrect' });
    assert.equal(invalid.status(), 303);
    assert.equal(new URL(invalid.headers().location, origin).href, origin + '/login?error=1');
    assert.equal((await context.cookies()).length, 0);
    assert.equal((await submit({ username: 'x', password: 'x'.repeat(4100) })).status(), 413);
    assert.equal((await submit({ action: 'unexpected' })).status(), 400);
    for (const { name, password } of localCredentials) {
      const signed = await submit({ username: name, password });
      assert.equal(signed.status(), 303);
      assert.equal(new URL(signed.headers().location, origin).href, origin + '/');
      const [cookie] = await context.cookies();
      assert.ok(cookie?.httpOnly && cookie.sameSite === 'Lax');
      const reply: import('playwright').APIResponse = await context.request.get(origin + '/', {
        maxRedirects: 0,
      });
      assert.equal(reply.status(), 200);
      inspectHosted(await reply.body());
    }
    documentPath = '/';
    if (!violations.size) report?.('navigation');
    const response = await page.goto(`${origin}/`);
    if (!violations.size) report?.('document');
    assert.equal(response?.status(), 200);
    assert.match(response.headers()['content-type'] ?? '', /^text\/html(?:;|$)/i);
    assert.equal(
      response.headers()['strict-transport-security'],
      'max-age=63072000; includeSubDomains',
    );
    function nonce(headers: Record<string, string>) {
      const match =
        /^default-src 'self'; script-src 'self' 'nonce-([A-Za-z0-9+/]{48})'; style-src 'self' 'nonce-\1'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'$/.exec(
          headers['content-security-policy'],
        );
      assert.ok(match, 'unexpected shell CSP');
      assert.match(headers['cache-control'], /(?:^|,)\s*no-store\s*(?:,|$)/i);
      return match[1];
    }
    const firstNonce = nonce(response.headers());
    const second = await context.request.get(origin + '/', {
      maxRedirects: 0,
      timeout: 10000,
    });
    assert.equal(second.status(), 200);
    inspectHosted(await second.body());
    const secondNonce = nonce(second.headers());
    assert.notEqual(secondNonce, firstNonce);
    assert.equal(response.headers()['referrer-policy'], 'strict-origin-when-cross-origin');
    assert.equal(
      response.headers()['permissions-policy'],
      'camera=(), microphone=(), geolocation=()',
    );
    assert.equal(response.headers()['x-content-type-options'], 'nosniff');
    assert.ok((await page.title()).trim(), 'document title required');
    assert.ok(
      (await page.locator('html').getAttribute('lang'))?.trim(),
      'document language required',
    );
    await interact(page);
    await assertNoUnexpectedContent(page);
    const nonces = new Set([firstNonce, secondNonce]);
    for (const path of [
      '/customer-profiles',
      '/customer-profile-details',
      '/current-engagements',
      '/engagement-details',
    ]) {
      documentPath = path;
      const profile = await page.goto(origin + path);
      assert.equal(profile?.status(), 200);
      for (const key of [
        'strict-transport-security',
        'referrer-policy',
        'permissions-policy',
        'x-content-type-options',
        'content-type',
      ])
        assert.equal(profile.headers()[key], response.headers()[key]);
      const value = nonce(profile.headers());
      assert.ok(!nonces.has(value));
      nonces.add(value);
      const main = page.getByRole('main');
      assert.equal(await main.count(), 1);
      assert.equal(
        (await main.textContent())?.replace(/\s/g, ''),
        path.startsWith('/customer-')
          ? 'TurasNewChatCustomerProfilesCustomerProfilesunavailable.ChatHome✦'
          : 'TurasNewChatCurrentEngagementsCurrentEngagementsunavailable.ChatHome✦',
      );
      assert.equal(await main.locator('a').count(), 1);
      assert.equal(await main.getByRole('link', { name: 'Chat Home' }).getAttribute('href'), '/');
      assert.equal(
        await page
          .locator(
            '#sections button,#historyItems button,#chatAccount,[data-customer],iframe,embed,object',
          )
          .count(),
        0,
      );
      assert.equal(
        (await page.locator('body').innerText()).replace(/\s/g, ''),
        (await main.innerText()).replace(/\s/g, ''),
      );
      await page.getByRole('button', { name: 'Open Turi' }).click();
      const input = page.getByRole('textbox', { name: 'Message Turi' });
      await input.fill('What proof is still missing?');
      await input.press('Enter');
      await page
        .getByRole('log')
        .getByText(/General technical help/)
        .waitFor();
    }
    assert.equal((await submit({ action: 'logout' })).status(), 303);
    assert.equal((await context.cookies()).length, 0);
    assert.equal((await context.request.get(origin + '/', { maxRedirects: 0 })).status(), 303);
    // Exercise the per-instance cap without doing more password derivations.
    for (let n = 0; n < 26; n++)
      assert.equal((await submit({ username: '', password: '' })).status(), 303);
    assert.equal((await submit({ username: '', password: '' })).status(), 429);
    await context.close();
    assert.equal(violations.size, 0, 'unexpected traffic, asset or page error');
  } finally {
    await browser.close();
  }
}

// Run the package entries under the runner's Node rather than another installation
// from PATH. A leaked child in the owned process group must not count as success.
async function command(name: 'start' | 'smoke', timeout: number) {
  const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'));
  const args =
    name === 'start'
      ? [
          'node_modules/next/dist/bin/next',
          'start',
          '--hostname',
          host,
          '--port',
          String(startPort),
        ]
      : ['scripts/baseline/smoke.ts'];
  assert.equal(
    scripts[name],
    name === 'start' ? `next ${args.slice(1).join(' ')}` : `node ${args[0]}`,
  );
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: 'ignore',
  });
  const [code, signal] = await once(child, 'exit', {
    signal: AbortSignal.timeout(timeout),
  }).finally(() => {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
      throw error;
    }
    process.kill(-child.pid, 'SIGKILL');
    assert.fail(`${name} left running processes or exceeded its deadline`);
  });
  assert.equal(signal, null);
  return code;
}

// Importing these assertions from the smoke command must not run that command recursively.
if (import.meta.main) {
  const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'));
  test('start binds only the explicit loopback address and port', () => {
    assert.match(
      scripts.start ?? '',
      /\bnext start (?:-H|--hostname) 127\.0\.0\.1 (?:-p|--port) 3000$/,
    );
  });

  for (const [name, port, expected] of [
    ['start', startPort, 1],
    ['smoke', smokePort, 2],
  ] as const) {
    test(`${name} refuses a busy port without making requests to the incumbent`, async () => {
      assert.ok(scripts[name]);
      let connections = 0;
      const incumbent = createServer((socket) => {
        connections++;
        socket.destroy();
      });
      await once(incumbent.listen(port, host), 'listening');
      try {
        assert.equal(await command(name, 10_000), expected);
        assert.ok(incumbent.listening);
        assert.equal(connections, 0);
      } finally {
        await incumbent[Symbol.asyncDispose]();
      }
    });
  }

  test('smoke verifies the built page and idle worker, then releases the port', async () => {
    assert.ok(scripts.smoke, 'smoke must be registered');
    assert.equal(await command('smoke', 120_000), 0);
    const probe = createServer();
    await once(probe.listen(smokePort, host), 'listening');
    await probe[Symbol.asyncDispose]();
  });
}
