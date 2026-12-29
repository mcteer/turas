import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { type TestContext, test } from 'node:test';
import { type Browser, webkit } from 'playwright';
import { type SmokePorts, smokePreview } from '../smoke.ts';

const hash = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const origin = 'https://immutable-7.example.invalid';
const deployment = {
  id: 'dpl_7',
  project: 'prj_app',
  environment: 'preview',
  projection: hash('clean export'),
  origin,
  build: hash('preview build'),
};
const script = '/_next/static/chunks/page.js';
const html = `<html lang="en"><head><title>Turas</title><script src="${script}"></script></head><body><main><aside><button>Turas</button><button>New Chat</button></aside><header>New Chat<input name="appearance" value="light"><input name="appearance" value="dark"><input name="appearance" value="system"><form method="post" class="logout" action="/session"><button type="submit" name="action" value="logout" aria-label="Sign out"></button></form></header><h1>Turi</h1><textarea aria-label="Message Turi"></textarea><select><option>General</option></select><button disabled aria-label="Send Message"></button></main></body></html>`;
const js = `if (location.origin !== '${origin}' || document.cookie) throw Error('wrong context');`;

// WebKit sees an immutable HTTPS origin, not an exception for HTTP/loopback.
// Only this controlled transport maps it onto a local, ephemeral HTTP server.
async function fixture(t: TestContext) {
  const approved = {
    deployment: { ...deployment },
    immutable: true,
    files: { '/': hash(html), [script]: hash(js) } as Record<string, string>,
  };
  const files: Record<string, string> = { '/': html, [script]: js };
  const requests: string[] = [],
    attempted: string[] = [],
    readSignals: AbortSignal[] = [],
    browsers: Browser[] = [];
  const replies = new Map<string, { status: number; headers: Record<string, string> }>();
  const server = createServer((req, res) => {
    const path = req.url ?? '';
    requests.push(path);
    assert.equal(req.method, 'GET');
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers.cookie, undefined);
    assert.equal(req.headers.referer, undefined);
    const override = replies.get(path);
    res.writeHead(override?.status ?? (path in files ? 200 : 404), {
      'Content-Type': path === '/' ? 'text/html; charset=utf-8' : 'application/javascript',
      ...override?.headers,
    });
    res.end(files[path]);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await server[Symbol.asyncDispose]();
    assert.equal(server.listening, false);
    for (const browser of browsers) assert.equal(browser.isConnected(), false);
    // Count a rejected adapter call as an attempted read too: catching the
    // adapter assertion cannot disguise an unauthorized request as blocked.
    for (const url of attempted) assert.ok([`${origin}/`, `${origin}${script}`].includes(url));
    for (const signal of readSignals) assert.equal(signal.aborted, true);
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const local = `http://127.0.0.1:${addr.port}`;
  const ports: SmokePorts = {
    authorize: async (id, signal) => (id === deployment.id && !signal.aborted ? approved : null),
    webkit: {
      async launch(options) {
        assert.equal(options?.headless, true);
        assert.deepEqual(options?.env, {});
        const browser = await webkit.launch(options);
        browsers.push(browser);
        return browser;
      },
    },
    async read(url, options) {
      attempted.push(url);
      readSignals.push(options.signal);
      assert.equal(new URL(url).origin, origin);
      assert.deepEqual(options, {
        method: 'GET',
        credentials: 'omit',
        redirect: 'manual',
        signal: options.signal,
      });
      const response = await fetch(local + url.slice(origin.length), options);
      const { status, headers, body, redirected } = response;
      return { url: response.url.replace(local, origin), status, headers, body, redirected };
    },
  };
  function pin(path: string, text: string) {
    files[path] = text;
    approved.files[path] = hash(text);
  }
  return {
    approved,
    files,
    requests,
    replies,
    browsers,
    ports,
    pin,
    run: () => smokePreview(deployment, ports),
  };
}

test('reviewed Turas bytes render in real WebKit and only closed browser evidence is returned', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.run(), {
    deploymentId: deployment.id,
    origin,
    build: deployment.build,
    browser: 'webkit',
    state: 'passed',
    cleanup: true,
    redirected: false,
  });
  assert.deepEqual(f.requests, ['/', script]);
  assert.equal(f.browsers.length, 1);
  assert.equal(f.browsers[0].isConnected(), false);
});

