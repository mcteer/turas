import { type DeliveryFact, type EntryReview, tabs, type ViewRequest } from '../view/contracts.ts';
import { instant, shape, validateEnvelope, validId } from './data-policy.ts';
import { calendarDay, entryCommand } from './delivery-command.ts';
import { reportCommand } from './delivery-review.ts';

// Parse decoded JSON before resolving any session or protected data.
export function parseRequest(raw: unknown): ViewRequest | null {
  if (!validateEnvelope(raw) || !raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (value.version !== 1) return null;
  const common = ['version', 'action'];
  switch (value.action) {
    case 'engagements':
      if (shape(value, common)) return { version: 1, action: 'engagements' };
      break;
    case 'rememberList': {
      if (
        !shape(value, [...common, 'selection', 'state']) ||
        !validId(value.selection) ||
        !shape(value.state, ['search', 'tab', 'team', 'key', 'direction', 'scroll'])
      )
        return null;
      const { search, team, tab, key, direction, scroll } = value.state;
      const status = (['All', 'On Track', 'At Risk', 'Blocked', 'My Engagements'] as const).find(
        (v) => v === tab,
      );
      if (
        !status ||
        (team !== 'All' && team !== 'Partner' && team !== 'FDE') ||
        typeof search !== 'string' ||
        search.length > 180 ||
        !search.isWellFormed() ||
        search.includes('\0') ||
        typeof key !== 'number' ||
        !Number.isInteger(key) ||
        key < 0 ||
        key > 3 ||
        (direction !== 1 && direction !== -1) ||
        typeof scroll !== 'number' ||
        !Number.isInteger(scroll) ||
        scroll < 0 ||
        scroll > 1000000
      )
        return null;
      return {
        version: 1,
        action: 'rememberList',
        selection: value.selection,
        state: { search, team, tab: status, key, direction, scroll },
      };
    }
    case 'engagement':
      if (shape(value, [...common, 'selection']) && validId(value.selection))
        return { version: 1, action: 'engagement', selection: value.selection };
      break;
    case 'coverage':
    case 'report':
    case 'saveEntry': {
      const fields = [
        ...common,
        'selection',
        value.action === 'saveEntry' ? 'entry' : value.action,
      ];
      if (!validId(value.selection)) return null;
      let review: EntryReview | undefined;
      if (shape(value, [...fields, 'review'])) {
        const r = value.review;
        if (shape(r, ['action', 'chat']) && r.action === 'prepare' && validId(r.chat))
          review = { action: r.action, chat: r.chat };
        else if (
          shape(r, ['action', 'chat', 'token']) &&
          (r.action === 'confirm' || r.action === 'cancel') &&
          validId(r.chat) &&
          validId(r.token)
        )
          review = { action: r.action, chat: r.chat, token: r.token };
        else return null;
      } else if (!shape(value, fields)) return null;
      if (value.action === 'coverage') {
        const input = value.coverage;
        if (!review || !shape(input, ['key', 'expected', 'contact', 'day', 'commitment']))
          return null;
        const { key, expected, contact, day, commitment } = input;
        if (
          !validId(key) ||
          !validId(expected) ||
          !calendarDay(day) ||
          typeof contact !== 'string' ||
          !contact.trim() ||
          contact.length > 120 ||
          typeof commitment !== 'string' ||
          !commitment.trim() ||
          commitment.length > 750 ||
          [contact, commitment].some((v) => !v.isWellFormed() || /[\p{Cc}|]/u.test(v))
        )
          return null;
        return {
          version: 1,
          action: 'coverage',
          selection: value.selection,
          review,
          coverage: { key, expected, contact: contact.trim(), day, commitment: commitment.trim() },
        };
      }
      if (value.action === 'report') {
        const report = reportCommand(value.report);
        return report && review
          ? { version: 1, action: 'report', selection: value.selection, report, review }
          : null;
      }
      // Wire validation only. The locked writer applies the current engagement calendar.
      const entry = entryCommand(value.entry, '0001-01-01', '9999-12-31');
      if (!entry) return null;
      const base = {
        version: 1,
        action: 'saveEntry',
        selection: value.selection,
        ...(review ? { review } : {}),
      } as const;
      if (entry.action === 'note') return { ...base, entry };
      const { duration, ...rest } = entry;
      return {
        ...base,
        entry: { ...rest, hours: Math.floor(duration / 60), minutes: duration % 60 },
      };
    }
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
