import { connect, type Socket } from 'node:net';
import type { Meter } from '../../src/server/run-inference.ts';
import { deliverySkill, deliverySkills, questions } from '../../src/server/run-session.ts';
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
  meter: Meter,
) {
  const index = questions.findIndex(([phrase]) => phrase === text);
  ensure(index >= 0 && index < 256 && questions[index][1] !== 'ambiguous');
  signal.throwIfAborted();
  const socket = connect({ host: '127.0.0.1', port, signal });
  socket.on('error', () => socket.destroy());
  try {
    socket.write(Buffer.of(index));
    let attempts = 0,
      pending = false,
      readOnce = false;
    let response = await byte(socket);
    while (response >= 4 && response <= 7) {
      signal.throwIfAborted();
      if (response === 4) {
        ensure(
          !pending &&
            !readOnce &&
            questions[index][1] === 'customer' &&
            (await read()) === 'verified',
        );
        readOnce = true;
      } else if (response === 5) {
        ensure(!pending && attempts < 4 && (await meter('reserve', ++attempts)));
        pending = true;
      } else {
        ensure(
          pending &&
            (response === 6 || response === 7) &&
            (await meter(response === 6 ? 'settle' : 'unknown', attempts)),
        );
        pending = false;
        ensure(response !== 7);
      }
      signal.throwIfAborted();
      socket.write(Buffer.of(1));
      response = await byte(socket);
    }
    ensure(
      !pending && (readOnce ? response > 0 : response === 0 && questions[index][1] === 'general'),
    );
    signal.throwIfAborted();
    const required = deliverySkill(text);
    ensure(required ? response === 8 + deliverySkills.indexOf(required) : response < 4);
    const skills = required
      ? [required]
      : ['customer-posture', 'customer-maturity-journey'].filter((_, i) => response & (1 << i));
    ensure(attempts === (skills.length ? skills.length + 2 : 1));
    return { attempts, skills, verified: response !== 0, general: response === 0 };
  } finally {
    socket.destroy();
  }
}
