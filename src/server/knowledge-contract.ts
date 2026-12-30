import { instant, shape, validateEnvelope, validId } from './data-policy.ts';

export type Audience = 'delivery' | 'internal' | 'shared';
type Request = { version: 1; subject: string };
type Mutation = { key: string; audience: Audience };
export type Contribution = Request &
  Mutation & {
    action: 'contribute';
    category: string;
    text: string;
    observed: string;
    expected?: string;
    support?: string;
  };
export type Decision = Request &
  Mutation & {
    action: 'decide';
    revision: string;
    digest: string;
    expected: string | null;
    decision: 'approve' | 'return' | 'remove';
    note: string;
  };
export type Search = Request & { action: 'search'; query: string; keys: string[] };
export type Knowledge =
  | Contribution
  | Decision
  | Search
  | (Request & { action: 'inspect'; revision: string })
  | (Request & { action: 'receipt'; key: string })
  | (Request & {
      action: 'list';
      tab: 'pending' | 'reviewed';
      page: number;
      filters: Record<string, string>;
    });

function text(value: unknown, limit: number): value is string {
  return (
    typeof value === 'string' &&
    value.isWellFormed() &&
    !!value.trim() &&
    !value.includes('\0') &&
    Array.from(value).length <= limit
  );
}
const filters = new Set([
  'scope',
  'category',
  'product',
  'tech',
  'author',
  'status',
  'from',
  'to',
  'query',
]);

/** Wire requests can narrow a session but cannot provide its roles or source grants. */
export function parseKnowledge(input: unknown): Knowledge | null {
  if (!validateEnvelope(input) || !input || typeof input !== 'object') return null;
  const v = structuredClone(input) as Knowledge;
  const exact = (...fields: string[]) => shape(v, ['version', 'subject', 'action', ...fields]);
  if (v.version !== 1 || !validId(v.subject)) return null;
  switch (v.action) {
    case 'search':
      return exact('query', 'keys') &&
        typeof v.query === 'string' &&
        (v.query === '' || text(v.query.normalize('NFC'), 500)) &&
        Array.isArray(v.keys) &&
        v.keys.length <= 30 &&
        v.keys.every((k) => text(k, 256)) &&
        (v.query !== '' || v.keys.length > 0)
        ? v
        : null;
    case 'receipt':
      return exact('key') && validId(v.key) ? v : null;
    case 'inspect':
      return exact('revision') && validId(v.revision) ? v : null;
    case 'list':
      return exact('tab', 'page', 'filters') &&
        (v.tab === 'pending' || v.tab === 'reviewed') &&
        Number.isSafeInteger(v.page) &&
        v.page >= 0 &&
        v.page <= 10000 &&
        v.filters &&
        typeof v.filters === 'object' &&
        !Array.isArray(v.filters) &&
        Object.entries(v.filters).every(([k, s]) => filters.has(k) && text(s, 500))
        ? v
        : null;
    case 'contribute':
    case 'decide':
      if (!validId(v.key) || !['delivery', 'internal', 'shared'].includes(v.audience)) return null;
      if (v.action === 'contribute') {
        const edit = Object.hasOwn(v, 'expected');
        const shared = v.audience === 'shared';
        return exact(
          'key',
          'audience',
          'category',
          'text',
          'observed',
          ...(edit ? ['expected'] : []),
          ...(shared ? ['support'] : []),
        ) &&
          (!shared || validId(v.support)) &&
          (!edit || validId(v.expected)) &&
          text(v.category, 80) &&
          text(v.text, 16000) &&
          instant(v.observed)
          ? v
          : null;
      }
      return exact('key', 'audience', 'revision', 'digest', 'expected', 'decision', 'note') &&
        validId(v.revision) &&
        typeof v.digest === 'string' &&
        /^[a-f0-9]{64}$/.test(v.digest) &&
        (v.expected === null || validId(v.expected)) &&
        ['approve', 'return', 'remove'].includes(v.decision) &&
        (text(v.note, 800) || (v.decision === 'approve' && v.note === ''))
        ? v
        : null;
    default:
      return null;
  }
}

export type ReceiptReply =
  | { status: 'blocked' }
  | { status: 'partial'; coverage: 'pending'; receipt: string }
  | { status: 'complete'; coverage: 'committed'; receipt: string };
/** A narrow contribution acknowledgement never carries administrative details. */
export function validKnowledgeReply(raw: unknown): raw is ReceiptReply {
  if (!validateEnvelope(raw)) return false;
  if (shape(raw, ['status'])) return raw.status === 'blocked';
  return (
    shape(raw, ['status', 'coverage', 'receipt']) &&
    validId(raw.receipt) &&
    ((raw.status === 'partial' && raw.coverage === 'pending') ||
      (raw.status === 'complete' && raw.coverage === 'committed'))
  );
}
