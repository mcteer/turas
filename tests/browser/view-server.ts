import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import next from 'next';
import { cookieName, provision, startSession } from '../../src/access.ts';
import { directory } from '../../src/server/view-directory.ts';
import { delayed, type Progress, progress } from '../integration/run-progress.ts';
import { withViewHost } from '../integration/view-host.ts';

// Startup qualification has a separate synthetic session with no customers.
// No browser-supplied identity, fixture flag or hosted route.
if (import.meta.main) {
  const password = randomUUID();
  process.env.TURAS_BUILD_ACCESS = await provision(
    ['reader', 'second', 'third'].map((name) => ({
      name,
      password: name === 'reader' ? password : randomUUID(),
    })),
  );
  process.env.TURAS_SESSION_KEY = randomBytes(32).toString('hex');
  const ticket = await startSession(
    { name: 'reader', password },
    process.env.TURAS_BUILD_ACCESS,
    process.env.TURAS_SESSION_KEY,
  );
  if (!ticket) throw Error('Isolated login failed');
  const app = next({ dev: false, hostname: '127.0.0.1', port: 3000 });
  await app.prepare();
  const list = directory();
  const access = {
    workspace: randomUUID(),
    actor: randomUUID(),
    principal: randomUUID(),
    policy: 1,
    access: 1,
    expires: Date.now() + 60000,
    audience: 'internal',
    subjects: [],
  } as const;
  let order: { chat: string; value: Progress; deadline: number } | undefined;
  try {
    await withViewHost(
      async (request, send) => {
        const page = request.action === 'directory' ? list.page(access, request.cursor) : null;
        send(page ?? { status: 'unavailable' });
      },
      async () => {
        await once(process, 'SIGTERM');
      },
      (req, res) => {
        req.headers.cookie = cookieName + '=' + ticket;
        return app.getRequestHandler()(req, res);
      },
      3000,
      async (input, send) => {
        if (Date.now() >= access.expires) return send({ status: 'unavailable' });
        if (!order && delayed(input) && input.action === 'start')
          order = {
            chat: input.chat,
            value: progress(input.turn, 1, 'active'),
            deadline: Date.now() + 20000,
          };
        if (!order || input.chat !== order.chat || Date.now() >= order.deadline)
          return send({ status: 'unavailable' });
        if (input.action === 'history')
          return send({ status: 'history', entries: [order.value], cursor: null });
        if (
          input.turn !== order.value.turn ||
          input.action === 'resume' ||
          (input.action === 'start' && !delayed(input))
        )
          return send({ status: 'unavailable' });
        if (input.action === 'cancel' && input.expected === 1)
          order.value = progress(input.turn, 1, 'cancelled');
        send(order.value);
      },
    );
  } finally {
    await app.close();
  }
}
