import { isDeepStrictEqual } from 'node:util';
import { shape, validateEnvelope, validId } from './data-policy.ts';

type Evidence = { id: string; revision: string; observed: string; checked: string };
type Basis = { sources: Evidence[]; receipts: string[]; required: string[]; today: string };
const outcomes = ['complete', 'partial', 'blocked', 'needs_input'] as const;
type Outcome = (typeof outcomes)[number];
const day = (value: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString().slice(0, 10) === value;
function codes(value: unknown, allowed: readonly string[]): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= allowed.length &&
    new Set(value).size === value.length &&
    value.every((v) => allowed.includes(v))
  );
}

// Accept references only. The renderer must read the actual facts under the
// service lock. No generated sentence can become a verified customer fact.
export function checkedResult(raw: unknown, basis: Basis, current: () => boolean) {
  if (
    !validateEnvelope(raw) ||
    !shape(raw, [
      'version',
      'owner',
      'outcome',
      'evidence',
      'receipts',
      'coverage',
      'uncertainty',
      'gaps',
      'actions',
      'reasons',
    ])
  )
    return null;
  const { outcome, evidence, receipts, gaps, actions, reasons } = raw;
  if (
    raw.version !== 1 ||
    raw.owner !== 'Turi' ||
    !outcomes.some((item) => item === outcome) ||
    !day(basis.today) ||
    !Array.isArray(evidence) ||
    evidence.length > 20 ||
    !codes(receipts, basis.receipts) ||
    !receipts.every(validId) ||
    !codes(gaps, ['source', 'access', 'receipt', 'scope']) ||
    !codes(actions, ['review', 'clarify', 'retry']) ||
    !codes(reasons, ['missing', 'withdrawn', 'pending', 'ambiguous', 'unavailable'])
  )
    return null;
  const seen = new Set<string>();
  const refs: Evidence[] = [];
  for (const item of evidence) {
    const trusted = basis.sources.find((ref) => isDeepStrictEqual(item, ref));
    if (
      !trusted ||
      !shape(item, ['id', 'revision', 'observed', 'checked']) ||
      !validId(trusted.id) ||
      !validId(trusted.revision) ||
      seen.has(trusted.id) ||
      !day(trusted.observed) ||
      !day(trusted.checked) ||
      trusted.checked !== basis.today ||
      trusted.observed > trusted.checked
    )
      return null;
    seen.add(trusted.id);
    refs.push({ ...trusted });
  }
  if (outcome === 'complete') {
    if (
      !refs.length ||
      !basis.required.every((id) => seen.has(id)) ||
      receipts.length !== basis.receipts.length ||
      gaps.length ||
      actions.length ||
      reasons.length ||
      raw.coverage !== 'full' ||
      raw.uncertainty !== 'none'
    )
      return null;
  } else {
    if (!gaps.length || !reasons.length || raw.uncertainty !== 'incomplete') return null;
    if (outcome === 'partial') {
      if (!refs.length || raw.coverage !== 'partial') return null;
    } else if (
      refs.length ||
      receipts.length ||
      raw.coverage !== 'none' ||
      (outcome === 'needs_input' && !actions.includes('clarify'))
    )
      return null;
  }
  const safe = {
    version: 1,
    owner: 'Turi',
    outcome: outcome as Outcome,
    evidence: refs,
    receipts: [...receipts],
    coverage: raw.coverage,
    uncertainty: raw.uncertainty,
    gaps: [...gaps],
    actions: [...actions],
    reasons: [...reasons],
  };
  return current() === true ? safe : null;
}
export function interruption(publicFragment: boolean) {
  return { status: publicFragment ? 'interrupted' : 'unavailable' } as const;
}
export function traceSummary(result: unknown) {
  const status =
    validateEnvelope(result) && shape(result, ['status'])
      ? outcomes.find((value) => value === result.status)
      : undefined;
  return { version: 1, status: status ?? 'blocked' } as const;
}
