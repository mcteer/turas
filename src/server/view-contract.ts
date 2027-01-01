import {
  type DeliveryFact,
  type EngagementSummary,
  type EntryReview,
  tabs,
  type ViewRequest,
  type ViewResult,
} from '../view/contracts.ts';
import { instant, shape, validateEnvelope, validId } from './data-policy.ts';
import { fields, optional as nullable, one } from './data-records.ts';
import { calendarDay, entryCommand } from './delivery-command.ts';
import { reportCommand } from './delivery-review.ts';

// Parse decoded JSON before resolving any session or protected data.
export function parseRequest(raw: unknown): ViewRequest | null {
  if (!validateEnvelope(raw) || !raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (value.version !== 1) return null;
  const common = ['version', 'action'];
  switch (value.action) {
    case 'reviewTarget': {
      if (!shape(value, [...common, 'customer', 'title', 'due'])) return null;
      const { customer, title, due } = value;
      if (
        !text(customer) ||
        !customer.trim() ||
        customer.length > 180 ||
        !text(title) ||
        !title.trim() ||
        title.length > 180 ||
        !calendarDay(due)
      )
        return null;
      return {
        version: 1,
        action: 'reviewTarget',
        customer: customer.trim(),
        title: title.trim(),
        due,
      };
    }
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
    case 'transfer':
    case 'outcome':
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
      if (value.action === 'transfer') {
        const input = value.transfer;
        if (
          !review ||
          !shape(input, ['key', 'expected']) ||
          !validId(input.key) ||
          !validId(input.expected)
        )
          return null;
        return {
          version: 1,
          action: 'transfer',
          selection: value.selection,
          review,
          transfer: { key: input.key, expected: input.expected },
        };
      }
      if (value.action === 'outcome') {
        const input = value.outcome;
        if (!review || !shape(input, ['key', 'due', 'evidence', 'followUp'])) return null;
        const { key, due, evidence, followUp } = input;
        if (!validId(key) || !validId(evidence) || !calendarDay(due)) return null;
        let correction = null;
        if (followUp !== null) {
          if (
            !shape(followUp, ['day', 'action']) ||
            !calendarDay(followUp.day) ||
            !text(followUp.action) ||
            !followUp.action.trim() ||
            followUp.action.length > 750
          )
            return null;
          correction = { day: followUp.day, action: followUp.action.trim() };
        }
        return {
          version: 1,
          action: 'outcome',
          selection: value.selection,
          review,
          outcome: { key, due, evidence, followUp: correction },
        };
      }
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
      if (value.assessed === true) {
        if (!Object.hasOwn(value, 'cursor') && shape(value, [...common, 'assessed']))
          return { version: 1, action: 'directory', assessed: true };
        if (shape(value, [...common, 'assessed', 'cursor']) && validId(value.cursor))
          return { version: 1, action: 'directory', assessed: true, cursor: value.cursor };
      }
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

// Reject extra properties from PostgreSQL even if the browser would ignore them.
function arrayOf<T>(check: (v: unknown) => v is T) {
  return (v: unknown): v is T[] => Array.isArray(v) && v.every(check);
}
const text = (v: unknown): v is string =>
  typeof v === 'string' && v.isWellFormed() && !v.includes('\0');
const flag = (v: unknown): v is boolean => typeof v === 'boolean';
const count = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const percent = (v: unknown): v is number => typeof v === 'number' && v >= 0 && v <= 100;
const health = nullable(one('On Track', 'At Risk', 'Blocked'));
const day = calendarDay;
const id = validId;
const summary = {
  profile: id,
  selection: id,
  customer: text,
  title: text,
  team: one('FDE', 'Partner'),
  lead: text,
  health,
  percent: nullable(percent),
  day: nullable(day),
  summary: text,
  assigned: flag,
};
const reporting = fields({
  baseline: id,
  evidence: id,
  action: one('submit', 'review'),
  pending: nullable(
    fields({
      revision: id,
      day,
      summary: text,
      blocker: text,
      next: text,
      health: one('On Track', 'At Risk', 'Blocked', 'Unknown'),
      recovery: one('open', 'workaround', 'exception', 'verified'),
      complete: arrayOf(id),
    }),
  ),
});
const detail = fields({
  ...summary,
  head: id,
  start: day,
  target: nullable(day),
  today: day,
  goal: text,
  report: text,
  reportDay: nullable(day),
  history: arrayOf(fields({ revision: id, day, health, summary: text, current: flag })),
  context: nullable(
    fields({
      outcome: text,
      source: text,
      test: nullable(text),
      verified: flag,
      forecast: nullable(text),
    }),
  ),
  reviewedEffort: nullable(fields({ from: day, through: day, minutes: count })),
  minutes: nullable(count),
  commitment: nullable(count),
  blocker: nullable(text),
  recovery: nullable(text),
  objectives: nullable(arrayOf(fields({ id, title: text, owner: text, due: day, complete: flag }))),
  log: arrayOf(
    fields({
      id,
      day,
      author: text,
      minutes: count,
      work: text,
      diagnosis: text,
      solution: text,
      result: text,
    }),
  ),
  notes: nullable(arrayOf(fields({ id, day, author: text, text }))),
  canNote: flag,
  canLog: flag,
});
const coverage = fields({
  kind: one('TAM', 'account contact'),
  own: flag,
  commitments: arrayOf(fields({ day, action: text })),
});
const schedule = arrayOf(
  fields({
    days: (v: unknown): v is 30 | 90 => v === 30 || v === 90,
    due: day,
    state: one('scheduled', 'due', 'overdue', 'reviewed'),
    outcome: nullable(one('independent', 'corrective', 'unknown')),
  }),
);
function validSchedule(value: unknown) {
  return (
    schedule(value) &&
    value.length <= 100 &&
    new Set(value.map((r) => r.days + '-' + r.due)).size === value.length &&
    value.every((r) => (r.state === 'reviewed') === (r.outcome !== null))
  );
}
function profileList(value: unknown, selection: string) {
  const matches = (raw: unknown) =>
    list(raw) && raw.engagements.every((row) => row.profile === selection);
  if (!shape(value, ['status', 'engagements', 'followUps'])) return matches(value);
  const { followUps, ...active } = value;
  return (
    matches(active) &&
    Array.isArray(followUps) &&
    followUps.length > 0 &&
    followUps.length <= 100 &&
    followUps.every(
      (group) =>
        shape(group, ['profile', 'title', 'reviews']) &&
        group.profile === selection &&
        text(group.title) &&
        !!group.title.trim() &&
        group.title.length <= 180 &&
        Array.isArray(group.reviews) &&
        group.reviews.length > 0 &&
        validSchedule(group.reviews),
    ) &&
    new Set(followUps.map((group) => group.title.toLowerCase())).size === followUps.length
  );
}
function selected(raw: unknown, selection: string) {
  if (!raw || typeof raw !== 'object') return false;
  const { reporting: review, coverage: contact, reviews, ...rest } = raw as Record<string, unknown>;
  return (
    (review === undefined || reporting(review)) &&
    (reviews === undefined ||
      (reporting(review) && review.action === 'review' && validSchedule(reviews))) &&
    (contact === undefined ||
      (coverage(contact) &&
        contact.commitments.length >= 1 &&
        contact.commitments.length <= 20 &&
        contact.commitments.every(
          (task) => task.action.trim().length > 0 && task.action.length <= 750,
        ))) &&
    detail(rest) &&
    rest.selection === selection &&
    (rest.canNote || rest.notes === null)
  );
}
const status = one('complete');
const failed = fields({
  status: one('invalid', 'unavailable', 'needs_detail', 'blocked', 'conflict', 'pending'),
});
const identity = { selection: id, group: id, label: text, customer: text };
const tile = fields(identity);
const assessed = {
  ...identity,
  stage: nullable((v: unknown): v is number => count(v) && v >= 1 && v <= 7),
};
const assessedTile = fields(assessed);
const measuredTile = fields({ ...assessed, health: percent });
const directory = arrayOf(
  (value: unknown): value is import('../view/contracts.ts').Tile =>
    tile(value) || assessedTile(value) || measuredTile(value),
);
const listShape = fields({ status, engagements: arrayOf(fields(summary)) });
function list(value: unknown): value is { status: 'complete'; engagements: EngagementSummary[] } {
  return (
    listShape(value) &&
    new Set(value.engagements.map((row) => row.selection)).size === value.engagements.length
  );
}
const preview = fields({ status, preview: fields({ token: id, summary: text, expires: count }) });

// PostgreSQL emits UTC timestamps with up to six fractional digits.
function timestamp(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    instant(value.replace(/\+00:00$/, 'Z').replace(/(\.\d{3})\d{1,3}Z$/, '$1Z'))
  );
}
const productFields = {
  revision: id,
  name: text,
  kind: one('interest', 'proposal', 'entitlement', 'observed-use'),
  version: nullable(text),
  feature: nullable(text),
  vendor: nullable(text),
  environment: nullable(text),
  entitlement: nullable(text),
  from: timestamp,
  to: nullable(timestamp),
};
const product = fields(productFields);
const adopted = fields({ ...productFields, kind: one('observed-use'), adoption: percent });
const profileFields = {
  account: nullable(
    fields({
      lifecycle: one('active', 'inactive', 'prospect'),
      footprint: one('greenfield', 'web', 'agent-gateway', 'mixed'),
      entryMotion: one('agent-first', 'citizen-first', 'gateway-first', 'web-first', 'ADLC-first'),
      effectiveFrom: timestamp,
    }),
  ),
  label: text,
  track: one('business', 'engineering'),
  revision: id,
  decidedAt: timestamp,
  period: fields({ from: timestamp, to: timestamp }),
  stage: nullable(count),
  dimensions: arrayOf(fields({ key: text, score: nullable(count), basis: text })),
  milestones: arrayOf(
    fields({
      code: text,
      result: text,
      reason: nullable(text),
      next: nullable(text),
      proof: arrayOf(fields({ revision: id, locator: text, relation: text })),
    }),
  ),
  operators: arrayOf(text),
  measures: arrayOf(
    fields({
      definition: text,
      population: text,
      unit: text,
      baseline: text,
      observed: text,
      from: timestamp,
      to: timestamp,
      revision: id,
    }),
  ),
  handoffs: arrayOf(fields({ progress: text, test: text, accepted: timestamp, independent: flag })),
  timeline: arrayOf(
    fields({
      kind: text,
      date: timestamp,
      text,
      historicalRule: nullable(text),
      owner: nullable(text),
      status: nullable(text),
      due: nullable(timestamp),
    }),
  ),
  products: arrayOf((v: unknown): v is Record<string, unknown> => product(v) || adopted(v)),
};
const unmeasured = fields(profileFields);
const measured = fields({
  ...profileFields,
  healthHistory: arrayOf(fields({ date: timestamp, score: percent })),
});
function profileShape(
  value: unknown,
): value is Pick<import('../view/contracts.ts').Profile, 'period' | 'decidedAt'> {
  if (unmeasured(value)) return true;
  if (!measured(value) || !value.healthHistory.length) return false;
  const from = Date.parse(value.period.from),
    until = Math.min(Date.parse(value.period.to), Date.now());
  return value.healthHistory.every(({ date }, index, rows) => {
    const at = Date.parse(date);
    return at >= from && at < until && (!index || at > Date.parse(rows[index - 1].date));
  });
}

function posture(value: unknown) {
  if (shape(value, ['status', 'delivery']))
    return (
      (value.status === 'complete' || value.status === 'partial') && !!parseDelivery(value.delivery)
    );
  return (
    shape(value, ['status', 'profile']) &&
    ((value.status === 'partial' && value.profile === null) ||
      (value.status === 'complete' &&
        profileShape(value.profile) &&
        Date.parse(value.profile.decidedAt) <= Date.now() &&
        Date.parse(value.profile.period.from) < Date.parse(value.profile.period.to)))
  );
}

/** Validate the complete projection before inference and again on release.
 * An answer carrying an additional field may contain another audience's data. */
export function usablePosture(value: ViewResult | null): boolean {
  if (!value || !validateEnvelope(value) || value.status !== 'complete') return false;
  if ('brief' in value) {
    const { brief } = value;
    return (
      shape(value, ['status', 'brief']) &&
      shape(brief, ['revision', 'observed', 'answer']) &&
      validId(brief.revision) &&
      calendarDay(brief.observed) &&
      brief.observed <= new Date().toISOString().slice(0, 10) &&
      text(brief.answer) &&
      !!brief.answer.trim()
    );
  }
  return (
    posture(value) &&
    ('profile' in value ||
      ('delivery' in value &&
        value.delivery.length > 0 &&
        value.delivery.every((fact) => Date.parse(fact.observedAt) <= Date.now())))
  );
}

export function allowedViewResult(request: ViewRequest, result: unknown): boolean {
  if (failed(result)) return true;
  switch (request.action) {
    case 'reviewTarget':
      return (
        shape(result, ['status', 'reviewTarget']) &&
        status(result.status) &&
        id(result.reviewTarget)
      );
    case 'profile':
      if (request.tab === 'Engagements') return profileList(result, request.selection);
      return posture(result);
    case 'directory':
      return (
        (shape(result, ['status', 'items']) ||
          (shape(result, ['status', 'items', 'cursor']) && id(result.cursor))) &&
        result.status === 'complete' &&
        directory(result.items) &&
        new Set(result.items.map((item) => item.selection)).size === result.items.length
      );
    case 'turn':
      return (
        posture(result) ||
        (shape(result, ['status', 'general']) && status(result.status) && text(result.general))
      );
    case 'rememberList':
    case 'engagements': {
      if (!shape(result, ['status', 'engagements', 'position']))
        return request.action === 'engagements' && list(result);
      const { position, ...rest } = result;
      if (!shape(position, ['search', 'tab', 'team', 'key', 'direction', 'scroll', 'selection']))
        return false;
      const { selection, ...state } = position;
      if (
        !parseRequest({ version: 1, action: 'rememberList', selection, state }) ||
        !list(rest) ||
        !rest.engagements.some((row) => row.selection === selection)
      )
        return false;
      // Restoring a prior position and acknowledging this save are different
      // operations. Only the exact submitted position can confirm a save.
      return (
        request.action === 'engagements' ||
        (selection === request.selection &&
          Object.entries(request.state).every(([key, value]) => state[key] === value))
      );
    }
    case 'engagement':
      return (
        shape(result, ['status', 'engagement']) &&
        status(result.status) &&
        selected(result.engagement, request.selection)
      );
    case 'saveEntry':
    case 'transfer':
    case 'outcome':
    case 'coverage':
    case 'report':
      if (request.review?.action === 'prepare') return preview(result);
      if (request.action === 'saveEntry' && request.review?.action !== 'cancel')
        return (
          shape(result, ['status', 'engagement', 'receipt']) &&
          status(result.status) &&
          result.receipt === request.entry.key &&
          selected(result.engagement, request.selection)
        );
      if (!shape(result, ['status', 'general']) || !status(result.status)) return false;
      if (request.review?.action === 'cancel') return result.general === 'Change cancelled.';
      if (request.action === 'transfer') return result.general === 'Transfer recorded.';
      if (request.action === 'outcome')
        return (
          result.general ===
          (request.outcome.followUp
            ? 'Corrective action recorded.'
            : 'Independent operation recorded.')
        );
      if (request.action === 'coverage') return result.general === 'Coverage updated.';
      return (
        request.action === 'report' &&
        result.general ===
          (request.report.action === 'submit'
            ? 'Report submitted for review.'
            : request.report.decision === 'return'
              ? 'Report returned for correction.'
              : 'Report approved.')
      );
    default:
      return false;
  }
}
