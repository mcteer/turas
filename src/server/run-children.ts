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
type Child = 'customer-recon' | 'product-capabilities';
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
) {
  const root = structuredClone(grant);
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
      (owner !== 'customer-recon' && owner !== 'product-capabilities') ||
      (intent !== 'inspect' && intent !== 'verify') ||
      ancestors.includes(owner) ||
      ancestors.length >= 2 ||
      !Array.isArray(tools) ||
      tools.length !== 1 ||
      tools[0] !== 'read' ||
      raw.output !== 'coverage' ||
      raw.attempts !== 1 ||
      typeof expires !== 'number' ||
      !valid() ||
      ![root.actor, root.root, root.workspace, root.subject, root.revision].every(validId) ||
      !Number.isSafeInteger(root.generation) ||
      root.generation < 1 ||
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
        const answer = await execute({ owner, intent, revision }, signal);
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
        return Object.freeze({ owner, revision, coverage: 'fixture', outcome: 'complete' });
      } catch {
        return null;
      } finally {
        active--;
      }
    };
    const task = work();
    tasks.set(key, { expires, task });
    return task;
  };
}
