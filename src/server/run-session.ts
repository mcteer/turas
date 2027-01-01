import { shape, validateEnvelope, validId } from './data-policy.ts';
import type { Access, directory } from './view-directory.ts';

type Base = { version: 2; chat: string };
export type RunMessage = Base &
  (
    | { action: 'start'; turn: string; text: string; hint?: string; attachments?: string[] }
    | { action: 'status'; turn: string }
    | { action: 'cancel' | 'resume'; turn: string; expected: number }
    | { action: 'history'; cursor?: string }
  );

/** Only the isolated adapter accepts v2. Never coerce v1 or derive identity from messages. */
export function parseRun(raw: unknown): RunMessage | null {
  if (!validateEnvelope(raw) || !raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (value.version !== 2 || !validId(value.chat)) return null;
  const common = ['version', 'chat', 'action'];
  const chat = value.chat.toLowerCase();
  const { action } = value;
  if (action === 'history') {
    if (!Object.hasOwn(value, 'cursor') && shape(value, common))
      return { version: 2, chat, action };
    if (shape(value, [...common, 'cursor']) && validId(value.cursor))
      return { version: 2, chat, action, cursor: value.cursor.toLowerCase() };
    return null;
  }
  if (!validId(value.turn)) return null;
  const turn = value.turn.toLowerCase();
  const keys = [...common, 'turn'];
  const base = { version: 2, chat, turn } as const;
  if (action === 'status' && shape(value, keys)) return { ...base, action };
  if (action === 'resume' || action === 'cancel') {
    const n = value.expected;
    return shape(value, [...keys, 'expected']) &&
      typeof n === 'number' &&
      Number.isSafeInteger(n) &&
      n > 0 &&
      n <= 2147483647
      ? { ...base, action, expected: n }
      : null;
  }
  if (action !== 'start' || typeof value.text !== 'string') return null;
  const text = value.text.trim();
  if (text.length === 0 || !text.isWellFormed() || Array.from(text).length > 2000) return null;
  const message: RunMessage = { ...base, action, text };
  if (Object.hasOwn(value, 'hint')) {
    if (!validId(value.hint)) return null;
    message.hint = value.hint.toLowerCase();
    keys.push('hint');
  }
  if (Object.hasOwn(value, 'attachments')) {
    const refs = value.attachments;
    if (!Array.isArray(refs) || !refs.every(validId)) return null;
    message.attachments = refs.map((id) => id.toLowerCase());
    if (new Set(message.attachments).size !== refs.length) return null;
    keys.push('attachments');
  }
  return shape(value, [...keys, 'text']) ? message : null;
}

export type Binding = {
  workspace: string;
  principal: string;
  purpose: string;
  audience: string;
  epoch: number;
  policy: string;
};
/** Both arguments must come from the server. An equal snapshot still requires a current grant. */
export function sameBinding(saved: Binding, current: Binding) {
  return (
    [saved.workspace, current.workspace, saved.principal, current.principal].every(validId) &&
    saved.workspace.toLowerCase() === current.workspace.toLowerCase() &&
    saved.principal.toLowerCase() === current.principal.toLowerCase() &&
    saved.purpose === current.purpose &&
    saved.audience === current.audience &&
    saved.epoch === current.epoch &&
    saved.policy === current.policy
  );
}

type Reference = {
  id: string;
  revision: string;
  scan: string;
  approved: boolean;
  provenance: string;
  expires: number;
};
/** Resolve through a fresh authorized reader. Only revalidated revision handles survive. */
export function approvedReferences(
  ids: readonly string[],
  read: (id: string) => Reference | null,
  now: number,
) {
  const result: { id: string; revision: string }[] = [];
  if (!Number.isSafeInteger(now) || new Set(ids).size !== ids.length) return null;
  for (const id of ids) {
    const ref = read(id);
    if (
      !validId(id) ||
      ref?.id !== id ||
      !validId(ref.revision) ||
      ref.scan !== 'safe' ||
      ref.approved !== true ||
      ref.provenance !== 'synthetic' ||
      !Number.isSafeInteger(ref.expires) ||
      ref.expires <= now
    )
      return null;
    result.push({ id, revision: ref.revision });
  }
  return result;
}

/** Never silently replace a denied selection with a more permissive page hint. */
export function resolveSubject(
  intent: 'general' | 'customer',
  explicit: readonly string[],
  previous: string | null,
  hint: string | null,
  allowed: (id: string) => boolean,
) {
  if (intent === 'general') return null;
  if (explicit.length > 1) return 'needs_input';
  const id = explicit[0] ?? previous ?? hint;
  if (!id) return 'needs_input';
  return validId(id) && allowed(id.toLowerCase()) ? id.toLowerCase() : 'unavailable';
}

type PriorTurn = { state: string; subject: { id: string; revision: string } | null };

/** Reissue only a session-local selection. A cleared or unsuccessful turn
 * breaks continuity, even if a customer page is still open. */
export function currentSubject(
  list: ReturnType<typeof directory>,
  access: Access,
  label: string | undefined,
  prior: PriorTurn | undefined,
  hint?: string,
) {
  if (label === undefined && !prior) {
    if (!hint) return 'needs_input';
    return list.resolve(access, hint) ? hint : 'unavailable';
  }
  const saved = prior?.state === 'finished' ? prior.subject : null;
  if (label === undefined && !saved) return 'needs_input';
  const matches: string[] = [];
  let cursor: string | undefined;
  do {
    const page = list.page(access, cursor);
    if (!page) return 'unavailable';
    for (const { selection } of page.items) {
      const subject = list.resolve(access, selection);
      if (!subject) return 'unavailable';
      if (
        label !== undefined
          ? subject.label === label
          : subject.scope.id.toLowerCase() === saved?.id.toLowerCase() &&
            subject.scope.revisionId.toLowerCase() === saved.revision.toLowerCase()
      )
        matches.push(selection);
    }
    cursor = page.cursor;
  } while (cursor);
  return matches.length > 1 ? 'needs_input' : (matches[0] ?? 'unavailable');
}

// In the isolated exercise send only a fixed synthetic phrase to the model.
// No page label, attachment, retrieved text or free-form suffix enters it.
export const questions = [
  ['What is a rollback?', 'general'],
  ['Explain HTTP caching.', 'general'],
  ['What about Alder?', 'ambiguous'],
  ['What proof is still missing?', 'customer'],
  ['What about Alder Engineering?', 'customer', 'Alder Engineering'],
  ['What about Alder Procurement?', 'customer', 'Alder Procurement'],
  ['What changed for Alder Procurement?', 'customer', 'Alder Procurement'],
  ['Brief me on Alder Procurement and its owner.', 'customer', 'Alder Procurement'],
  ['Assess the maturity of Alder Procurement.', 'customer', 'Alder Procurement'],
  [
    'What changed for Alder Procurement and what maturity proof is missing?',
    'customer',
    'Alder Procurement',
  ],
  [
    'What changed for Alder Procurement, who runs it and what proof is missing?',
    'customer',
    'Alder Procurement',
  ],
  ['What changed for Alder Release readiness?', 'customer', 'Alder Procurement'],
  ['Who owns recovery for Alder Release readiness?', 'customer', 'Alder Procurement'],
  ['What are the incident roles for Alder Release readiness?', 'customer', 'Alder Procurement'],
] as const;

export const deliverySkills = [
  'execution-explanation',
  'engagement-health-and-risk',
  'tam-support-guidance',
] as const;
/** Only the isolated, explicitly approved synthetic questions can select a delivery skill. */
export function deliverySkill(text: string) {
  switch (question(text)?.phrase) {
    case 'What changed for Alder Release readiness?':
      return deliverySkills[0];
    case 'Who owns recovery for Alder Release readiness?':
      return deliverySkills[1];
    case 'What are the incident roles for Alder Release readiness?':
      return deliverySkills[2];
    default:
      return null;
  }
}
export function question(text: string) {
  const key = text.toLowerCase().replace(/[?.]$/, '');
  const entry = questions.find(([phrase]) => phrase.slice(0, -1).toLowerCase() === key);
  if (!entry) return null;
  const [phrase, kind, label] = entry;
  return { phrase, kind, label };
}

export function generalAnswer(phrase: string) {
  switch (phrase) {
    case 'What is a rollback?':
      return 'A rollback restores a previous working version after a change causes a problem.';
    case 'Explain HTTP caching.':
      return 'HTTP caching lets a browser or proxy reuse a stored response while it is fresh, or check with the server before reusing it.';
    default:
      return null;
  }
}

/** Only the trusted intent classifier selects the work. Neither a page hint
 * nor the result of earlier retrieval can remove a fresh solution check. */
export function researchOwners(kind: string) {
  switch (kind) {
    case 'status':
      return { fresh: false, waves: [] };
    case 'adoption':
      return { fresh: false, waves: [['customer-recon']] };
    case 'capability':
      return { fresh: false, waves: [['product-capabilities']] };
    case 'practice':
      return { fresh: false, waves: [['best-practices']] };
    case 'general-solution':
      return {
        fresh: true,
        waves: [['product-capabilities', 'best-practices'], ['solution-builder']],
      };
    case 'solution':
    case 'comparison':
    case 'troubleshooting':
    case 'follow-up':
    case 'expansion':
      return {
        fresh: true,
        waves: [
          ['customer-recon', 'product-capabilities'],
          ['best-practices'],
          ['solution-builder'],
        ],
      };
    default:
      return null;
  }
}
