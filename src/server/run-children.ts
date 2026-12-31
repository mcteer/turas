import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { shape, validateEnvelope, validId } from './data-policy.ts';

type Grant = {
  root: string;
  actor: string;
  workspace: string;
  generation: number;
  subject: string;
  revision: string;
  purpose: 'fixture';
  audience: 'internal';
  expires: number;
};
type Extension = 'best-practices' | 'solution-builder';
type Child = 'customer-recon' | 'product-capabilities' | Extension;
export type Order = Grant & {
  owner: Child;
  intent: 'inspect' | 'verify';
  tools: ['read'];
  output: 'coverage';
  attempts: 1;
};
type Answer = Readonly<{
  owner: Child;
  revision: string;
  coverage: 'fixture';
  outcome: 'complete';
}>;

/** One coordinator per admitted root and generation. Children can return a
 * need to the parent but receive neither the dispatcher nor the caller grant. */
export function coordinate(
  grant: Grant,
  now: () => number,
  current: () => boolean,
  execute: (
    work: Pick<Order, 'owner' | 'intent' | 'revision'>,
    signal: AbortSignal,
  ) => Promise<unknown>,
  // Private ledger only. The caller must fence its writes on generation.
  ledger?: { load(key: string): string | undefined; save(key: string, record: string): void },
  staged: readonly Extension[] = [],
) {
  const extensions = new Set(staged);
  const admitted =
    validateEnvelope(grant) &&
    shape(grant, [
      'actor',
      'workspace',
      'root',
      'subject',
      'revision',
      'generation',
      'expires',
      'purpose',
      'audience',
    ]) &&
    grant.purpose === 'fixture' &&
    grant.audience === 'internal' &&
    Number.isSafeInteger(grant.expires) &&
    Number.isSafeInteger(grant.generation) &&
    grant.generation > 0 &&
    [grant.actor, grant.root, grant.workspace, grant.subject, grant.revision].every(validId);
  if (!admitted)
    return async (_raw: unknown, _ancestors: readonly Child[]): Promise<Answer | null> => null;
  // Only validated primitives survive admission. Never copy rejected input.
  const root = Object.freeze({ ...grant });
  const tasks = new Map<string, { expires: number; task: Promise<Answer | null> }>();
  let active = 0;
  return async function dispatch(
    raw: unknown,
    ancestors: readonly Child[],
  ): Promise<Answer | null> {
    if (
      !validateEnvelope(raw) ||
      !shape(raw, [
        'root',
        'actor',
        'workspace',
        'subject',
        'revision',
        'purpose',
        'audience',
        'expires',
        'generation',
        'intent',
        'owner',
        'tools',
        'output',
        'attempts',
      ])
    )
      return null;
    const { owner, intent, tools, expires } = raw;
    const valid = () =>
      current() &&
      typeof expires === 'number' &&
      Number.isSafeInteger(expires) &&
      expires <= root.expires &&
      expires > now();
    if (
      (owner !== 'customer-recon' &&
        owner !== 'product-capabilities' &&
        !((owner === 'best-practices' || owner === 'solution-builder') && extensions.has(owner))) ||
      (intent !== 'inspect' && intent !== 'verify') ||
      !Array.isArray(ancestors) ||
      ancestors.length !== 0 ||
      !Array.isArray(tools) ||
      tools.length !== 1 ||
      tools[0] !== 'read' ||
      raw.output !== 'coverage' ||
      raw.attempts !== 1 ||
      typeof expires !== 'number' ||
      !valid() ||
      Object.entries(root).some(([key, value]) => key !== 'expires' && raw[key] !== value)
    )
      return null;
    const key = JSON.stringify([owner, intent]);
    const existing = tasks.get(key);
    if (existing) {
      // A changed deadline cannot create a second reservation or extend the first.
      if (existing.expires !== expires) return null;
      const prior = await existing.task;
      return valid() ? prior : null;
    }
    if (active >= 2 || tasks.size >= 4) return null;
    active++;
    const { revision } = root;
    const work = async (): Promise<Answer | null> => {
      try {
        const ms = expires - now();
        if (ms <= 0 || ms > 180000) return null;
        const signal = AbortSignal.timeout(ms);
        // Keep private scope identifiers out of ledger keys. Generation
        // changes on resume, while the logical reservation stays the same.
        const identity = createHash('sha256')
          .update(
            JSON.stringify([
              'fixture-child-v1',
              root.root,
              root.actor,
              root.workspace,
              root.subject,
              revision,
              root.purpose,
              root.audience,
              owner,
              intent,
            ]),
          )
          .digest('hex');
        const saved = ledger?.load(identity);
        let answer: unknown;
        if (saved !== undefined) {
          if (saved.length > 512) return null;
          const previous = JSON.parse(saved);
          if (
            !shape(previous, ['generation', 'expires', 'answer']) ||
            previous.expires !== expires ||
            typeof previous.generation !== 'number' ||
            !Number.isSafeInteger(previous.generation) ||
            previous.generation < 1 ||
            previous.generation > root.generation
          )
            return null;
          answer = previous.answer;
        } else {
          answer = await execute({ owner, intent, revision }, signal);
        }
        if (
          signal.aborted ||
          !valid() ||
          !validateEnvelope(answer) ||
          !shape(answer, ['owner', 'revision', 'coverage', 'outcome']) ||
          answer.owner !== owner ||
          answer.revision !== revision ||
          answer.coverage !== 'fixture' ||
          answer.outcome !== 'complete'
        )
          return null;
        const verified = Object.freeze({
          owner,
          revision,
          coverage: 'fixture',
          outcome: 'complete',
        } as const);
        if (saved === undefined)
          ledger?.save(
            identity,
            JSON.stringify({ generation: root.generation, expires, answer: verified }),
          );
        return valid() ? verified : null;
      } catch {
        return null;
      } finally {
        active--;
      }
    };
    // Reserve before entering any worker callback, including synchronous re-entry.
    const pending = Promise.withResolvers<Answer | null>();
    tasks.set(key, { expires, task: pending.promise });
    void work().then(pending.resolve, pending.reject);
    return pending.promise;
  };
}