test('no browser or read without independent immutable deployment, origin and artifact authority', async (t) => {
  const f = await fixture(t);
  for (const wrong of [
    { id: 'dpl_other' },
    { project: 'prj_other' },
    { projection: hash('drift') },
    { build: hash('other') },
    { origin: 'https://alias.example.invalid' },
  ]) {
    f.approved.deployment = { ...deployment, ...wrong };
    assert.equal(await f.run(), null);
  }
  for (const bad of [
    { environment: 'production' },
    { origin: 'http://immutable-7.example.invalid' },
    { origin: `https://user@immutable-7.example.invalid` },
    { origin: `${origin}/extra` },
    { origin: `${origin}:8443` },
    { origin: `${origin}?query` },
    { origin: 'https://127.0.0.1' },
  ]) {
    f.approved.deployment = { ...deployment, ...bad };
    assert.equal(await smokePreview(f.approved.deployment, f.ports), null);
  }
  f.approved.deployment = { ...deployment };
  f.approved.immutable = false;
  assert.equal(await f.run(), null);
  f.approved.immutable = true;
  delete f.approved.files['/'];
  assert.equal(await f.run(), null);
  assert.deepEqual(f.requests, []);
  assert.equal(f.browsers.length, 0);
});

test('neither same-origin nor foreign redirects are followed, including static assets', async (t) => {
  const f = await fixture(t);
  for (const path of ['/', script]) {
    f.replies.clear();
    f.requests.length = 0;
    f.replies.set(path, {
      status: 302,
      headers: { location: path === '/' ? '/alias' : 'https://unapproved.example.invalid/' },
    });
    const smoke = await f.run();
    assert.equal(smoke?.state, 'failed');
    assert.equal(smoke?.redirected, true);
    assert.equal(smoke?.cleanup, true);
    assert.deepEqual(f.requests, path === '/' ? ['/'] : ['/', script]);
  }
});

test('an unapproved script, a cookie response or a non-GET never triggers more transport', async (t) => {
  const f = await fixture(t);
  f.pin('/', html.replace(script, 'https://unapproved.example.invalid/other.js'));
  assert.equal((await f.run())?.state, 'failed');
  assert.deepEqual(f.requests, ['/']);
  f.pin('/', html);
  f.replies.set('/', { status: 200, headers: { 'set-cookie': 'synthetic=1' } });
  assert.equal((await f.run())?.state, 'failed');
  assert.deepEqual(f.requests, ['/', '/']);
  f.replies.clear();
  f.pin(script, `fetch('/',{method:'POST'}).catch(()=>{})`);
  assert.equal((await f.run())?.state, 'failed');
  assert.deepEqual(f.requests, ['/', '/', '/', script]);
});

test('body substitution, forbidden markers, visible content and script errors invalidate the build', async (t) => {
  const f = await fixture(t);
  f.files[script] = '/* bytes from other build */';
  assert.equal((await f.run())?.state, 'failed');
  for (const code of [
    '/* TURAS_TEST_SECRET_MARKER */',
    `document.addEventListener('DOMContentLoaded',()=>document.querySelector('main').innerText='wrong')`,
    `throw Error('private browser detail')`,
  ]) {
    f.pin(script, code);
    const smoke = await f.run();
    assert.equal(smoke?.state, 'failed');
    assert.equal(smoke?.cleanup, true);
    assert.doesNotMatch(JSON.stringify(smoke), /private browser detail|SECRET_MARKER/);
  }
});

