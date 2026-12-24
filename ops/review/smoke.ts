import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import type { Browser, BrowserType, Page } from 'playwright';
import { fingerprint } from '../../scripts/baseline/evidence.ts';
import { inspectAsset } from '../../scripts/baseline/security.ts';

export type Deployment = {
  id: string;
  project: string;
  environment: string;
  projection: string;
  origin: string;
  build: string;
};

// The protected reader authenticates the *current*, individually authorized
// immutable deployment and exact decoded response digests for the smoke page.
// Never derive this manifest from the page or trust a build header on its own.
type Approval = { deployment: Deployment; immutable: boolean; files: Record<string, string> };
export type SmokePorts = {
  signal?: AbortSignal;
  // Both protected adapters must honor the supplied deadline and cancellation.
  authorize(id: string, signal: AbortSignal): Promise<Approval | null>;
  webkit: Pick<BrowserType, 'launch'>;
  // Direct TLS transport with no ambient authority, retries or cookie jar.
  read(
    url: string,
    options: { method: 'GET'; credentials: 'omit'; redirect: 'manual'; signal: AbortSignal },
  ): Promise<Pick<Response, 'url' | 'status' | 'redirected' | 'headers' | 'body'>>;
};

function valid({ id, project, environment, origin, projection, build }: Deployment) {
  const url = new URL(origin);
  return (
    environment === 'preview' &&
    typeof id === 'string' &&
    /^dpl_[\w-]+$/.test(id) &&
    typeof project === 'string' &&
    /^prj_[\w-]+$/.test(project) &&
    fingerprint(projection) &&
    fingerprint(build) &&
    url.protocol === 'https:' &&
    !url.port &&
    origin === url.origin &&
    !isIP(url.hostname) &&
    /^(?:[a-z0-9-]+\.)+[a-z]+$/.test(url.hostname)
  );
}

// Same empty baseline as tests/browser/smoke.spec.ts, tightened to the approved
// title and language. Next's clipped one-pixel live region isn't visible UI.
async function rendered(page: Page) {
  assert.equal(await page.title(), 'Turas');
  assert.equal(await page.locator('html').getAttribute('lang'), 'en');
  const main = page.getByRole('main');
  assert.equal(await main.count(), 1);
  assert.equal(await main.locator('*').count(), 0);
  assert.ok(
    !(await main.textContent())?.trim() && !(await page.locator('body').innerText()).trim(),
  );
  assert.ok(
    await page.locator('body *:visible:not(main)').evaluateAll((elements) =>
      elements.every((element) => {
        const root = element.getRootNode();
        return (
          root instanceof ShadowRoot &&
          root.host.localName === 'next-route-announcer' &&
          element.matches('div#__next-route-announcer__[role="alert"]:empty') &&
          getComputedStyle(element).clip === 'rect(0px, 0px, 0px, 0px)'
        );
      }),
    ),
  );
}

