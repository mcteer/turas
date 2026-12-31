import { instant, shape, validateEnvelope, validId } from './data-policy.ts';

const kinds = ['adoption', 'capability', 'practice', 'risk'] as const;
export type ResearchIntent = Readonly<
  {
    version: 1;
    kind: (typeof kinds)[number];
    claim: string;
    facts: readonly string[];
    start: string;
    end: string;
  } & ({ action: 'initial' } | { action: 'gap'; receipt: string; missing: string })
>;

export function handle(value: unknown): value is string {
  return validId(value) && value === value.toLowerCase();
}

/** Parse untrusted tool data. Handles are references, never capabilities. */
export function researchIntent(value: unknown): ResearchIntent | null {
  if (
    !validateEnvelope(value) ||
    !value ||
    typeof value !== 'object' ||
    !Object.hasOwn(value, 'action')
  )
    return null;
  const keys = ['version', 'kind', 'action', 'claim', 'facts', 'start', 'end'];
  if ('action' in value && value.action === 'gap') keys.push('receipt', 'missing');
  if (
    !shape(value, keys) ||
    value.version !== 1 ||
    !kinds.some((k) => k === value.kind) ||
    !handle(value.claim) ||
    !Array.isArray(value.facts) ||
    Object.getPrototypeOf(value.facts) !== Array.prototype ||
    value.facts.length < 1 ||
    value.facts.length > 10 ||
    !value.facts.every(handle) ||
    new Set(value.facts).size !== value.facts.length ||
    !instant(value.start) ||
    !instant(value.end) ||
    Date.parse(value.start) >= Date.parse(value.end) ||
    (value.action !== 'initial' &&
      (value.action !== 'gap' || !handle(value.receipt) || !handle(value.missing)))
  )
    return null;
  return Object.freeze({ ...value, facts: Object.freeze([...value.facts]) }) as ResearchIntent;
}