// Replace the parent capability when entering a child. Only the matching
// isolated model may spend its single reservation. No prompt supplies scope.
type Binding = {
  kind: 'root' | Child;
  allows: (owner: Child) => boolean;
  claim: (id: string) => Promise<boolean>;
};
const key = Symbol.for('turas.isolated.orders.v1');
const host = globalThis as typeof globalThis & { [key]?: AsyncLocalStorage<Binding> };
if (!Object.hasOwn(host, key))
  Object.defineProperty(host, key, { value: new AsyncLocalStorage<Binding>() });
const local = host[key];
if (!(local instanceof AsyncLocalStorage)) throw Error('missing work context');
const orders = local;
async function bind<T>(
  kind: Binding['kind'],
  expected: string,
  signal: AbortSignal,
  perform: () => Promise<boolean>,
  execute: () => Promise<T>,
  staged: readonly Extension[] = [],
  parentActive: () => boolean = () => true,
) {
  const extensions = new Set(staged);
  let open = true,
    spent = false;
  const active = () => open && !signal.aborted && parentActive();
  const binding = {
    kind,
    allows: (owner: Child) =>
      kind === 'root' &&
      active() &&
      (owner === 'customer-recon' ||
        owner === 'product-capabilities' ||
        ((owner === 'best-practices' || owner === 'solution-builder') && extensions.has(owner))),
    async claim(id: string) {
      if (id !== expected || spent || !active()) return false;
      spent = true;
      return (await perform()) && active();
    },
  };
  try {
    return await orders.run(binding, execute);
  } finally {
    open = false;
  }
}
export function withCoordinator<T>(
  session: string,
  signal: AbortSignal,
  perform: () => Promise<boolean>,
  execute: () => Promise<T>,
  staged: readonly Extension[] = [],
) {
  if (!validId(session) || orders.getStore()) throw Error('invalid coordinator');
  return bind('root', session, signal, perform, execute, staged);
}
export function withChild<T>(
  owner: Child,
  signal: AbortSignal,
  reserve: () => Promise<boolean>,
  execute: () => Promise<T>,
) {
  const parent = orders.getStore();
  if (!parent?.allows(owner)) throw Error('active parent required');
  return bind(owner, 'Inspect synthetic coverage.', signal, reserve, execute, [], () =>
    parent.allows(owner),
  );
}
export async function requestCoverage(session: string) {
  const binding = orders.getStore();
  return binding?.kind === 'root' && (await binding.claim(session)) ? 'verified' : 'blocked';
}
export async function childReply(owner: Child, text: string | null) {
  const binding = orders.getStore();
  return binding?.kind === owner && text && (await binding.claim(text)) ? 'fixture' : 'blocked';
}

export function hasCoordinator() {
  return orders.getStore()?.kind === 'root';
}
