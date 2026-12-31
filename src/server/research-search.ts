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
  const suffix =
    request.action === 'discovery'
      ? {
          organization: 'Vercel',
          workload: '',
          teams: 'other teams',
          contrary: 'Vercel limitations',
          general: [
            operators[request.kind],
            request.start.slice(0, 10),
            request.end.slice(0, 10),
          ].join(' '),
        }[request.group]
      : request.action === 'read'
        ? ''
        : { stage: 'deployment', risk: 'advisory', date: 'announcement' }[request.impact];
  const query = [...terms, suffix].filter(Boolean).join(' ');

  return Array.from(query).length <= 500 ? query : null;
}

export type ResearchAttempt = Readonly<{
  provider: 'exa' | 'context';
  status: 'sufficient' | 'gap' | 'transient' | 'denied' | 'uncertain';
}>;

/** Only settled transients earn one retry. A gap requires its own approval. */
export function researchRoute(history: readonly ResearchAttempt[]) {
  if (!history.length) return 'context';
  if (history.some((a) => a.provider !== 'context') || history.length > 2) return 'stop';
  if (history.length === 2 && history[0].status !== 'transient') return 'stop';
  const last = history.at(-1)?.status;
  return last === 'gap' || (history.length === 1 && last === 'transient') ? 'context' : 'stop';
}

/** The replay boundary accepts a directory record resolved under the same lock.
 * Live reads remain disabled until address and redirect enforcement is available. */
export function contextRequest(
  order: SearchApproval,
  current: unknown,
  now: number,
  rows: readonly unknown[],
  record?: unknown,
) {
  const intent = admitSearch(order.intent, order, current, now);
  const query = publicQuestion(order.intent, order, current, now, rows);
  if (!intent || !query) return null;
  if (intent.action !== 'read')
    return record === undefined
      ? Object.freeze({
          endpoint: 'https://api.context.dev/v1/search',
          body: JSON.stringify({
            query,
            index: { id: 'web', highlights: { maxCharacters: 400 } },
            limit: 5,
            zdr: 'enabled',
          }),
        })
      : null;
  if (
    !validateEnvelope(record) ||
    !shape(record, [
      'scope',
      'receipt',
      'source',
      'proof',
      'url',
      'expires',
      'verified',
      'redirect',
    ]) ||
    !isDeepStrictEqual(record.scope, current) ||
    record.receipt !== intent.receipt ||
    record.source !== intent.source ||
    record.proof !== intent.proof ||
    record.verified !== true ||
    record.redirect !== false ||
    typeof record.expires !== 'number' ||
    !Number.isSafeInteger(record.expires) ||
    record.expires <= now ||
    typeof record.url !== 'string' ||
    record.url.length > 2048
  )
    return null;
  if (!replayLocator(record.url)) return null;
  return Object.freeze({
    endpoint: 'https://api.context.dev/v1/web/scrape',
    body: JSON.stringify({
      url: record.url,
      formats: { highlights: true },
      highlightsParams: { query, maxCharacters: 1800 },
      zdr: 'enabled',
    }),
  });
}

export function replayLocator(url: string) {
  return (
    url.length <= 2048 &&
    (/^https:\/\/[a-z0-9][a-z0-9-]{0,62}\.(?:example|invalid)\/[a-zA-Z0-9_/-]+$/.test(url) ||
      /^https:\/\/www\.youtube\.com\/watch\?v=[a-zA-Z0-9_-]{11}$/.test(url))
  );
}