test('page scripts cannot hide unexpected visible elements from the smoke check', async (t) => {
  const f = await fixture(t);
  f.pin('/', html.replace('</body>', '<div style="height:10px"></div></body>'));
  f.pin(script, 'Array.prototype.every = () => true;');
  const result = await f.run();
  assert.equal(result?.state, 'failed');
  assert.equal(result?.cleanup, true);
  f.pin('/', html.replace('</body>', 'private</body>'));
  assert.equal((await f.run())?.state, 'failed');
  for (const extra of [
    '<input type="hidden" value="private">',
    '<span hidden>Customer</span>',
    '<a href="/private"></a>',
  ]) {
    f.pin('/', html.replace('</main>', extra + '</main>'));
    assert.equal((await f.run())?.state, 'failed');
  }
});

test('only the empty clipped alert inside the Next announcer shadow root is exempt', async (t) => {
  const f = await fixture(t);
  const alert =
    '<div id="__next-route-announcer__" role="alert" style="position:absolute;width:1px;height:1px;clip:rect(0,0,0,0)"></div>';
  const announcer = `document.addEventListener('DOMContentLoaded', () => {
    const host = document.createElement('next-route-announcer');
    document.body.append(host);
    host.attachShadow({mode:'open'}).innerHTML = '${alert}';
  });`;
  f.pin(script, announcer);
  assert.equal((await f.run())?.state, 'passed');
  for (const invalid of [
    announcer.replace('rect(0,0,0,0)', 'auto'),
    `${announcer.replace('rect(0,0,0,0)', 'auto')}
      window.getComputedStyle = () => ({clip:'rect(0px, 0px, 0px, 0px)'});`,
    announcer.replace('next-route-announcer', 'other-announcer'),
    announcer.replace("host.attachShadow({mode:'open'})", 'host'),
    announcer.replace('role="alert"', 'role="status"'),
  ]) {
    f.pin(script, invalid);
    assert.equal((await f.run())?.state, 'failed');
  }
});

test('mid-run authority loss prevents subsequent reads and invalidates evidence after cleanup', async (t) => {
  const f = await fixture(t);
  const read = f.ports.read;
  f.ports.read = async (...args) => {
    const result = await read(...args);
    f.approved.deployment.build = hash('changed during navigation');
    return result;
  };
  assert.equal(await f.run(), null);
  assert.deepEqual(f.requests, ['/']);
  assert.equal(f.browsers[0].isConnected(), false);
});

test('changing the approved asset pins under an unchanged deployment and build revokes the run', async (t) => {
  const f = await fixture(t);
  const read = f.ports.read;
  f.ports.read = async (...args) => {
    const response = await read(...args);
    f.pin(script, '/* unauthorized replacement */');
    return response;
  };
  assert.equal(await f.run(), null);
  assert.deepEqual(f.requests, ['/']);
});

test('cancellation during a read revokes access, stops navigation and retires the browser', async (t) => {
  const f = await fixture(t);
  const stop = new AbortController();
  f.ports.signal = stop.signal;
  const read = f.ports.read;
  f.ports.read = async (...args) => {
    const response = await read(...args);
    stop.abort();
    return response;
  };
  assert.equal(await f.run(), null);
  assert.deepEqual(f.requests, ['/']);
  assert.equal(f.browsers[0].isConnected(), false);
});

test('unconfirmed browser teardown cannot return passing evidence', async (t) => {
  const f = await fixture(t);
  const launch = f.ports.webkit.launch;
  f.ports.webkit.launch = async (options) => {
    const browser = await launch(options);
    const close = browser.close.bind(browser);
    t.mock.method(browser, 'close', async () => {
      await close();
      throw Error('private close detail');
    });
    return browser;
  };
  const result = await f.run();
  assert.equal(result?.state, 'failed');
  assert.equal(result?.cleanup, false);
});
