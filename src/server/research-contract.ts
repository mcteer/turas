import { instant, shape, validateEnvelope, validId } from './data-policy.ts';

const kinds = ['adoption', 'capability', 'practice', 'risk'] as const;
export type ResearchIntent = Readonly<
  {
    version: 2;
    investigation: string;
    kind: (typeof kinds)[number];
    claim: string;
    facts: readonly string[];
    start: string;
    end: string;
  } & (
    | { action: 'discovery'; group: 'organization' | 'workload' | 'teams' | 'contrary' | 'general' }
    | {
        action: 'evidence_gap';
        receipt: string;
        missing: string;
        impact: 'stage' | 'risk' | 'date';
      }
    | {
        action: 'read';
        receipt: string;
        missing: string;
        source: string;
        proof: 'original' | 'recording';
      }
  )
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
  const keys = ['investigation', 'version', 'kind', 'action', 'claim', 'facts', 'start', 'end'];
  const action = 'action' in value ? value.action : null;
  if (action === 'discovery') keys.push('group');
  else if (action === 'evidence_gap') keys.push('receipt', 'missing', 'impact');
  else if (action === 'read') keys.push('receipt', 'missing', 'source', 'proof');
  else return null;
  if (
    !shape(value, keys) ||
    value.version !== 2 ||
    !handle(value.investigation) ||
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
    (value.action === 'discovery'
      ? !['organization', 'workload', 'teams', 'contrary', 'general'].some((g) => g === value.group)
      : !handle(value.receipt) ||
        !handle(value.missing) ||
        (value.action === 'read'
          ? !handle(value.source) || (value.proof !== 'original' && value.proof !== 'recording')
          : !['stage', 'risk', 'date'].some((i) => i === value.impact)))
  )
    return null;
  return Object.freeze({ ...value, facts: Object.freeze([...value.facts]) }) as ResearchIntent;
}
