import { once } from 'node:events';
import { type AddressInfo, createServer, type Socket } from 'node:net';
import { deliverySkill, deliverySkills, questions } from '../../src/server/run-session.ts';
import { requireCondition as ensure } from '../integration/run.ts';
import { byte } from '../integration/run-channel.ts';
import { remoteTurn } from './run-eve.ts';

async function serve(socket: Socket) {
  const abort = new AbortController();
  socket.once('close', () => abort.abort());
  socket.on('error', () => socket.destroy());
  const timer = setTimeout(() => socket.destroy(), 5000);
  try {
    const [text, kind] = questions[await byte(socket)] ?? [];
    ensure(text && kind !== 'ambiguous');
    const result = await remoteTurn(
      text,
      abort.signal,
      async () => {
        ensure(kind === 'customer');
        socket.write(Buffer.of(4));
        ensure((await byte(socket)) === 1);
        return 'verified';
      },
      async (event) => {
        socket.write(Buffer.of(event === 'reserve' ? 5 : event === 'settle' ? 6 : 7));
        return (await byte(socket)) === 1;
      },
    );
    ensure((result.general && kind === 'general') || (result.verified && kind === 'customer'));
    const required = deliverySkill(text);
    if (required) {
      ensure(result.skills.length === 1 && result.skills[0] === required);
      socket.end(Buffer.of(8 + deliverySkills.indexOf(required)));
      return;
    }
    ensure(
      result.skills.every(
        (name) => name === 'customer-posture' || name === 'customer-maturity-journey',
      ),
    );
    const code = result.skills.reduce((n, name) => n | (name === 'customer-posture' ? 1 : 2), 0);
    socket.end(Buffer.of(code));
  } catch {
    socket.destroy();
  } finally {
    clearTimeout(timer);
  }
}
export async function withSkillServer<T>(port: 0 | 3002, run: (port: number) => Promise<T>) {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    void serve(socket);
  });
  server.maxConnections = 2;
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  try {
    return await run((server.address() as AddressInfo).port);
  } finally {
    const closed = once(server, 'close');
    server.close();
    for (const socket of sockets) socket.destroy();
    await closed;
  }
}
