import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';

export type ReviewScope = { owner: string; revision: string; now: number };
type Content = {
  instruction: string;
  owner: string;
  revision: string;
  expectation: string;
  cause: string;
  impact: string;
  behavior: string;
  improvement: string;
  check: string;
};
export type Finding = Content & {
  ref: string;
  occurrence: string;
  source: string;
  confirmed: boolean;
  verified: number;
  sanitized: boolean;
  attribution: string;
  critical: boolean;
  sensitive: boolean;
};
type Outcome = {
  id: string;
  revision: string;
  pr: number;
  candidate: string;
  decision: string;
  measurement: string;
  result: string;
};
type Disposition = 'accepted' | 'dismissed' | 'deferred' | 'superseded';
export type OwnerAction = { id: string; reason: string } & (
  | { status: Disposition; due?: number }
  | { outcome: string }
);
type Entry = {
  id: string;
  version: number;
  material: string;
  correction: string;
  confidential: boolean;
  status: 'open' | Disposition;
  reason?: string;
  due?: number;
  history: { at: number; action: OwnerAction }[];
  outcome?: string;
};
export type Queue = { findings: Finding[]; items: Entry[]; escalated: string[]; routed?: string[] };
export type ReviewSources = {
  findings(): Finding[];
  authorized(ref: string): boolean;
  outcome(ref: string): Outcome | null;
};
const hash = (...v: unknown[]) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const hex = (s: string) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const text = (s: string) =>
  typeof s === 'string' && s.trim().length > 0 && s.length <= 1024 && !/[\p{Cc}\p{Cf}]/u.test(s);
const time = (n: number) => Number.isSafeInteger(n) && n >= 0;
function check(ok: unknown): asserts ok {
  if (!ok) throw Error('Private recommendation unavailable');
}
function exact(value: object, keys: string) {
  return (
    Object.getPrototypeOf(value) === Object.prototype &&
    same(Object.keys(value).sort(), keys.split(' ').sort())
  );
}
function content(f: Finding): Content {
  const { instruction, owner, revision, expectation, cause, impact, behavior, improvement, check } =
    f;
  return { instruction, owner, revision, expectation, cause, impact, behavior, improvement, check };
}
function outcome(ref: string, id: string, revision: string, p: ReviewSources) {
  if (!hex(ref) || p.authorized(ref) !== true) return;
  const o = structuredClone(p.outcome(ref));
  if (
    o &&
    exact(o, 'id revision pr candidate decision measurement result') &&
    o.id === id &&
    o.revision === revision &&
    time(o.pr) &&
    o.pr > 0 &&
    hex(o.candidate) &&
    hex(o.decision) &&
    text(o.measurement) &&
    ['approved', 'rejected', 'rollback'].includes(o.result) &&
    [ref, o.candidate, o.decision].every((r) => p.authorized(r) === true)
  )
    return o;
}

/** Run inside an owner-scoped private transaction. Source adapters authenticate
 * completed evidence, sanitization and owner identity, not candidate metadata.
 * Only the transaction's outbox receives notices and confidential escalations. */
