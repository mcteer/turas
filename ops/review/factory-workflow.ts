import { createHash } from 'node:crypto';
import {
  admitCopy,
  admitCycle,
  type CopyGrant,
  type Cycle,
  type PilotFacts,
  pilotReady,
} from './factory.ts';
import type { openRecords } from './records.ts';

type Delivery = {
  cycle: string;
  owner: string;
  destination: string;
  deployment: string;
  observation: string;
  audience: string;
  deadline: number;
};
type Lookup = { key: string; count: number; receipt?: string; fence?: string };
/** Private operator adapter only. active checks current owner, withdrawal and shared meter.
 * dispatch must atomically enforce that scope and any absence fence at the destination,
 * with one unique key per operation. No delivery payload or deployment authority. */
export type Inbox = {
  records: ReturnType<typeof openRecords>;
  now(): number;
  active(job: Readonly<Delivery>): boolean;
  dispatch(key: string, fence: string | null, signal: AbortSignal): Promise<void>;
  lookup(key: string, signal: AbortSignal): Promise<Lookup | null>;
  backoff(signal: AbortSignal): Promise<void>;
};
const digest = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);

/** Exercise the private handoff. An uncertain result requires private escalation.
 * No network host is installed. Never automatically replay an uncertain dispatch. */
export async function deliverReference(input: Delivery, host: Inbox, cancel?: AbortSignal) {
  try {
    const { cycle, owner, destination, deployment, observation, audience, deadline } = input;
    const fields = [cycle, owner, destination, deployment, observation, audience];
    if (!fields.every(digest) || !Number.isSafeInteger(deadline)) return 'hold';
    const job = Object.freeze({
      cycle,
      owner,
      destination,
      deployment,
      observation,
      audience,
      deadline,
    });
    const db = host.records;
    const key = createHash('sha256')
      .update(JSON.stringify(['report', ...fields, deadline]))
      .digest('hex');
    const remaining = deadline - host.now();
    if (!Number.isSafeInteger(remaining) || remaining <= 0) return 'hold';
    const timeout = AbortSignal.timeout(Math.min(remaining, 10000));
    const signal = cancel ? AbortSignal.any([timeout, cancel]) : timeout;
    const check = () => {
      if (
        signal.aborted ||
        !(host.now() < deadline) ||
        host.active(job) !== true ||
        !fields.every((ref) => db.available(ref))
      )
        throw Error('Unavailable');
    };
    check();
    if (!db.effect(cycle, 'reportScope')) {
      db.reserve(cycle, 'reportScope', 0);
      db.confirm(cycle, 'reportScope', key, 0, (r) => r === key);
    }
    if (db.effect(cycle, 'reportScope')?.receipt !== key) return 'hold';
    async function send(slot: string, fence: string | null) {
      check();
      db.reserve(cycle, slot, 0);
      check();
      try {
        await host.dispatch(key, fence, signal);
      } catch {
        return false;
      }
      return true;
    }
    const existing = db.effect(cycle, 'report');
    if (!existing && !(await send('report', null))) return 'uncertain';
    check();
    let result = await host.lookup(key, signal).catch(() => null);
    check();
    if (
      result?.key === key &&
      result.count === 0 &&
      digest(result.fence) &&
      result.receipt === undefined
    ) {
      if (!existing || existing.state === 'confirmed' || db.effect(cycle, 'retry')) return 'hold';
      await host.backoff(signal);
      if (!(await send('retry', result.fence))) return 'uncertain';
      check();
      result = await host.lookup(key, signal).catch(() => null);
      check();
    }
    if (!result) return 'uncertain';
    const { receipt } = result;
    if (
      result.key !== key ||
      result.count !== 1 ||
      !digest(receipt) ||
      result.fence !== undefined ||
      !db.available(receipt)
    )
      return 'hold';
    const prior = db.effect(cycle, 'report');
    if (prior?.state === 'confirmed' && prior.receipt !== receipt) return 'hold';
    if (prior?.state !== 'confirmed') db.confirm(cycle, 'report', receipt, 0, (r) => r === receipt);
    // The retry slot records consumption of the one retry, never a second inbox receipt.
    if (db.effect(cycle, 'retry')?.state === 'uncertain') {
      const settled = createHash('sha256')
        .update(JSON.stringify(['retry', key, receipt]))
        .digest('hex');
      db.confirm(cycle, 'retry', settled, 0, (r) => r === settled);
    }
    return 'confirmed';
  } catch {
    return 'hold';
  }
}

type Pin = Parameters<typeof pilotReady>[0];
type Tree = Parameters<typeof admitCopy>[0];
type Rehearsal = {
  now(): number;
  current(c: Cycle): boolean;
  // Atomic compare-and-create, including reauthorization and shared limits.
  claim(c: Cycle): Cycle | null;
  open(signal: AbortSignal): Promise<{
    run(signal: AbortSignal): Promise<void>;
    capture(signal: AbortSignal): Promise<{ pin: Pin; base: Tree; head: Tree }>;
    close(signal: AbortSignal): Promise<boolean>;
  }>;
  assess(pin: Pin, signal: AbortSignal): Promise<PilotFacts>;
};
/** Fixture orchestration only. No release or provider credentials. */
export async function rehearse(input: Cycle, grant: CopyGrant, host: Rehearsal) {
  try {
    const cycle = Object.freeze({ ...input });
    const approved = Object.freeze({ ...grant });
    const active = () => admitCycle(cycle, null, host.current(cycle), host.now()) === 'start';
    if (!active()) return 'hold';
    const state = admitCycle(cycle, host.claim(cycle), host.current(cycle), host.now());
    if (state !== 'start') return state;
    const signal = AbortSignal.timeout(Math.min(cycle.deadline - host.now(), 60000));
    const box = await host.open(signal);
    let pin: Pin;
    let retired = false;
    try {
      if (signal.aborted || !active()) return 'hold';
      await box.run(signal);
      if (signal.aborted || !active()) return 'hold';
      const result = await box.capture(signal);
      if (!admitCopy(result.base, result.head, approved)) return 'hold';
      pin = Object.freeze({ ...result.pin });
    } finally {
      retired = await box.close(AbortSignal.timeout(5000));
    }
    if (retired !== true || signal.aborted || !active()) return 'hold';
    const facts = await host.assess(pin, signal);
    if (
      !signal.aborted &&
      active() &&
      cycle.policy === facts.policy &&
      pilotReady(pin, facts, host.now())
    )
      return 'simulated';
  } catch {
    return 'hold';
  }
  return 'hold';
}
