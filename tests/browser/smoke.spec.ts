import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import test from 'node:test';

const host = '127.0.0.1';
const port = 3000;
const origin = `http://${host}:${port}`;
const excluded = [
  '/design-references/visual-mocks/home.html',
  '/AGENTS.md',
  '/docs/baseline/sources.md',
  '/evidence/inventory.json',
  '/tests/browser/smoke.spec.ts',
  '/src/worker/main.ts',
  '/worker',
  '/reset',
  '/test',
  '/api/worker',
  '/api/reset',
  '/api/test',
  '/api/storage',
];

/** Called only after the smoke command has established ownership of the listener. */
export async function assertEmptyPage(inspectAsset: (body: Buffer) => void) {
  const { webkit } = await import('playwright');
  const browser = await webkit.launch({ headless: true });
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    context.setDefaultTimeout(10_000);
    let violations = 0;
    await context.routeWebSocket('**/*', async (socket) => {
      violations++;
      await socket.close();
    });
    await context.route('**/*', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const allowed =
        request.resourceType() === 'document'
          ? url.href === `${origin}/`
          : url.pathname.startsWith('/_next/static/') &&
            ['script', 'stylesheet', 'font'].includes(request.resourceType());
      if (!allowed || url.origin !== origin || request.method() !== 'GET') {
        violations++;
        return route.abort();
      }
      // Inspect the bytes actually served. Never follow redirects around the origin check.
      try {
        const response = await route.fetch({ maxRedirects: 0, timeout: 10_000 });
        assert.equal(response.status(), 200);
        inspectAsset(await response.body());
        await route.fulfill({ response });
      } catch {
        violations++;
        await route.abort();
      }
    });
    const page = await context.newPage();
    page.on('pageerror', () => {
      violations++;
    });
    const response = await page.goto(`${origin}/`);
    assert.equal(response?.status(), 200);
    assert.match(response.headers()['content-type'] ?? '', /^text\/html(?:;|$)/i);
    assert.ok((await page.title()).trim(), 'document title required');
    assert.ok(
      (await page.locator('html').getAttribute('lang'))?.trim(),
      'document language required',
    );
    const main = page.getByRole('main');
    assert.equal(await main.count(), 1);
    assert.equal(await main.locator('*').count(), 0);
    assert.ok(!(await main.textContent())?.trim(), 'main must be empty');
    assert.ok(!(await page.locator('body').innerText()).trim(), 'unexpected page text');
    // Playwright counts Next's clipped, one-pixel accessibility live region as visible.
    const empty = await page.locator('body *:visible:not(main)').evaluateAll((elements) =>
      elements.every((element) => {
        const root = element.getRootNode();
        return (
          root instanceof ShadowRoot &&
          root.host.localName === 'next-route-announcer' &&
          element.matches('div#__next-route-announcer__[role="alert"]:empty') &&
          getComputedStyle(element).clip === 'rect(0px, 0px, 0px, 0px)'
        );
      }),
    );
    assert.ok(empty, 'unexpected visible element');
    for (const path of excluded) {
      const result = await context.request.get(origin + path, { maxRedirects: 0, timeout: 5000 });
      assert.equal(result.status(), 404, `unexpected route: ${path}`);
      inspectAsset(await result.body());
    }
    await context.close();
    assert.equal(violations, 0, 'unexpected traffic, asset or page error');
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
      ? ['node_modules/next/dist/bin/next', 'start', '--hostname', host, '--port', String(port)]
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

  test('start and smoke refuse a busy port without making requests to the incumbent', async () => {
    assert.ok(scripts.start && scripts.smoke, 'both commands must be registered');
    let connections = 0;
    const incumbent = createServer((socket) => {
      connections++;
      socket.destroy();
    });
    await once(incumbent.listen(port, host), 'listening');
    try {
      assert.equal(await command('start', 10_000), 1);
      assert.equal(await command('smoke', 10_000), 2);
      assert.ok(incumbent.listening);
      assert.equal(connections, 0);
    } finally {
      await incumbent[Symbol.asyncDispose]();
    }
  });

  test('smoke verifies the built page and idle worker, then releases the port', async () => {
    assert.ok(scripts.smoke, 'smoke must be registered');
    assert.equal(await command('smoke', 120_000), 0);
    const probe = createServer();
    await once(probe.listen(port, host), 'listening');
    await probe[Symbol.asyncDispose]();
  });
}