export function reviewRecommendations(
  scope: ReviewScope,
  queue: Queue,
  p: ReviewSources,
  action?: OwnerAction,
) {
  const { owner, revision, now } = scope;
  check(text(owner) && hex(revision) && time(now));
  const next = structuredClone(queue);
  const notices: string[] = [],
    escalations: string[] = [],
    requests: string[] = [],
    routes: { cause: string; owner: string; ref: string }[] = [];
  const items: (Content &
    Omit<Entry, 'history' | 'outcome' | 'correction' | 'confidential'> & {
      outcome?: Outcome;
      evidence: string[];
      frequency: number;
      sensitive: boolean;
    })[] = [];
  const known = new Map(next.findings.map((f) => [f.ref, f]));
  const fresh = new Set<string>();
  for (const f of structuredClone(p.findings())) {
    if (
      !f ||
      f.owner !== owner ||
      f.revision !== revision ||
      !hex(f.ref) ||
      !text(f.occurrence) ||
      !time(f.verified) ||
      f.verified > now ||
      !['check', 'feedback', 'review'].includes(f.source) ||
      f.confirmed !== true ||
      f.sanitized !== true ||
      typeof f.critical !== 'boolean' ||
      typeof f.sensitive !== 'boolean' ||
      p.authorized(f.ref) !== true
    )
      continue;
    if (
      !exact(
        f,
        'instruction owner revision expectation cause impact behavior improvement check ref occurrence source confirmed verified sanitized attribution critical sensitive',
      )
    )
      continue;
    if (known.has(f.ref)) {
      check(same(known.get(f.ref), f));
      continue;
    }
    known.set(f.ref, f);
    next.findings.push(f);
    fresh.add(f.ref);
  }
  const visible = next.findings.filter(
    (f) => f.owner === owner && f.revision === revision && p.authorized(f.ref) === true,
  );
  const diagnoses = new Map<string, Set<string>>();
  const restricted = new Set<string>();
  const event = (f: Finding) => hash(owner, revision, f.instruction, f.expectation, f.occurrence);
  // Withdrawal removes evidence, not its confidentiality classification.
  for (const f of next.findings)
    if (f.owner === owner && f.revision === revision && (f.critical || f.sensitive))
      restricted.add(event(f));
  const routed = new Set(next.routed);
  function first(f: Finding, kind: string) {
    const id = hash(event(f), kind);
    if (!fresh.has(f.ref) || routed.has(id)) return false;
    routed.add(id);
    return true;
  }
  for (const f of visible) {
    const key = event(f);
    const causes = diagnoses.get(key) ?? new Set();
    causes.add(f.cause);
    diagnoses.set(key, causes);
  }
  const groups = new Map<string, Map<string, Finding>>();
  for (const f of visible) {
    const key = event(f);
    if (f.critical && !next.escalated.includes(key)) {
      next.escalated.push(key);
      escalations.push(f.ref);
    }
    if (f.attribution !== 'strong' || diagnoses.get(key)?.size !== 1) {
      if (first(f, 'request')) requests.push(f.ref);
      continue;
    }
    if (f.cause !== 'prompt') {
      if (first(f, `route:${f.cause}`)) {
        if (['tool', 'data', 'model', 'outage', 'retrieval', 'grading'].includes(f.cause))
          routes.push({ cause: f.cause, owner, ref: f.ref });
        else requests.push(f.ref);
      }
      continue;
    }
    if (!Object.values(content(f)).every(text)) {
      if (first(f, 'request')) requests.push(f.ref);
      continue;
    }
    const id = hash(owner, revision, f.instruction, f.expectation, f.cause);
    const group = groups.get(id) ?? new Map<string, Finding>();
    if (!group.has(f.occurrence)) group.set(f.occurrence, f);
    groups.set(id, group);
  }
  if (routed.size) next.routed = [...routed];
  let applied = false;
  for (const [id, group] of groups) {
    if (group.size < 2) continue;
    const evidence = [...group.values()].sort((a, b) => a.verified - b.verified);
    const latest = evidence[evidence.length - 1];
    const correction = hash(content(latest));
    const sensitive = evidence.some((f) => restricted.has(event(f)));
    const material = hash([...group.keys()].sort(), correction, sensitive);
    let item = next.items.find((i) => i.id === id);
    // Counts and routing controls can change without a new remedy. Never
    // transfer an owner's disposition to replacement text after a withdrawal.
    const revised = item?.correction !== correction;
    const changed = !item || (revised && fresh.has(latest.ref));
    if (!item) {
      item = {
        id,
        material,
        correction,
        confidential: sensitive,
        version: 1,
        status: 'open',
        history: [],
      };
      next.items.push(item);
    } else {
      const due = item.status === 'deferred' && item.due !== undefined && now >= item.due;
      if (item.material !== material || due) item.version++;
      item.material = material;
      item.correction = correction;
      item.confidential = sensitive;
      if (revised || due) {
        item.status = 'open';
        delete item.reason;
        delete item.due;
        delete item.outcome;
      }
    }
    if (action?.id === id) {
      check(text(action.reason));
      if ('status' in action) {
        check(
          item.status === 'open' &&
            ['accepted', 'dismissed', 'deferred', 'superseded'].includes(action.status),
        );
        if (action.status === 'deferred') {
          check(
            exact(action, 'id status reason due') &&
              action.due !== undefined &&
              time(action.due) &&
              action.due > now,
          );
          item.due = action.due;
        } else check(exact(action, 'id status reason'));
        item.status = action.status;
        item.reason = action.reason;
      } else {
        check(
          exact(action, 'id reason outcome') &&
            item.status === 'accepted' &&
            !item.outcome &&
            outcome(action.outcome, id, revision, p),
        );
        item.outcome = action.outcome;
      }
      item.history.push({ at: now, action: structuredClone(action) });
      item.version++;
      applied = true;
    }
    const {
      history: _history,
      outcome: ref,
      confidential: _confidential,
      correction: _correction,
      ...state
    } = item;
    const linked = ref ? outcome(ref, id, revision, p) : undefined;
    items.push({
      ...content(latest),
      ...state,
      ...(linked ? { outcome: linked } : {}),
      sensitive,
      evidence: evidence.map((f) => f.ref),
      frequency: group.size,
    });
    if (changed && item.status === 'open' && !sensitive) notices.push(id);
  }
  check(!action || applied);
  check(visible.every((f) => p.authorized(f.ref) === true));
  Object.assign(queue, next);
  return { items, notices, escalations, routes, requests };
}