// Teardown gets its own deadline even when the run itself was cancelled. A
// missing close acknowledgement is not evidence that a browser was retired.
async function close(resource: { close(): Promise<void> }) {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      resource.close(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error('missing close acknowledgement')), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const contentTypes: Record<string, RegExp> = {
  document: /^text\/html$/,
  script: /^(?:text|application)\/javascript$/,
  stylesheet: /^text\/css$/,
  font: /^font\/woff2?$/,
};

/** No connection from the browser, including on redirects or popup navigation.
 * Only the protected transport can issue a fresh, header-free authorized GET. */
export async function smokePreview(expected: Deployment, ports: SmokePorts) {
  const deadline = AbortSignal.timeout(30000);
  const signal = ports.signal ? AbortSignal.any([deadline, ports.signal]) : deadline;
  let target: Deployment;
  try {
    target = structuredClone(expected);
    if (!valid(target)) return null;
  } catch {
    return null;
  }
  const { id, origin, build } = target;
  let approved: Approval;
  let revoked = false;
  async function current() {
    try {
      signal.throwIfAborted();
      const now = structuredClone(await ports.authorize(id, signal));
      signal.throwIfAborted();
      assert.deepEqual(expected, target);
      assert.ok(now?.immutable === true);
      assert.deepEqual(now.deployment, target);
      if (approved) assert.deepEqual(now, approved);
      return now;
    } catch {
      revoked = true;
      throw Error('Preview authority unavailable');
    }
  }
  try {
    approved = await current();
    const entries = Object.entries(approved.files);
    assert.ok(entries.length <= 128 && Object.hasOwn(approved.files, '/'));
    for (const [path, hash] of entries) {
      const url = new URL(path, origin);
      assert.equal(url.href, origin + path);
      assert.ok(
        fingerprint(hash) &&
          (path === '/' ||
            (/^\/_next\/static\/[\w./~-]+$/.test(url.pathname) &&
              (!url.search || url.search === `?dpl=${id}`) &&
              !url.hash)),
      );
    }
  } catch {
    return null;
  }

  let browser: Browser | undefined;
  let failed = false,
    redirected = false,
    cleanup = false,
    contextClosed = false;
  let requests = 0,
    active = 0,
    bytes = 0;
  // Stop even an in-flight asset retrieval on browser failure. The final
  // authority read is independent and still runs after browser retirement.
  const navigation = new AbortController();
  const readSignal = AbortSignal.any([signal, navigation.signal]);
  const served = new Set<string>();
  const deny = () => {
    failed = true;
  };

  async function retrieve(path: string, type: string) {
    await current();
    readSignal.throwIfAborted();
    const url = origin + path;
    const response = await ports.read(url, {
      method: 'GET',
      credentials: 'omit',
      redirect: 'manual',
      signal: readSignal,
    });
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    try {
      readSignal.throwIfAborted();
      const { headers, status } = response;
      if (
        response.redirected !== false ||
        response.url !== url ||
        (status >= 300 && status < 400) ||
        headers.has('refresh') ||
        headers.has('location')
      )
        redirected = true;
      assert.ok(!redirected && status === 200 && reader && !headers.has('set-cookie'));
      const contentType = headers.get('content-type') ?? '';
      assert.match(contentType.split(';')[0].trim().toLowerCase(), contentTypes[type]);
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        assert.ok(bytes <= 32 * 1024 * 1024);
        chunks.push(chunk.value);
      }
      const body = Buffer.concat(chunks);
      assert.equal(createHash('sha256').update(body).digest('hex'), approved.files[path]);
      inspectAsset(body);
      await current();
      // Do not relay arbitrary server metadata (notably cookies/redirects).
      const policy = headers.get('content-security-policy');
      return {
        status,
        contentType,
        body,
        headers: policy ? { 'content-security-policy': policy } : undefined,
      };
    } finally {
      await reader?.cancel();
    }
  }
  try {
    browser = await ports.webkit.launch({ headless: true, env: {}, timeout: 10000 });
    assert.equal(browser.browserType().name(), 'webkit');
    assert.equal(browser.version(), '27.2');
    const context = await browser.newContext({ offline: true, serviceWorkers: 'block' });
    try {
      context.setDefaultTimeout(10000);
      const page = await context.newPage();
      context.on('page', deny).on('requestfailed', deny);
      page.on('pageerror', deny).on('crash', deny).on('frameattached', deny);
      page.on('framenavigated', (frame) => {
        if (frame.url() !== `${origin}/`) redirected = true;
      });
      await context.routeWebSocket('**/*', async (socket) => {
        deny();
        await socket.close();
      });
      await context.route('**/*', async (route) => {
        active++;
        try {
          const request = route.request();
          const type = request.resourceType();
          const url = request.url();
          const path = url.slice(origin.length);
          assert.ok(!failed && ++requests <= 128 && request.frame() === page.mainFrame());
          assert.ok(
            request.method() === 'GET' &&
              url === origin + path &&
              Object.hasOwn(approved.files, path),
          );
          assert.ok(
            path === '/'
              ? type === 'document' && requests === 1
              : ['script', 'stylesheet', 'font'].includes(type),
          );
          await route.fulfill(await retrieve(path, type));
          served.add(path);
        } catch {
          deny();
          await route.abort().catch(() => {});
        } finally {
          active--;
        }
      });
      const response = await page.goto(`${origin}/`);
      assert.equal(response?.status(), 200);
      await rendered(page);
      assert.equal(page.url(), `${origin}/`);
      assert.equal(context.pages().length, 1);
      assert.equal((await context.cookies()).length, 0);
      assert.equal(served.size, Object.keys(approved.files).length);
      assert.equal(active, 0);
    } finally {
      navigation.abort();
      await close(context);
      contextClosed = true;
    }
  } catch {
    deny();
  } finally {
    if (browser) {
      try {
        if (!browser.isConnected()) deny();
        await close(browser);
        cleanup = contextClosed && !browser.isConnected() && active === 0;
      } catch {
        deny();
      }
    }
  }
  try {
    await current();
  } catch {
    return null;
  }
  if (revoked) return null;
  return {
    deploymentId: id,
    origin,
    build,
    browser: 'webkit',
    state: !failed && cleanup && !redirected ? 'passed' : 'failed',
    cleanup,
    redirected,
  };
}
