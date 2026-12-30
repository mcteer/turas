import { connect, type Socket } from 'node:net';
import { questions } from '../../src/server/run-session.ts';
import { requireCondition as ensure } from './run.ts';

// One byte per request, tool response or result. No text, credentials, IDs or
// evidence over the isolated VIEW loopback. Each turn owns one connection.
export async function byte(socket: Socket) {
  const { value, done } = await socket.iterator({ destroyOnReturn: false }).next();
  ensure(!done && Buffer.isBuffer(value) && value.length === 1);
  return value[0] as number;
}

export async function askSkill(
  port: number,
  text: string,
  signal: AbortSignal,
  read: () => Promise<'verified' | 'unavailable'>,
) {
  const index = questions.findIndex(([phrase]) => phrase === text);
  ensure(index >= 0 && index < 256 && questions[index][1] !== 'ambiguous');
  signal.throwIfAborted();
  const socket = connect({ host: '127.0.0.1', port, signal });
  socket.on('error', () => socket.destroy());
  try {
    socket.write(Buffer.of(index));
    let response = await byte(socket);
    if (response === 4) {
      ensure(questions[index][1] === 'customer' && (await read()) === 'verified');
      signal.throwIfAborted();
      socket.write(Buffer.of(1));
      response = await byte(socket);
      ensure(response > 0 && response < 4);
    } else ensure(response === 0 && questions[index][1] === 'general');
    signal.throwIfAborted();
    const skills = ['customer-posture', 'customer-maturity-journey'].filter(
      (_, i) => response & (1 << i),
    );
    return { skills, verified: response !== 0, general: response === 0 };
  } finally {
    socket.destroy();
  }
}
