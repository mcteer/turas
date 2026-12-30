import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import {
  type Budget,
  openBudget,
  primaryDeadline,
  remaining,
  reserve,
  settle,
} from './run-budget.ts';
import { hasCoordinator } from './run-children.ts';
import { admitRoute, type Destination, type Slot } from './run-route.ts';
import { question } from './run-session.ts';

export type AttemptEvent = 'reserve' | 'settle' | 'unknown';
export type Meter = (event: AttemptEvent, step: number) => Promise<boolean>;
type Invocation = <T>(text: string | null, prior: number, wire: () => T) => Promise<T>;

// Eve bundles authored modules separately. Scope only the capability carrier
// across copies. A retained function loses authority when its turn closes.
const key = Symbol.for('turas.controlled.inference.v1');
const host = globalThis as typeof globalThis & { [key]?: AsyncLocalStorage<Invocation> };
if (!Object.hasOwn(host, key))
  Object.defineProperty(host, key, { value: new AsyncLocalStorage<Invocation>() });
const context = host[key];
if (!(context instanceof AsyncLocalStorage)) throw Error('missing inference context');
const channel = context;
export async function controlledCall<T>(text: string | null, prior: number, wire: () => T) {
  const invoke = channel.getStore();
  if (!invoke) throw Error('inactive model');
  return invoke(text, prior, wire);
}

/** Fixed offline economics. The synthetic upper bound is one microdollar
 * per dispatch. Only a completed local mock is known to cost zero. */
export function fixtureRoute(slot: 'primary' | 'backup', expires: number): Destination {
  return {
    slot,
    expires,
    owner: 'Turi',
    revision: '2026-12-21',
    model: slot === 'primary' ? 'openai/gpt-6.2-sol' : 'anthropic/claude-sonnet-5.5',
    provider: slot === 'primary' ? 'openai' : 'anthropic',
    account: 'isolated',
    transport: 'controlled',
    tools: true,
    schema: 'run-v1',
    input: 'text',
    region: 'fixture',
    retention: 0,
    priceMicros: 1,
    context: 32768,
    available: true,
  };
}

export async function withInference<T>(
  phrase: string,
  signal: AbortSignal,
  meter: Meter,
  execute: () => Promise<T>,
) {
  const intent = question(phrase);
  const order = phrase === 'Check the controlled work order.' && hasCoordinator();
  if (
    (!order && (!intent || intent.kind === 'ambiguous' || intent.phrase !== phrase)) ||
    channel.getStore()
  )
    throw Error('invalid fixture');
  let open = true,
    pending = false,
    count = 0;
  let budget = openBudget('account', Date.now());
  const expires = budget.started + remaining(budget, budget.started).ms;
  const active = () => open && !signal.aborted && Date.now() < expires;
  const invoke: Invocation = async <R>(text: string | null, prior: number, wire: () => R) => {
    if (!active() || pending || text !== phrase || prior !== count) throw Error('denied dispatch');
    pending = true;
    const step = ++count;
    const id = `model-${step}`;
    const now = Date.now();
    // Only the synthetic phrase and fixed skill bodies / status replies are
    // available. Charge a conservative full context allowance for each call.
    const route = admitRoute(
      {
        owner: 'Turi',
        purpose: 'posture',
        output: 2048,
        parts: [
          { kind: 'message', classification: 'synthetic', tokens: 8192, approved: true, expires },
          {
            kind: 'tool',
            classification: 'synthetic',
            tokens: prior * 4096 + 1,
            approved: true,
            expires,
          },
        ],
      },
      fixtureRoute('primary', expires),
      now,
    );
    const next = route && reserve(budget, id, [route.priceMicros], 0, now);
    if (!next || !(await meter('reserve', step)) || !active()) throw Error('reservation refused');
    budget = next;
    let result: Awaited<R>;
    try {
      result = await bounded(signal, expires - Date.now(), async () => await wire());
    } catch {
      await meter('unknown', step);
      throw Error('controlled inference failed');
    }
    const paid = settle(budget, id, 1, 0);
    if (!paid || !(await meter('settle', step)) || !active()) throw Error('settlement refused');
    budget = paid;
    pending = false;
    return result;
  };
  try {
    return await channel.run(invoke, execute);
  } finally {
    open = false;
  }
}

