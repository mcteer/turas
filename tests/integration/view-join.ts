import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { contextStyle } from './context-style.ts';
import type { DataRun } from './data-run.ts';
import { requireCondition as ensure } from './run.ts';
import { managementFor } from './run-postgres.ts';
import { inspectRuntime } from './run-turn.ts';
import { withViewHost } from './view-host.ts';
import type { viewStore } from './view-store.ts';

// Check the raw target before URL normalization. Only page URLs need queries.
export function fixtureTarget(path: string) {
  return (
    /^\/(?:current-engagements|engagement-details|customer-profiles|customer-profile-details)?(?:\?[^#]*)?$/.test(
      path,
    ) || /^\/_next\/static\/chunks\/[a-zA-Z0-9_-]+\.(?:js|css)$/.test(path)
  );
}

// The supervisor places this one-run marker in the database container only.
// An ordinary DATA invocation never listens for browser requests.
export async function joinBrowser(
  run: DataRun,
  read: ReturnType<typeof viewStore>,
  phase: 'before' | 'after',
  runtime: ReturnType<typeof viewStore>,
  procurement: import('./knowledge-session.ts').Procurement,
) {
  const intent = '/private/view-run';
  if (!existsSync(intent)) return;
  const bound = (path: string) => {
    const stat = lstatSync(path);
    ensure(
      stat.isFile() &&
        stat.nlink === 1 &&
        stat.uid === 0 &&
        (stat.mode & 0o777) === 0o444 &&
        stat.size === 36 &&
        readFileSync(path, 'utf8') === run.run,
    );
  };
  bound(intent);
  ensure(read !== runtime);
  // Recheck the committed change through the original session before
  // releasing either tab. Only the initial posture can use a cold reader.
  if (phase === 'after') await inspectRuntime(read, true);
  run.check();
  const response = await fetch('http://127.0.0.1:3001/session', {
    method: 'POST',
    headers: {
      origin: 'http://127.0.0.1:3001',
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ username: 'reader', password: run.run }),
    redirect: 'manual',
    signal: AbortSignal.timeout(5000),
  });
  await response.body?.cancel();
  const ticket = response.headers.get('set-cookie')?.split(';')[0];
  ensure(response.status === 303 && !!ticket && ticket.startsWith('turas-session='));
  const browser = async () => {
    const deadline = Date.now() + 30000;
    writeFileSync('/private/journal/view-' + phase, run.run, { flag: 'wx', mode: 0o400 });
    const ack = '/private/view-' + phase;
    while (!existsSync(ack)) {
      ensure(Date.now() < deadline);
      await delay(50);
    }
    bound(ack);
    run.check();
  };
  // Both readers observe one fixed posture. Independent selections and
  // chats let the runtime checks overlap the UI. Drain both before mutation.
  const exercise = async () => {
    const results = await Promise.allSettled([
      browser(),
      phase === 'before' ? inspectRuntime(runtime, false) : Promise.resolve(),
    ]);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    run.check();
  };
  const page: import('node:http').RequestListener = (req, res) => {
    // Fixed loopback only. The disposable run ID is a synthetic fixture.
    // Never forward browser credentials or cookies.
    const path = req.url ?? '';
    if (path === '/context-management.css' && req.headers.host === '127.0.0.1:3003') {
      res
        .writeHead(200, { 'Content-Type': 'text/css', 'X-Content-Type-Options': 'nosniff' })
        .end(contextStyle);
      return;
    }
    if (!fixtureTarget(path)) {
      res.writeHead(404).end();
      return;
    }
    const get = request(
      {
        host: '127.0.0.1',
        port: 3001,
        method: 'GET',
        path,
        timeout: 5000,
        headers: {
          cookie: ticket,
        },
      },
      (reply) => {
        if (reply.statusCode !== 200) {
          reply.resume();
          res.writeHead(502).end();
          return;
        }
        for (const name of [
          'content-type',
          'content-security-policy',
          'x-content-type-options',
          'referrer-policy',
        ]) {
          const value = reply.headers[name];
          if (value) res.setHeader(name, value);
        }
        reply.pipe(res);
      },
    );
    get.on('error', () => res.destroy());
    get.on('timeout', () => get.destroy());
    res.on('close', () => get.destroy());
    get.end();
  };
  if (phase === 'after') return withViewHost(read, exercise, page, 3000, read.run);
  const management = managementFor(run);
  ensure(management);
  const ticketPath = '/private/view-management';
  const info = lstatSync(ticketPath);
  ensure(
    info.uid === 0 &&
      info.nlink === 1 &&
      info.isFile() &&
      info.size === 32 &&
      (info.mode & 0o777) === 0o444,
  );
  const secret = readFileSync(ticketPath, 'utf8');
  ensure(/^[a-f0-9]{32}$/.test(secret));
  await management(
    (manager, author) =>
      withViewHost(
        async () => {},
        () => withViewHost(read, exercise, page, 3000, read.run, author),
        page,
        { ticket: secret },
        undefined,
        manager,
      ),
    procurement,
  );
}
