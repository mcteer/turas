import { AsyncLocalStorage } from 'node:async_hooks';
import { openBudget, remaining, reserve, settle } from './run-budget.ts';
import { admitRoute, type Destination } from './run-route.ts';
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
  if (!intent || intent.kind === 'ambiguous' || intent.phrase !== phrase || channel.getStore())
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
      result = await wire();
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