type Route = NonNullable<ReturnType<typeof admitRoute>>;
type Observation = {
  outcome: 'ok' | 'rate' | 'timeout' | 'outage' | 'refused' | 'unknown' | 'invalid' | 'interrupted';
  model: string;
  provider: string;
  attempts: number;
  micros: number | 'unknown';
};
type Step = {
  // Select one recovery policy before admission. A correction consumes
  // the backup slot and cannot be combined with provider failover.
  correction?: boolean;
  request: unknown;
  step: string;
  budget: Budget;
  signal: AbortSignal;
  now: () => number;
  route: (slot: Slot) => Destination | null;
  record: (phase: 'intent' | 'result', route: Route, observed?: Observation) => Promise<boolean>;
  send: (route: Route, signal: AbortSignal) => Promise<Observation>;
};

// Revalidate after durable intent and through completion. An ignored abort
// must not allow a late response to escape or start another dispatch.
async function bounded<T>(
  signal: AbortSignal,
  ms: number,
  send: (signal: AbortSignal) => Promise<T>,
) {
  if (!Number.isSafeInteger(ms) || ms < 1) throw Error('expired turn');
  const active = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
  active.throwIfAborted();
  const stopped = Promise.withResolvers<never>();
  const cancel = () => stopped.reject(Error('cancelled dispatch'));
  active.addEventListener('abort', cancel, { once: true });
  try {
    return await Promise.race([stopped.promise, send(active)]);
  } finally {
    active.removeEventListener('abort', cancel);
  }
}

/** Controlled application-owned steps use one destination at a time. An
 * uncertain response never authorizes an automatic retry. */
export async function applicationStep(step: Step) {
  let budget = step.budget;
  const blocked = () => ({ status: 'blocked' as const, budget });
  const { request, now, signal } = step;
  const check = (slot: Slot) => {
    const raw = step.route(slot);
    return raw?.slot === slot ? admitRoute(request, raw, now()) : null;
  };
  const first = check('primary');
  const correction = step.correction === true;
  const backup = correction ? first : check('backup');
  if (!first || signal.aborted) return blocked();
  const routes = backup ? [first, backup] : [first];
  const start = now();
  const end = start + remaining(budget, start).ms;
  const deadline = backup ? primaryDeadline(start, end, 100, 1000) : end - 100;
  if (!deadline || deadline <= start) return blocked();
  const reserved = reserve(
    budget,
    step.step,
    routes.map((r) => r.priceMicros),
    0,
    start,
  );
  if (!reserved) return blocked();
  budget = reserved;
  for (const [index, route] of routes.entries()) {
    Object.freeze(route);
    const current = () => !signal.aborted && isDeepStrictEqual(route, check(route.slot));
    const until = Math.min(index === 0 ? deadline : end - 100, route.expires);
    if (!current() || now() >= until || !(await step.record('intent', route)) || !current())
      return blocked();
    let observed: Observation;
    try {
      observed = await bounded(signal, until - now(), (active) => step.send(route, active));
    } catch {
      observed = {
        outcome: 'unknown',
        model: 'unknown',
        provider: 'unknown',
        attempts: 0,
        micros: 'unknown',
      };
    }
    const exact =
      observed?.model === route.model &&
      observed.provider === route.provider &&
      observed.attempts === 1 &&
      ['ok', 'rate', 'outage', 'timeout', 'refused', 'unknown', 'invalid', 'interrupted'].includes(
        observed.outcome,
      );
    const charge = exact ? observed.micros : 'unknown';
    const paid = settle(budget, step.step, index + 1, charge);
    const known = paid && exact && charge !== 'unknown';
    const evidence: Observation = known
      ? {
          outcome: observed.outcome,
          model: route.model,
          provider: route.provider,
          attempts: 1,
          micros: charge,
        }
      : {
          outcome: 'unknown',
          model: 'unknown',
          provider: 'unknown',
          attempts: 0,
          micros: 'unknown',
        };
    if (!(await step.record('result', route, evidence)) || !paid) return blocked();
    budget = paid;
    if (!known || !current() || now() >= until) return blocked();
    if (observed.outcome === 'ok') return { status: 'complete' as const, budget, route };
    if (
      correction
        ? observed.outcome !== 'invalid'
        : !['rate', 'timeout', 'outage'].includes(observed.outcome)
    )
      return blocked();
  }
  return blocked();
}
