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
  assertion?: () => Promise<string>,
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
    if (!local) {
      assert.ok(assertion);
      assert.equal((await submit({ assertion: 'invalid' })).status(), 403);
      const token = await assertion();
      report?.('CI sign-in');
      const signed = await submit({ assertion: token });
      assert.equal(signed.status(), 303);
      assert.equal(new URL(signed.headers().location, origin).href, origin + '/');
      const ticket = (await context.cookies()).find((c) => c.name === '__Host-turas-session');
      assert.ok(ticket?.secure && ticket.httpOnly && ticket.sameSite === 'Lax');
    } else {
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
    if (!local) {
      report?.('signed delivery');
      await signedDelivery(
        page,
        origin,
        async (path) => {
          documentPath = path;
          await page.goto(origin + path);
        },
        violation,
      );
    }
    assert.equal((await submit({ action: 'logout' })).status(), 303);
    assert.equal((await context.cookies()).length, 0);
    assert.equal((await context.request.get(origin + '/', { maxRedirects: 0 })).status(), 303);
    if (!local) {
      assert.equal(violations.size, 0);
      await context.close();
      return;
    }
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

async function signedDelivery(
  page: import('playwright').Page,
  origin: string,
  go: (path: string) => Promise<void>,
  violation: (reason: string) => void,
) {
  const selection = crypto.randomUUID();
  const row = {
    selection,
    profile: selection,
    customer: 'Trial workshop',
    title: 'Transition',
    team: 'FDE',
    lead: 'Operator',
    health: null,
    percent: null,
    day: null,
    summary: 'Handoff rehearsal',
    assigned: true,
  };
  const thread = crypto.randomUUID();
  let active = true;
  let binding = '';
  let key: string | undefined;
  const initial = crypto.randomUUID();
  const work = 'Verify isolated restore';
  let attempts = 0;
  // This page route can only fulfill, never forward requests. The origin
  // guard on its parent context still inspects documents and assets.
  await page.route(origin + '/public-research', async (route) => {
    const req = route.request();
    const headers = req.headers();
    if (
      req.method() !== 'POST' ||
      headers.origin !== origin ||
      headers['x-turas-research'] !== 'history' ||
      !/^[a-f0-9]{64}$/.test(headers['x-turas-binding'])
    ) {
      violation('workspace request');
      return route.abort();
    }
    binding ||= headers['x-turas-binding'];
    if (binding !== headers['x-turas-binding']) {
      violation('binding');
      return route.abort();
    }
    const cmd = req.postDataJSON();
    const revision = active ? '1' : '2';
    if (cmd.action === 'list')
      return route.fulfill({
        json: { revision, threads: [{ id: thread, title: 'Saved delivery', archived: false }] },
      });
    if (cmd.action === 'open' && cmd.id === thread)
      return route.fulfill({
        json: {
          revision,
          threads: [{ id: thread, title: 'Saved delivery', archived: false }],
          messages: [
            {
              id: 1,
              question: 'Delivery request',
              answer: active ? row.summary : 'Access removed.',
              revision,
            },
          ],
        },
      });
    if (cmd.action === 'archive' && cmd.id === thread)
      return route.fulfill({
        json: {
          revision,
          threads: [{ id: thread, title: 'Saved delivery', archived: cmd.archived }],
        },
      });
    if (cmd.action === 'workspace' && cmd.request.version === 1) {
      if (
        active &&
        cmd.request.action === 'transfer' &&
        cmd.request.selection === selection &&
        cmd.request.transfer.expected === key &&
        cmd.request.review.action === 'prepare' &&
        cmd.request.review.chat === thread
      )
        return route.fulfill({
          json: {
            status: 'complete',
            preview: {
              token: crypto.randomUUID(),
              summary: 'Pending handoff',
              expires: Date.now() + 60000,
            },
          },
        });

      if (!active) return route.fulfill({ json: { status: 'blocked' } });
      if (cmd.request.action === 'engagements')
        return route.fulfill({ json: { status: 'complete', engagements: [row] } });
      const writing = cmd.request.action === 'saveEntry';
      if (writing && cmd.request.selection === selection) {
        const entry = cmd.request.entry;
        if (
          !entry?.key ||
          entry.action !== 'activity' ||
          entry.work !== work ||
          entry.expected !== initial ||
          entry.minutes !== 15 ||
          entry.hours !== 0 ||
          (key && key !== entry.key)
        ) {
          violation('invalid delivery retry');
          return route.abort();
        }
        attempts++;
        // Commit once, then simulate an interrupted acknowledgement.
        if (!key) {
          key = entry.key;
          return route.abort();
        }
      }
      if ((writing || cmd.request.action === 'engagement') && cmd.request.selection === selection)
        return route.fulfill({
          json: {
            status: 'complete',
            ...(writing ? { receipt: key } : {}),
            engagement: {
              ...row,
              head: key ?? initial,
              start: '2026-01-01',
              target: null,
              today: '2026-01-02',
              goal: 'Test the handoff',
              report: '',
              reportDay: null,
              history: [],
              context: null,
              reviewedEffort: null,
              minutes: null,
              commitment: null,
              blocker: null,
              recovery: null,
              objectives: null,
              log: key
                ? [
                    {
                      id: key,
                      day: '2026-01-02',
                      author: 'You',
                      minutes: 15,
                      work,
                      diagnosis: '',
                      solution: '',
                      result: '',
                    },
                  ]
                : [],
              notes: null,
              canNote: false,
              canLog: true,
            },
          },
        });
    }
    violation('unexpected workspace action');
    return route.abort();
  });
  await page.setExtraHTTPHeaders({ 'x-turas-journey': 'workspace' });
  await go('/current-engagements');
  const link = page.getByRole('link', { name: 'Trial workshop · Transition' });
  await link.waitFor();
  assert.equal(await link.getAttribute('href'), '/engagement-details?selection=' + selection);
  await go('/engagement-details?selection=' + selection);
  await page.getByText('Transition', { exact: true }).first().waitFor();
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click();
  await click('Log Activity');
  await page.getByLabel('Minutes', { exact: true }).fill('15');
  await page.locator('[name=work]').fill(work);
  await click('Save Activity');
  await click('Check save');
  await page.getByText('Activity saved.', { exact: true }).waitFor();
  assert.equal(attempts, 2);
  await go('/engagement-details?selection=' + selection);
  await page.getByText(work, { exact: true }).waitFor();
  assert.equal(await page.getByText(work, { exact: true }).count(), 1);
  await page.getByRole('button', { name: 'Saved delivery', exact: true }).first().click();
  await page.getByRole('log').getByText(row.summary).waitFor();
  const editor = page.getByRole('textbox', { name: 'Message Turi' });
  await editor.fill('Transfer responsibility for Trial workshop / Transition: accepted handoff');
  await editor.press('Enter');
  const confirm = page.getByRole('button', { name: 'Confirm change' });
  await confirm.waitFor();
  await click('Chat options');
  await click('Archive');
  await confirm.waitFor({ state: 'detached' });
  assert.equal(await page.getByText('Pending handoff').count(), 0);
  await click('Archived');
  await click('Chat options');
  await click('Restore');
  await click('Recent Chats');
  await page.getByRole('button', { name: 'Saved delivery', exact: true }).first().click();
  await page.getByRole('log').getByText(row.summary).waitFor();
  active = false;
  await go('/engagement-details?selection=' + selection);
  await page.getByText('Current Engagements unavailable.').waitFor();
  assert.equal(await page.getByText(row.customer, { exact: true }).count(), 0);
  assert.equal(await page.getByText(work, { exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Open Turi' }).click();
  await page.getByRole('log').getByText('Access removed.').waitFor();
  assert.equal(await page.getByText(row.summary, { exact: true }).count(), 0);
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

// No arbitrary origin or credential input. The caller owns the guarded loopback
// listener. Only public discovery is simulated, never the session or page.
export async function signedInResearch(
  account: { name: string; password: string },
  step?: (name: string) => void,
) {
  step?.('research launch');
  const { webkit } = await import('playwright');
  const browser = await webkit.launch({ headless: true });
  try {
    const page = await browser.newPage({
      serviceWorkers: 'block',
      viewport: { width: 1440, height: 940 },
    });
    page.setDefaultTimeout(7500);
    const errors: string[] = [];
    const requests: string[] = [];
    page.on('pageerror', () => errors.push('client'));
    await page.route('**/*', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== localOrigin) {
        errors.push('egress');
        return route.abort();
      }
      if (url.pathname !== '/public-research') return route.continue();
      const headers = req.headers();
      const mode = headers['x-turas-research'];
      if (
        url.search ||
        !['GET', 'POST'].includes(req.method()) ||
        !(await page.context().cookies(url.href)).some(
          (cookie) => cookie.name === 'turas-session' && cookie.httpOnly,
        )
      ) {
        errors.push('invalid research request');
        return route.abort();
      }
      if (req.method() === 'GET' && mode === 'revision')
        return route.fulfill({ json: { revision: '1' } });
      if (
        mode !== '1' ||
        (req.method() === 'POST' &&
          (headers['content-type'] !== 'application/json' || headers.origin !== localOrigin))
      ) {
        errors.push('bad research headers');
        return route.abort();
      }
      const reports = [
        {
          organization: 'Notion',
          products: ['Next.js'],
          published: null,
          observed: '2026-12-01',
          source: 'https://www.youtube.com/watch?v=abcdefghijk',
          finding: 'Notion reported using Next.js.',
          clip: {
            time: '01:04',
            reported: true,
            product: 'Next.js',
            excerpt: 'Notion uses Next.js to cache requests to reduce latency.',
          },
        },
        {
          organization: 'Notion',
          products: ['Next.js'],
          published: null,
          observed: '2026-12-01',
          source: 'https://example.com/public',
          finding: 'Synthetic external publisher',
        },
      ];
      if (req.method() === 'POST') {
        const data = req.postDataJSON();
        if (
          !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(data.id) ||
          data.company !== 'Notion' ||
          Object.keys(data).sort().join() !== 'company,id'
        )
          errors.push('noncanonical');
        requests.push(data.company);
      }
      const visible = reports.map((r, i) =>
        i === 0 && requests.length === 2
          ? { ...r, additional: ['AI SDK'], latest: '2026-12-03' }
          : r,
      );
      const unverified = {
        ...reports[0],
        clip: undefined,
        organization: 'Ramp',
        finding: null,
        source: 'https://example.com/mention',
      };
      const customer = {
        ...reports[0],
        clip: undefined,
        organization: 'Chatbase',
        finding: null,
        story: true,
        source: 'https://vercel.com/customers/chatbase',
      };
      return route.fulfill({
        json: {
          reports: req.method() === 'GET' ? [...visible, unverified, customer] : visible,
          revision: '1',
          complete: true,
          indexed: true,
          matched: [],
        },
      });
    });
    step?.('form');
    await page.goto(localOrigin + '/');
    await page.getByLabel('Username').fill(account.name);
    await page.locator('input[name=password]').fill(account.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    const input = page.getByRole('textbox', { name: 'Message Turi' });
    step?.('composer');
    await page.waitForURL(localOrigin + '/');
    await input.fill('Which products is Notion currently using?');
    await page.locator('button[aria-label="Send Message"]:enabled').waitFor();
    step?.('submit');
    await Promise.all([
      page.waitForRequest(
        (r) => r.method() === 'POST' && r.url() === localOrigin + '/public-research',
      ),
      input.press('Enter'),
    ]);
    step?.('answer');
    await page.getByRole('log').getByText('Notion reported using Next.js.').waitFor();
    await page
      .getByRole('log')
      .getByText(/Provisional · Stage 1/)
      .waitFor();
    assert.deepEqual(requests, ['Notion']);
    step?.('profiles');
    await page.getByRole('button', { name: 'Customer Profiles', exact: true }).click();
    await page.getByRole('link', { name: /^Chatbase · Vercel customer story/ }).waitFor();
    assert.equal(await page.getByRole('link', { name: /^Ramp ·/ }).count(), 0);
    const profileLink = page.getByRole('link', { name: /^Notion ·/ });
    const tileColors = () =>
      profileLink.evaluate((link) => {
        const tile = link.closest('.cpTile');
        if (!tile) throw Error('Missing customer tile');
        const style = getComputedStyle(tile);
        return {
          border: style.borderTopColor,
          tile: style.backgroundColor,
          link: getComputedStyle(link).backgroundColor,
        };
      });
    await page.mouse.move(0, 0);
    const resting = await tileColors();
    await profileLink.hover();
    const hovered = await tileColors();
    assert.notEqual(hovered.border, resting.border);
    assert.equal(hovered.link, resting.link);
    assert.equal(hovered.tile, resting.tile);
    await profileLink.click();
    await page.locator('.overview').waitFor();
    await page.locator('.cpAdoption').getByText('Provisional', { exact: true }).waitFor();
    assert.equal(await page.locator('.cpAdoption progress').count(), 0);
    const brief = page.getByRole('button', { name: 'Account Brief' });
    await brief.click();
    assert.equal(
      await page.locator('dialog[open] a.source').getAttribute('href'),
      'https://www.youtube.com/watch?v=abcdefghijk',
    );
    assert.equal(
      await page.locator('dialog[open] div.source').innerText(),
      'https://example.com/public',
    );
    await page.keyboard.press('Escape');
    await page.locator('button:focus').filter({ hasText: 'Account Brief' }).waitFor();
    const updated = page
      .locator('.overview')
      .getByText(/Additional matches awaiting review · AI SDK/);
    assert.equal(await updated.count(), 0);
    await page.getByRole('button', { name: 'Open Turi' }).click();
    await input.fill('Which products is Notion currently using?');
    await page.locator('button[aria-label="Send Message"]:enabled').waitFor();
    await input.press('Enter');
    await updated.waitFor();
    await page.getByRole('button', { name: 'Close Turi' }).click();
    assert.deepEqual(requests, ['Notion', 'Notion']);
    step?.('mobile');
    await page.setViewportSize({ width: 390, height: 844 });
    for (const name of ['Products', 'Engagements', 'Sentiment', 'Timeline', 'Maturity']) {
      await page.getByRole('button', { name, exact: true }).click();
      await page.locator('nav [aria-current=page]').filter({ hasText: name }).waitFor();
      assert.ok(await page.locator('#accounts').evaluate((el) => el.scrollWidth <= el.clientWidth));
    }
    await page.getByRole('button', { name: /First Value · Provisional/ }).waitFor();
    assert.equal(await page.locator('.journey [data-verified=true]').count(), 0);
    await page.getByRole('button', { name: /Production Confidence/ }).click();
    await page.getByRole('dialog', { name: 'Production Confidence' }).waitFor();
    await page.keyboard.press('Escape');
    step?.('back');
    await page.locator('.ceBack').click();
    await page.locator('.cpTile a:focus').waitFor();
    await page.evaluate(() =>
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })),
    );
    await profileLink.waitFor({ state: 'hidden' });
    assert.equal(await page.locator('.cpTile').count(), 0);
    await page.getByRole('button', { name: 'Open Menu' }).click();
    step?.('account');
    await page.locator('#chatAccount').click();
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.waitForURL(localOrigin + '/login');
    assert.equal(
      (
        await page.context().request.get(localOrigin + '/customer-profiles', { maxRedirects: 0 })
      ).status(),
      303,
    );
    assert.deepEqual(requests, ['Notion', 'Notion']);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

// Disposable in-memory replies exercise the deployed UI without credentials or network access.
// Database authorization and transactional erasure are exercised in PostgreSQL separately.
export async function savedJourney(account: { name: string; password: string }) {
  const { webkit } = await import('playwright');
  const browser = await webkit.launch({ headless: true });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    page.setDefaultTimeout(7500);
    const thread = { id: crypto.randomUUID(), title: 'Deployment question', archived: false };
    const errors: string[] = [];
    let title = thread.title;
    let revision = '1';
    let deleted = false;
    page.on('pageerror', () => errors.push('client'));
    await page.route('**/*', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== localOrigin) {
        errors.push('egress');
        return route.abort();
      }
      if (url.pathname !== '/public-research') return route.continue();
      const headers = req.headers();
      if (
        headers['x-turas-research'] !== 'history' ||
        !/^[a-f0-9]{64}$/.test(headers['x-turas-binding']) ||
        req.method() !== 'POST' ||
        headers.origin !== localOrigin
      ) {
        errors.push('request');
        return route.abort();
      }
      const cmd = req.postDataJSON();
      if (cmd.action === 'workspace') {
        assert.deepEqual(cmd, {
          action: 'workspace',
          request: { action: 'engagements', version: 1 },
        });
        return route.fulfill({ json: { status: 'blocked' } });
      }
      if (cmd.action !== 'list' && cmd.id !== thread.id) errors.push('id');
      if (cmd.action === 'rename') title = cmd.title;
      if (cmd.action === 'archive') thread.archived = cmd.archived;
      if (cmd.action === 'erase' && cmd.confirm === thread.id) deleted = true;
      const messages =
        cmd.action === 'open'
          ? [
              { id: 1, question: 'What is a rollback?', answer: 'An earlier version.', revision },
              {
                id: 2,
                question: 'Which products does Notion use?',
                answer:
                  revision === '1'
                    ? 'Previous context.'
                    : 'This context was replaced by updated information.',
                replacement: revision === '1' ? undefined : 'Notion',
                revision,
              },
            ]
          : undefined;
      return route.fulfill({
        json: { threads: deleted ? [] : [{ ...thread, title }], revision, messages },
      });
    });
    await page.goto(localOrigin + '/');
    await page.getByLabel('Username').fill(account.name);
    await page.locator('input[name=password]').fill(account.password);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await button('Sign in').click();
    await button(title).click();
    assert.equal(await button('Context Management').count(), 0);
    assert.equal(await page.locator('[data-binding]').count(), 0);
    const log = page.getByRole('log');
    await log.getByText('Previous context.').waitFor();
    assert.equal(
      await page.evaluate(() => sessionStorage.getItem('turas.currentThread')),
      thread.id,
    );
    await button('Current Engagements').click();
    await page.waitForURL(localOrigin + '/current-engagements');
    await page.getByRole('heading', { name: 'Current Engagements', exact: true }).waitFor();
    assert.equal(await button('Current Engagements').getAttribute('aria-current'), 'page');
    await page
      .getByText('This account has no access to engagement records.', { exact: true })
      .waitFor();
    assert.equal(await page.locator('a[href*="engagement-details"]').count(), 0);
    assert.equal(await page.locator('#ceTabs, #portfolio table').count(), 0);
    await button(title).waitFor();
    await button('Open Turi').click();
    await log.getByText('Previous context.').waitFor();
    await button('Close Turi').click();
    await button('Open Turi').click();
    await log.getByText('Previous context.').waitFor();
    await page.goto(localOrigin + '/');
    await log.getByText('Previous context.').waitFor();
    await page.locator('#chatAccount').click();
    await button('Sign out').click();
    await page.waitForURL(localOrigin + '/login');
    assert.equal(await page.evaluate(() => sessionStorage.getItem('turas.currentThread')), null);
    assert.equal((await page.request.get(localOrigin + '/', { maxRedirects: 0 })).status(), 303);
    await page.getByLabel('Username').fill(account.name);
    await page.locator('input[name=password]').fill(account.password);
    await button('Sign in').click();
    await button(title).waitFor();
    assert.equal(await log.innerText(), '');
    await button(title).click();
    assert.equal(await button('Context Management').count(), 0);
    await log.getByText('Previous context.').waitFor();
    await button('Chat options').click();
    await page.getByLabel('Conversation title').fill('Recovery');
    await button('Save').click();
    await button('Recovery').waitFor();
    revision = '2';
    await page.reload();
    // Reopen automatically through the server, without replaying stale content.
    await log.getByText('This context was replaced by updated information.').waitFor();
    await button('New Chat').click();
    assert.equal(await page.evaluate(() => sessionStorage.getItem('turas.currentThread')), null);
    // A previous account's hint must never trigger an open request.
    await page.evaluate(() => sessionStorage.setItem('turas.currentThread', crypto.randomUUID()));
    await page.reload();
    await button('Recovery').waitFor();
    assert.equal(await page.evaluate(() => sessionStorage.getItem('turas.currentThread')), null);
    assert.equal(await log.innerText(), '');
    await button('Recovery').click();
    await log.getByText('An earlier version.').waitFor();
    await log.getByText('This context was replaced by updated information.').waitFor();
    assert.equal(await log.getByText('Previous context.').count(), 0);
    assert.equal(
      await log.getByRole('link').getAttribute('href'),
      '/customer-profile-details?company=Notion',
    );
    await button('Chat options').click();
    await button('Archive').click();
    await button('Recovery').waitFor({ state: 'hidden' });
    await button('Archived').click();
    await button('Recovery').waitFor();
    await button('Chat options').click();
    await button('Restore').click();
    await button('Recent Chats').click();
    await button('Chat options').click();
    await button('Delete').click();
    assert.equal(deleted, false);
    await button('Confirm deletion').click();
    await button('Recovery').waitFor({ state: 'hidden' });
    assert.ok(deleted);
    // New Chat exists in the initial shell. Wait for the authenticated list
    // and its render before asserting that deletion survived the reload.
    const reloaded = page.waitForResponse((response) => {
      const request = response.request();
      return (
        request.url() === localOrigin + '/public-research' &&
        request.method() === 'POST' &&
        request.postDataJSON().action === 'list'
      );
    });
    const [response] = await Promise.all([reloaded, page.reload()]);
    assert.equal(response.status(), 200);
    await button('New Chat').waitFor();
    await log.getByText('Checking current evidence…', { exact: true }).waitFor({ state: 'hidden' });
    assert.equal(await button('Recovery').count(), 0);
    assert.equal(await log.innerText(), '');
    await signedDelivery(
      page,
      localOrigin,
      async (path) => {
        await page.goto(localOrigin + path);
      },
      (reason) => errors.push(reason),
    );
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

/** Queue decisions stay inside a synthetic browser context. */
export async function reviewerJourney(account: { name: string; password: string }) {
  const { webkit } = await import('playwright');
  const browser = await webkit.launch({ headless: true });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    const id = crypto.randomUUID();
    const source = 'https://example.com/public';
    const decisions: unknown[] = [];
    const practice = crypto.randomUUID();
    let includePractice = false;
    let approved = false;
    let erased = false;
    let revision = '1';
    await page.route('**/*', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== localOrigin) return route.abort();
      if (url.pathname !== '/public-research') return route.continue();
      if (req.method() === 'GET') return route.fulfill({ json: { revision } });
      const cmd = req.postDataJSON();
      if (cmd.action === 'pendingCount')
        return route.fulfill({ json: { pendingCount: approved ? 0 : 1, revision } });
      if (!['list', 'queue'].includes(cmd.action)) {
        decisions.push(cmd);
        if (cmd.revision !== revision) return route.fulfill({ status: 409 });
        revision = String(Number(revision) + 1);
      }
      if (cmd.action === 'eraseSource') erased = true;
      if (cmd.action === 'approve') approved = true;
      const row = {
        organization: 'Browserbase',
        source,
        id: approved ? null : id,
        product: 'Sandbox',
        finding: approved ? 'Sandbox in use' : null,
        published: '2026-03-01',
        review_by: '2027-03-01',
      };
      return route.fulfill({
        json: {
          threads: [],
          revision,
          guidance:
            cmd.action === 'queue' && includePractice
              ? [
                  {
                    id: practice,
                    series: null,
                    source,
                    product: 'Vercel Sandbox',
                    recommendation: 'Verify workload isolation.',
                    excerpt: 'Run workloads separately and check isolation.',
                    timecode: '01:04',
                  },
                ]
              : [],
          queue: cmd.action === 'queue' ? (erased ? [] : [row]) : undefined,
        },
      });
    });
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await page.goto(localOrigin + '/');
    await page.getByLabel('Username').fill(account.name);
    await page.locator('input[name=password]').fill(account.password);
    await button('Sign in').click();
    await button('Context Management, 1 submission pending review').click();
    await page.getByRole('heading', { name: 'Context Management', exact: true }).waitFor();
    await page.getByRole('heading', { name: 'Proposed Context' }).waitFor();
    await button('Context Management, 1 submission pending review').waitFor();
    await button('Verify and approve').click();
    await page.getByText('No pending submissions.', { exact: true }).waitFor();
    assert.deepEqual(decisions, [{ action: 'approve', proposal: id, revision: '1' }]);
    await button('Context Management').waitFor();
    await button('Search Context').click();
    await page.getByText('Sandbox in use', { exact: true }).waitFor();
    await button('Retire and erase').click();
    await page.getByRole('searchbox', { name: 'Search public sources' }).fill('missing');
    await page.getByText('No Results', { exact: true }).waitFor();
    await page.getByRole('searchbox', { name: 'Search public sources' }).fill('Browserbase');
    await button('Retire and erase').waitFor();
    assert.equal(await button('Confirm erasure').count(), 0);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(
      await page.locator('#contextAdmin').evaluate((el) => el.scrollWidth <= el.clientWidth),
    );
    await button('Retire and erase').click();
    assert.equal(decisions.length, 1);
    await button('Confirm erasure').click();
    await page.getByText('No current sources.').waitFor();
    await button('Close').click();
    await page.setViewportSize({ width: 1440, height: 900 });
    await button('Context Management').click();
    await page.getByText('No current sources.').waitFor();
    assert.equal(await button('Retire and erase').count(), 0);
    assert.equal(await page.getByText('Sandbox in use').count(), 0);
    assert.equal(decisions.length, 2);
    assert.deepEqual(decisions[1], {
      action: 'eraseSource',
      organization: 'Browserbase',
      source,
      confirm: source,
      revision: '2',
    });
    await button('Close').click();
    includePractice = true;
    await button('Context Management').click();
    await button('Approve and publish').waitFor();
    await button('Pending Review 1').waitFor();
    const search = page.getByRole('searchbox', { name: 'Search public sources' });
    await search.fill('no matching practice');
    await page.getByText('No Results', { exact: true }).waitFor();
    assert.equal(await button('Approve and publish').count(), 0);
    await search.fill('isolation');
    await button('Approve and publish').waitFor();
    await button('Filters').click();
    await page.getByLabel('Review by (sources only)').fill('2027-03-01');
    await page.getByText('No Results', { exact: true }).waitFor();
    await button('Clear Filters').click();
    await button('Approve and publish').waitFor();
    assert.equal(decisions.length, 2);
  } finally {
    await browser.close();
  }
}
