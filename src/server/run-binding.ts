import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import type { ViewResult } from '../view/contracts.ts';
import { validId } from './data-policy.ts';

type Read = (release: (answer: ViewResult) => void) => Promise<void>;
type Capability = (session: string) => Promise<'verified' | 'unavailable'>;

// Eve compiles a separate copy of the tool. Share the async context carrier
// across both module copies in this trusted process, never a global caller.
const key = Symbol.for('turas.isolated.posture.v1');
const host = globalThis as typeof globalThis & { [key]?: AsyncLocalStorage<Capability> };
if (!Object.hasOwn(host, key))
  Object.defineProperty(host, key, { value: new AsyncLocalStorage<Capability>() });
const context = host[key];
if (!(context instanceof AsyncLocalStorage)) throw Error('missing isolated context');
const channel = context;

/** The tool receives neither protected text nor a reusable caller handle. */
export async function boundPosture(session: string) {
  return channel.getStore()?.(session) ?? 'unavailable';
}

/** Keep profile data on the service side. Reopen current scope synchronously
 * under the service release lock after the controlled turn has settled. */
export async function withPosture(
  session: string,
  signal: AbortSignal,
  read: Read,
  execute: () => Promise<boolean>,
  send: (answer: ViewResult) => void,
) {
  if (!validId(session) || signal.aborted || channel.getStore()) return false;
  let closed = false;
  let used = false;
  let observed: ViewResult | undefined;
  const capability: Capability = async (caller) => {
    if (closed || used || caller !== session || signal.aborted) return 'unavailable';
    used = true;
    await read((answer) => {
      if (
        !closed &&
        !signal.aborted &&
        answer.status === 'complete' &&
        (('profile' in answer && answer.profile) ||
          ('delivery' in answer && answer.delivery.length > 0))
      )
        observed = structuredClone(answer);
    });
    return observed && !closed && !signal.aborted ? 'verified' : 'unavailable';
  };
  try {
    if (!(await channel.run(capability, execute))) return false;
  } finally {
    closed = true;
  }
  if (!observed || signal.aborted) return false;
  let released = false;
  let open = true;
  try {
    await read((answer) => {
      if (open && !released && !signal.aborted && isDeepStrictEqual(observed, answer)) {
        released = true;
        send(answer);
      }
    });
  } finally {
    open = false;
  }
  return released;
}

/** In a separate controlled worker the host retains the complete read and
 * the final lock. Only the single verified/unavailable result crosses over. */
export async function remotePosture(
  session: string,
  signal: AbortSignal,
  read: () => ReturnType<Capability>,
  execute: () => Promise<boolean>,
) {
  if (!validId(session) || signal.aborted || channel.getStore()) return false;
  let open = true,
    used = false;
  try {
    return await channel.run(async (caller) => {
      if (!open || used || caller !== session || signal.aborted) return 'unavailable';
      used = true;
      const status = await read();
      return open && !signal.aborted ? status : 'unavailable';
    }, execute);
  } finally {
    open = false;
  }
}
