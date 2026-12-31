import { isDeepStrictEqual } from 'node:util';
import { shape, validateEnvelope } from './data-policy.ts';
import { admitSearch, type SearchApproval } from './research-policy.ts';

const operators = {
  adoption: 'deployment',
  risk: 'advisory',
  practice: 'guidance',
  capability: 'availability',
};

/** Terms come only from the locked public directory, never from free text.
 * The directory must independently verify names for the current purpose. */
export function publicQuestion(
  value: unknown,
  approval: SearchApproval,
  current: unknown,
  now: number,
  rows: readonly unknown[],
) {
  const request = admitSearch(value, approval, current, now);
  if (!request || rows.length !== request.facts.length) return null;
  const terms: string[] = [];
  for (const [i, row] of rows.entries()) {
    if (
      !validateEnvelope(row) ||
      !shape(row, ['handle', 'verified', 'classification', 'term', 'scope', 'expires']) ||
      row.handle !== request.facts[i] ||
      row.verified !== true ||
      !isDeepStrictEqual(row.scope, current) ||
      typeof row.expires !== 'number' ||
      !Number.isSafeInteger(row.expires) ||
      row.expires <= now ||
      !(
        row.classification === 'public-product' ||
        (row.classification === 'public-name' && approval.scope.named)
      ) ||
      typeof row.term !== 'string' ||
      !/^([\p{L}\p{N}]+[ -])*[\p{L}\p{N}]+$/u.test(row.term) ||
      row.term.length > 500
    )
      return null;
    terms.push(row.term);
  }
  const query = [
    ...terms,
    operators[request.kind],
    request.start.slice(0, 10),
    request.end.slice(0, 10),
  ].join(' ');
  return Array.from(query).length <= 500 ? query : null;
}

export type ResearchAttempt = Readonly<{
  provider: 'exa' | 'context';
  status: 'sufficient' | 'gap' | 'transient' | 'denied' | 'uncertain';
}>;

/** Input is the ordered service ledger for one approved fact. Only a
 * verified material gap earns gap status. A secondary always terminates. */
export function researchRoute(history: readonly ResearchAttempt[]) {
  if (!history.length) return 'exa';
  if (history.length > 2 || history.some((a) => a.provider !== 'exa')) return 'stop';
  if (history.length === 2 && history[0].status !== 'transient') return 'stop';
  const last = history.at(-1);
  if (last?.status === 'transient') return history.length === 1 ? 'exa' : 'context';
  return last?.status === 'gap' ? 'context' : 'stop';
}
