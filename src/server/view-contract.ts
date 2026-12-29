import { type DeliveryFact, tabs, type ViewRequest } from '../view/contracts.ts';
import { instant, shape, validateEnvelope, validId } from './data-policy.ts';

// Parse decoded JSON before resolving any session or protected data.
export function parseRequest(raw: unknown): ViewRequest | null {
  if (!validateEnvelope(raw) || !raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (value.version !== 1) return null;
  const common = ['version', 'action'];
  switch (value.action) {
    case 'directory':
      if (!Object.hasOwn(value, 'cursor') && shape(value, common))
        return { version: 1, action: 'directory' };
      if (shape(value, [...common, 'cursor']) && validId(value.cursor))
        return { version: 1, action: 'directory', cursor: value.cursor };
      break;
    case 'profile': {
      if (
        !shape(value, [...common, 'selection', 'tab', 'period']) ||
        !validId(value.selection) ||
        !shape(value.period, ['from', 'to'])
      )
        return null;
      const tab = tabs.find((t) => t === value.tab);
      const { from, to } = value.period;
      if (tab && instant(from) && instant(to) && Date.parse(from) < Date.parse(to))
        return {
          version: 1,
          action: 'profile',
          selection: value.selection,
          tab,
          period: { from, to },
        };
      break;
    }
    case 'turn': {
      const keys = [...common, 'chat', 'turn', 'text'];
      const hinted = Object.hasOwn(value, 'hint');
      if (
        !shape(value, hinted ? [...keys, 'hint'] : keys) ||
        !validId(value.chat) ||
        !validId(value.turn) ||
        typeof value.text !== 'string'
      )
        return null;
      const text = value.text.trim();
      if (!text || Array.from(text).length > 2000) return null;
      const turn = {
        version: 1,
        action: 'turn',
        chat: value.chat,
        turn: value.turn,
        text,
      } as const;
      if (!hinted) return turn;
      if (validId(value.hint)) return { ...turn, hint: value.hint };
    }
  }
  return null;
}

/** Never silently strip a new or internal field from a delivery projection. */
export function parseDelivery(value: unknown): DeliveryFact[] | null {
  if (!Array.isArray(value) || !validateEnvelope(value)) return null;
  const facts: DeliveryFact[] = [];
  for (const item of value) {
    if (!shape(item, ['status', 'observedAt', 'proofNeeded'])) return null;
    const { status, proofNeeded } = item;
    // The PostgreSQL delivery projection serializes UTC timestamptz as +00:00.
    const observedAt =
      typeof item.observedAt === 'string' ? item.observedAt.replace(/\+00:00$/, 'Z') : null;
    if (
      (status !== 'recovery-open' && status !== 'recovery-closed') ||
      !instant(observedAt) ||
      typeof proofNeeded !== 'string' ||
      !proofNeeded.trim()
    )
      return null;
    facts.push({ status, observedAt, proofNeeded });
  }
  return facts;
}
