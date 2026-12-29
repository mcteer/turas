import { isDeepStrictEqual } from 'node:util';

export type ReviewGrant = Readonly<{
  workspace: string;
  customer: string;
  id: string;
  membershipId: string;
  grantorId: string;
  scopeId: string;
  rubricId: string;
  requirementCode: string;
  validFrom: number;
  validTo: number;
  revokedAt: number | null;
  version: number;
}>;

type ReviewContext = {
  workspace: string;
  customer: string;
  membershipId: string;
  scopeId: string;
  rubricId: string;
  authorized: boolean;
  access: number;
  expectedAccess: number;
  now: number;
  submitters: readonly string[];
};
/** Only use server-resolved membership, locked grants and the post-wait clock. */
export function qualified(
  g: ReviewGrant | null | undefined,
  c: ReviewContext,
  code: string,
): boolean {
  return (
    !!g &&
    c.authorized === true &&
    Number.isSafeInteger(c.access) &&
    c.access > 0 &&
    c.access === c.expectedAccess &&
    [g.id, g.membershipId, g.workspace, g.customer, g.scopeId, g.rubricId, g.grantorId].every(
      validId,
    ) &&
    g.membershipId === c.membershipId &&
    g.workspace === c.workspace &&
    g.customer === c.customer &&
    g.scopeId === c.scopeId &&
    g.rubricId === c.rubricId &&
    g.requirementCode === code &&
    Number.isSafeInteger(g.version) &&
    g.version > 0 &&
    [g.validFrom, g.validTo, c.now].every(Number.isFinite) &&
    g.validFrom <= c.now &&
    c.now < g.validTo &&
    (g.revokedAt === null || (Number.isFinite(g.revokedAt) && c.now < g.revokedAt)) &&
    c.submitters.every((id) => validId(id) && id.toLowerCase() !== g.membershipId.toLowerCase())
  );
}
/** A queued intent keeps the original authority ceiling. Each attempt has its own shorter budget. */
export function reviewDeadlines(now: number, expires: number, grants: readonly ReviewGrant[]) {
  if (!grants.length) return null;
  let dispatch = expires;
  for (const grant of grants)
    dispatch = Math.min(dispatch, grant.validTo, grant.revokedAt ?? Infinity);
  if (!Number.isSafeInteger(dispatch) || dispatch <= now) return null;
  return { attempt: Math.min(now + 30000, dispatch), dispatch };
}

/** Bind the complete server-derived set, never a subset supplied by a caller. */
export function issuanceGrants(
  c: ReviewContext,
  codes: readonly string[],
  grants: readonly ReviewGrant[],
) {
  if (!codes.length || new Set(codes).size !== codes.length || grants.length !== codes.length)
    return null;
  const entries: [string, string][] = [];
  const ids = new Set<string>();
  for (const code of codes) {
    const g = grants.find((row) => row.requirementCode === code);
    if (!g || !qualified(g, c, code) || ids.has(g.id.toLowerCase())) return null;
    entries.push([code, g.id]);
    ids.add(g.id.toLowerCase());
  }
  return Object.fromEntries(entries);
}

type ObjectValue = Record<string, unknown>;
export function shape(value: unknown, keys: string[]): value is ObjectValue {
  return (
    !!value &&
    typeof value === 'object' &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Reflect.ownKeys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}
export function validId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
  );
}
export function instant(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value))
    return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19);
}

/** Only JSON data, never accessors, sparse arrays or custom serialization. */
export function validateEnvelope(value: unknown) {
  let remaining = 65536;
  function visit(item: unknown): boolean {
    if (--remaining < 0) return false;
    if (typeof item === 'string') return item.length <= 65536;
    if (item === null || typeof item === 'boolean' || Number.isFinite(item)) return true;
    if (typeof item !== 'object') return false;
    const array = Array.isArray(item);
    if (array ? item.length > 100 : Object.getPrototypeOf(item) !== Object.prototype) return false;
    const keys = Reflect.ownKeys(item);
    if (array && keys.length !== item.length + 1) return false;
    return keys.every((key, i) => {
      if (array && key === 'length') return true;
      if (typeof key !== 'string' || key.length > 65536 || (array && key !== String(i)))
        return false;
      const d = Object.getOwnPropertyDescriptor(item, key);
      return !!d?.enumerable && 'value' in d && visit(d.value);
    });
  }
  try {
    return visit(value) && Buffer.byteLength(JSON.stringify(value)) <= 65536;
  } catch {
    return false;
  }
}

export function validateRequest(value: unknown) {
  if (
    !validateEnvelope(value) ||
    !shape(value, ['version', 'action', 'subjects', 'mode', 'period', 'audience', 'projection'])
  )
    return false;
  const { subjects, period, mode, audience, projection } = value;
  if (
    value.version !== 1 ||
    value.action !== 'readPosture' ||
    !Array.isArray(subjects) ||
    !subjects.length ||
    subjects.length > 20 ||
    (projection !== 'brief' && projection !== 'detail') ||
    (audience !== 'delivery' && audience !== 'internal') ||
    !(mode === 'current' || (shape(mode, ['asOf']) && instant(mode.asOf))) ||
    !shape(period, ['from', 'to']) ||
    !instant(period.from) ||
    !instant(period.to) ||
    Date.parse(period.from) >= Date.parse(period.to)
  )
    return false;
  return validSubjects(subjects);
}

