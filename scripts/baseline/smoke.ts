import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { subscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { cookieName, lifetime, provision, startSession } from '../../src/access.ts';
import {
  assertHomePage,
  smokePort as port,
  reviewerJourney,
  savedJourney,
  signedInResearch,
} from '../../tests/browser/smoke.spec.ts';
import { type Exit, report } from './command.ts';
import { inspectAsset, inspectServerMap } from './security.ts';

const host = '127.0.0.1';
const next = 'node_modules/next/dist/bin/next';
const worker = 'src/worker/main.ts';

// In addition to the runner's network sandbox, catch even a local database or
// storage attempt in either child. Stop synchronously before Node connects.
const guard = `${import.meta.url.split('?')[0]}?child`;
if (import.meta.url === guard) {
  subscribe('net.client.socket', () => process.exit(1));
}

function inspectBuild(path: string) {
  const stat = lstatSync(path);
  if (stat.isDirectory()) {
    for (const name of readdirSync(path)) inspectBuild(join(path, name));
  } else if (stat.isFile()) {
    if (/^\.next\/server\/chunks\/[^/]+\.js\.map$/.test(path)) inspectServerMap(readFileSync(path));
    else inspectAsset(readFileSync(path));
  } else {
    throw Error('unexpected build entry');
  }
}

async function idle(signal: AbortSignal) {
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', guard, worker], {
    timeout: 30_000,
    killSignal: 'SIGKILL',
    maxBuffer: 16_384,
    signal,
  });
  const lines = stdout.trim().split('\n');
  const observation = JSON.parse(lines.at(-1) ?? '');
  if (lines[0] !== 'idle' || observation.command !== 'worker' || observation.status !== 'pass') {
    throw Error('idle worker failed');
  }
}

async function checkServer(
  shutdown: AbortSignal,
  stage: (name: string) => void,
  research = false,
  saved = false,
) {
  const started = performance.now();
  const deadline = AbortSignal.any([shutdown, AbortSignal.timeout(60_000)]);
  const accounts = ['first', 'second', 'third'].map((name) => ({ name, password: randomUUID() }));
  const config = await provision(accounts);
  const secret = randomBytes(32).toString('hex');
  const server = spawn(
    process.execPath,
    ['--import', guard, next, 'start', '--hostname', host, '--port', String(port)],
    {
      env: {
        ...process.env,
        ...(research ? { CONTEXT_API_KEY: 'synthetic', TURAS_RESEARCH_PASSWORD: 'synthetic' } : {}),
        ...(saved
          ? {
              TURAS_BUILD_HISTORY: JSON.stringify(
                config.split(',').map((r) => ({
                  subject: r.split(':')[0],
                  password: randomBytes(32).toString('hex'),
                })),
              ),
            }
          : {}),
        TURAS_BUILD_ACCESS: config,
        TURAS_SESSION_KEY: secret,
      },
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  );
  const closed = once(server, 'close');
  const lines = createInterface({ input: server.stdout });
  const ready = Promise.withResolvers<void>();
  // Next emits this only after its own bind. Never probe a listener just because
  // the port is open; another process could have taken it after the preflight.
  lines.on('line', (line) => {
    if (line.includes('Ready in ')) ready.resolve();
  });
  const stop = () => server.kill('SIGTERM');
  shutdown.addEventListener('abort', stop, { once: true });
  deadline.addEventListener('abort', () => ready.reject(Error('startup interrupted')), {
    once: true,
  });
  try {
    await Promise.race([
      ready.promise,
      closed.then(() => {
        throw Error('server exited');
      }),
    ]);
    stage('connection');
    const response = await fetch(`http://${host}:${port}/`, {
      redirect: 'manual',
      signal: deadline,
    });
    await response.body?.cancel();
    if (response.status !== 303) throw Error('server not ready');
    console.log(`Server startup: ${Math.round(performance.now() - started)} ms`);
    // A cookie is present, so these requests must pass through the page's
    // session verifier instead of the proxy's anonymous redirect.
    stage('expired');
    const expired = await startSession(
      accounts[0],
      config,
      secret,
      Math.floor(Date.now() / 1000) - lifetime - 60,
    );
    if (!expired) throw Error('expired fixture unavailable');
    for (const route of ['/current-engagements', '/engagement-details']) {
      const url = new URL(route, `http://${host}:${port}`);
      const result = await fetch(url, {
        headers: { cookie: cookieName + '=' + expired },
        redirect: 'manual',
        signal: deadline,
      });
      await result.body?.cancel();
      if (
        result.status !== 307 ||
        new URL(result.headers.get('location') ?? '', url).href !== url.origin + '/login'
      )
        throw Error('expired engagement session');
    }
    if (saved) {
      stage('saved conversation');
      await savedJourney(accounts[1]);
      stage('source review');
      await reviewerJourney(accounts[0]);
    } else if (research) await signedInResearch(accounts[0], stage);
    else await assertHomePage(inspectAsset, undefined, stage, accounts);
    if (server.exitCode !== null || server.signalCode !== null) throw Error('server exited');
  } finally {
    shutdown.removeEventListener('abort', stop);
    lines.close();
    stop();
    const force = setTimeout(() => server.kill('SIGKILL'), 5000);
    try {
      await closed;
    } finally {
      clearTimeout(force);
    }
  }
}

async function smoke() {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const stage = (name: string) => {
    if (/^[a-z ]{1,32}$/.test(name)) console.log('browser step ' + name);
  };
  let code: Exit = 2;
  let remedy = `runner: free 127.0.0.1:${port} and use a clean offline build with WebKit`;
  try {
    stage('preflight');
    const probe = createServer((socket) => socket.destroy());
    await once(probe.listen(port, host), 'listening');
    await probe[Symbol.asyncDispose]();
    if (
      readdirSync('.').some((name) => name.startsWith('.env')) ||
      ![next, worker, '.next/BUILD_ID'].every(existsSync)
    )
      throw Error('missing prerequisite');
    const { webkit } = await import('playwright');
    stage('executable');
    if (!existsSync(webkit.executablePath())) throw Error('missing WebKit');
    code = 1;
    remedy = 'maintainer: check the built asset exclusions';
    stage('assets');
    inspectBuild('.next/server');
    inspectBuild('.next/static');
    remedy = 'maintainer: verify credential-free idle worker exit';
    stage('worker');
    await idle(controller.signal);
    controller.signal.throwIfAborted();
    remedy = 'maintainer: check server startup, WebKit assertions and cleanup';
    stage('startup');
    await checkServer(controller.signal, stage);
    controller.signal.throwIfAborted();
    remedy = 'maintainer: signed-in public research journey';
    stage('research startup');
    await checkServer(controller.signal, stage, true);
    controller.signal.throwIfAborted();
    stage('history');
    remedy = 'maintainer: saved history journey';
    await checkServer(controller.signal, stage, true, true);
    controller.signal.throwIfAborted();
    code = 0;
  } catch {
    // Child logs and browser errors can contain sensitive payloads or paths.
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    report('BASE02', 'smoke', code, remedy);
  }
}

if (import.meta.main) await smoke();
