import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import type { ViewResult } from '../view/contracts.ts';
import { shape, validateEnvelope, validId } from './data-policy.ts';
import { usablePosture } from './view-contract.ts';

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
      if (!closed && !signal.aborted && usablePosture(answer)) observed = structuredClone(answer);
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
      if (
        open &&
        !released &&
        !signal.aborted &&
        usablePosture(answer) &&
        isDeepStrictEqual(observed, answer)
      ) {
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

/** Only propose a bounded trial. The business owner accepts outcomes after
 * independent evidence, never from a change in elapsed time alone. */
export function expansionDecision(raw: unknown, permitted: (revision: string) => boolean) {
  if (
    !validateEnvelope(raw) ||
    !shape(raw, [
      'receiver',
      'cases',
      'minutes',
      'days',
      'need',
      'eligibility',
      'risk',
      'disposition',
      'alternatives',
      'windowDays',
      'stop',
      'verified',
    ]) ||
    raw.verified !== false ||
    !validId(raw.need) ||
    !validId(raw.eligibility) ||
    !validId(raw.risk) ||
    ![raw.need, raw.eligibility, raw.risk].every((key) => permitted(key)) ||
    typeof raw.receiver !== 'string' ||
    !raw.receiver.trim() ||
    typeof raw.stop !== 'string' ||
    !raw.stop.trim() ||
    ![raw.cases, raw.windowDays].every(
      (n) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0,
    ) ||
    !Array.isArray(raw.alternatives) ||
    !raw.alternatives.includes('no-change') ||
    !raw.alternatives.includes('enablement') ||
    !Array.isArray(raw.days) ||
    !Array.isArray(raw.minutes) ||
    ![raw.days, raw.minutes].every(
      (pair) => pair.length === 2 && pair.every((n) => Number.isSafeInteger(n) && n >= 0),
    ) ||
    !['deferred', 'dismissed', 'open'].some((state) => state === raw.disposition)
  )
    return null;
  const recommendation =
    raw.disposition === 'open' && raw.days[1] < raw.days[0] ? 'test-enablement' : 'hold';
  return {
    recommendation,
    receiver: raw.receiver,
    stop: raw.stop,
    cases: raw.cases,
    windowDays: raw.windowDays,
    days: [Number(raw.days[0]), Number(raw.days[1])] as const,
    minutes: [Number(raw.minutes[0]), Number(raw.minutes[1])] as const,
    laborSaved: Math.max(0, raw.minutes[0] - raw.minutes[1]),
    verified: false,
  };
}