export function validSubjects(subjects: readonly unknown[]) {
  if (!subjects.length || subjects.length > 20) return false;
  const seen = new Set<string>();
  for (const s of subjects) {
    if (
      !shape(s, ['customerId', 'scope', 'track']) ||
      !validId(s.customerId) ||
      !shape(s.scope, ['id', 'revisionId']) ||
      !validId(s.scope.id) ||
      !validId(s.scope.revisionId) ||
      (s.track !== 'engineering' && s.track !== 'business')
    )
      return false;
    const key = `${s.customerId}:${s.scope.id}:${s.scope.revisionId}:${s.track}`.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

type Destination = 'profile' | 'conversation' | 'export';
type Binding = {
  workspace: string;
  actor: string;
  principal: string;
  access: number;
  policy: number;
  destination: Destination;
};
export type AccountRequest = {
  version: 1;
  action: 'readAccounts';
  ids?: string[];
  name?: string;
  purpose: 'delivery';
  audience: 'internal' | 'delivery';
  destination: Destination;
};
export type Identity = Binding & {
  customers: readonly string[];
  allowedAudience: AccountRequest['audience'];
};
export type AccountAccess = Binding & {
  role: 'Admin' | 'User' | 'Partner';
  active: boolean;
  customer: string;
  generation: number;
  assignment: string | null;
  revision: string | null;
  from: number;
  until: number | null;
  purpose: AccountRequest['purpose'];
  audience: AccountRequest['audience'];
};
type Account = { id: string; name: string; delivery: string; internal?: string };
type Snapshot = {
  bindings: AccountAccess[];
  now: () => number;
  load: (ids: string[], fields: string[]) => Promise<Account[]>;
};
export type AccountStore = {
  locked<T>(
    identity: Identity,
    query: AccountRequest,
    work: (s: Snapshot) => Promise<T>,
  ): Promise<T>;
};
function accountRequest(q: unknown): q is AccountRequest {
  const common = ['version', 'action', 'audience', 'destination', 'purpose'];
  if (!validateEnvelope(q) || !(shape(q, [...common, 'ids']) || shape(q, [...common, 'name'])))
    return false;
  if (
    q.version !== 1 ||
    q.action !== 'readAccounts' ||
    q.purpose !== 'delivery' ||
    (q.audience !== 'internal' && q.audience !== 'delivery') ||
    (q.destination !== 'conversation' && q.destination !== 'profile' && q.destination !== 'export')
  )
    return false;
  if (Object.hasOwn(q, 'name')) return typeof q.name === 'string' && !!q.name.trim();
  return (
    Array.isArray(q.ids) &&
    q.ids.length > 0 &&
    q.ids.length <= 20 &&
    q.ids.every(validId) &&
    new Set(q.ids.map((id) => id.toLowerCase())).size === q.ids.length
  );
}
export function permitted(i: Identity, q: AccountRequest, b: AccountAccess, now: number) {
  return (
    b.active === true &&
    b.policy === 1 &&
    b.policy === i.policy &&
    b.access === i.access &&
    Number.isSafeInteger(i.access) &&
    i.access > 0 &&
    b.workspace === i.workspace &&
    b.actor === i.actor &&
    b.principal === i.principal &&
    b.purpose === q.purpose &&
    b.audience === q.audience &&
    b.destination === i.destination &&
    i.destination === q.destination &&
    validId(b.customer) &&
    i.customers.some((customer) => customer.toLowerCase() === b.customer.toLowerCase()) &&
    Number.isSafeInteger(b.generation) &&
    b.generation > 0 &&
    Number.isFinite(now) &&
    Number.isFinite(b.from) &&
    b.from <= now &&
    (b.until === null || (Number.isFinite(b.until) && now < b.until)) &&
    (b.role === 'Admin' ||
      b.role === 'User' ||
      (b.role === 'Partner' &&
        q.audience === 'delivery' &&
        validId(b.assignment) &&
        validId(b.revision)))
  );
}

export type CommandAuthority = Readonly<{
  workspace: string;
  actor: string;
  customerId: string;
  active: boolean;
  change: boolean;
  history: boolean;
  access: number;
  policy: number;
}>;

/** Authority comes from the restricted issuer, not from a customer request or role label. */
export function authorizedChange(a: CommandAuthority, customer: string) {
  return (
    a.active === true &&
    a.change === true &&
    a.policy === 1 &&
    Number.isSafeInteger(a.access) &&
    a.access > 0 &&
    validId(a.workspace) &&
    validId(a.actor) &&
    validId(a.customerId) &&
    a.customerId.toLowerCase() === customer.toLowerCase()
  );
}

const unavailable = Object.freeze({ status: 'unavailable' } as const);
function sessions() {
  const trusted = new WeakMap<object, Identity>();
  return {
    issue({
      workspace,
      actor,
      principal,
      access,
      policy,
      destination,
      customers,
      allowedAudience,
    }: Identity) {
      const handle = Object.freeze({});
      if (
        [workspace, actor, principal].every(validId) &&
        policy === 1 &&
        Number.isSafeInteger(access) &&
        access > 0 &&
        Array.isArray(customers) &&
        customers.length &&
        customers.every(validId) &&
        (allowedAudience === 'internal' || allowedAudience === 'delivery')
      )
        trusted.set(
          handle,
          Object.freeze({
            workspace,
            actor,
            principal,
            access,
            policy,
            destination,
            customers: Object.freeze([...customers]),
            allowedAudience,
          }),
        );
      return handle;
    },
    resolve(handle: object, raw: unknown) {
      const identity = trusted.get(handle);
      if (
        !identity ||
        !accountRequest(raw) ||
        raw.destination !== identity.destination ||
        (raw.audience === 'internal' && identity.allowedAudience !== 'internal')
      )
        return;
      const query = structuredClone(raw);
      if (query.ids) query.ids = query.ids.map((id) => id.toLowerCase());
      return { identity, query };
    },
  };
}
function selection(i: Identity, q: AccountRequest, s: Snapshot) {
  const now = s.now();
  const rows = s.bindings.filter((b) => permitted(i, q, b, now));
  if (!rows.length || new Set(rows.map((b) => b.customer.toLowerCase())).size !== rows.length)
    return unavailable;
  if (!q.ids && rows.length > 1)
    return { status: 'needs_detail', bindings: structuredClone(rows) } as const;
  const ids = q.ids ?? [rows[0].customer.toLowerCase()];
  if (
    ids.length !== rows.length ||
    !ids.every((id) => rows.some((b) => b.customer.toLowerCase() === id))
  )
    return unavailable;
  return { status: 'authorized', ids, bindings: structuredClone(rows) } as const;
}

async function readItems(
  s: Snapshot,
  ids: string[],
  query: AccountRequest,
): Promise<Account[] | null> {
  const fields = ['id', 'name', 'delivery'];
  if (query.audience === 'internal') fields.push('internal');
  const rows = await s.load(ids, fields);
  if (rows.length !== ids.length) return null;
  const items: Account[] = [];
  for (const id of ids) {
    const row = rows.find((r) => validId(r.id) && r.id.toLowerCase() === id);
    if (!row || typeof row.name !== 'string' || typeof row.delivery !== 'string') return null;
    if (query.name && row.name.trim().toLowerCase() !== query.name.trim().toLowerCase())
      return null;
    const item: Account = { id, name: row.name, delivery: row.delivery };
    if (query.audience === 'internal') {
      if (typeof row.internal !== 'string') return null;
      item.internal = row.internal;
    }
    items.push(item);
  }
  return items;
}

export type ReadResult =
  | typeof unavailable
  | { status: 'general' | 'needs_detail' }
  | { status: 'complete'; items: Account[] };
/** Keep session issuance on the server. Only deliver and an opaque handle reach adapters.
 * afterFetch is a pre-handoff test barrier, not an audit or delivery callback:
 * it may run even when the final authority check denies the response. */
export function accountService(store: AccountStore) {
  const registry = sessions();
  return {
    issue: registry.issue,
    async deliver(
      handle: object,
      raw: unknown,
      send: (result: ReadResult) => void,
      afterFetch?: () => Promise<void>,
    ): Promise<void> {
      if (
        validateEnvelope(raw) &&
        shape(raw, ['version', 'action']) &&
        raw.version === 1 &&
        raw.action === 'generalHelp'
      )
        return send({ status: 'general' });
      const resolved = registry.resolve(handle, raw);
      if (!resolved) return send(unavailable);
      const { identity, query } = resolved;
      const prepared = await store.locked(identity, query, async (s) => {
        const selected = selection(identity, query, s);
        if (selected.status === 'unavailable') return selected;
        if (selected.status === 'needs_detail')
          return { status: 'buffered', selected, items: [] } as const;
        const items = await readItems(s, selected.ids, query);
        if (!items) return unavailable;
        return { status: 'buffered', selected, items } as const;
      });
      if (prepared.status !== 'buffered') return send(unavailable);
      await afterFetch?.();
      await store.locked<void>(identity, query, async (s) => {
        // The second load catches row changes after the first lock. Recheck
        // authority after that await, then hand off without another suspension.
        const current = selection(identity, query, s);
        if (!isDeepStrictEqual(current, prepared.selected)) return send(unavailable);
        if (current.status === 'needs_detail') return send({ status: 'needs_detail' });
        if (current.status !== 'authorized') return send(unavailable);
        const fresh = await readItems(s, current.ids, query);
        if (!fresh || !isDeepStrictEqual(fresh, prepared.items)) return send(unavailable);
        if (!isDeepStrictEqual(selection(identity, query, s), prepared.selected))
          return send(unavailable);
        send({ status: 'complete', items: fresh });
      });
    },
  };
}
