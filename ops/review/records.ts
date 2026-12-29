import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';

export type Candidate = {
  repository: string;
  pr: number;
  head: string;
  base: string;
  tree: string;
  inventory: string;
  projection: string;
  policy: string;
  generation: number;
};
export type Proof = { issuer: string; reference: string; issued: number; expires: number };
// A dispatch ceiling is reserved in full even if its acknowledgement is lost.
export type DispatchLimits = {
  cycle: string;
  deadline: number;
  calls: number;
  cost: number;
  perDispatch: number;
};
// Omission preserves the historical price ceiling. Only native CI can count attempts.
export type Budget = { scope: string; limit: number; unit?: 'attempts' };
export const judgeRoutes = [
  { model: 'anthropic/claude-opus-5.5', provider: 'anthropic' },
  { model: 'google/gemini-4-argon', provider: 'vertex' },
] as const;
export type JudgeResponse = {
  model: string;
  provider: string;
  generation: string;
  revision: string;
  comparison: string;
  rubric: string;
  at: number;
  answer: {
    criterion: string;
    verdict: 'pass' | 'fail' | 'abstain';
    evidence: readonly string[];
    justification: string;
  };
};
export type JudgeScope = Omit<JudgeResponse, 'at' | 'generation' | 'answer'> &
  Pick<JudgeResponse['answer'], 'criterion' | 'evidence'>;
type ReservedEffect = Effect & { judge?: JudgeResponse; expected?: JudgeScope };
type Usage = { tokens: number; ms: number };
type Effect = {
  // Native CI binds the dispatch at reservation and the terminal observation at settlement.
  binding?: string;
  context?: string;
  // Count-only terminal settlements record shutdown in context, never a fake price.
  counted?: true;
  /** New managed settlements also retain the revocable shutdown reference. */
  shutdown?: string;
  // Absence denotes an unmetered or historical effect. Null awaits settlement.
  usage?: Usage | null;
  received?: boolean;
  budget?: Budget;
  state: 'uncertain' | 'confirmed' | 'not-run';
  reserved: number;
  receipt?: string;
  cost?: number;
};
type History = {
  version: 2;
  instance: string;
  proofs: { key: string; proof: Proof }[];
  withdrawn: string[];
  effects: Record<string, ReservedEffect>;
};
function requireValid(value: unknown): asserts value {
  if (!value) throw new Error('Review record unavailable or invalid');
}
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const hex = (s: string) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const maxOpaque = 160;
const maxJustification = 2048;
const opaque = (s: string) =>
  typeof s === 'string' && s.length <= maxOpaque && /^[a-zA-Z0-9_.:-]+$/.test(s);
const count = (n: number) => Number.isSafeInteger(n) && n >= 0 && !Object.is(n, -0);

function identity(c: Omit<Candidate, 'pr'>, pr: number | null) {
  const { repository, head, base, tree, inventory, projection, policy, generation } = c;
  requireValid(typeof repository === 'string' && /^[\w.-]+\/[\w.-]+$/.test(repository));
  requireValid([head, base, tree].every((s) => typeof s === 'string' && /^[a-f0-9]{40}$/.test(s)));
  requireValid([inventory, projection, policy].every(hex) && count(generation) && generation > 0);
  return digest(
    JSON.stringify([
      2,
      repository,
      pr,
      head,
      base,
      tree,
      inventory,
      projection,
      policy,
      generation,
    ]),
  );
}
export function candidateId(c: Candidate) {
  requireValid(count(c.pr) && c.pr > 0);
  return identity(c, c.pr);
}
export function preflightId(c: Omit<Candidate, 'pr'>) {
  requireValid(!('pr' in c));
  return `preflight:${identity(c, null)}`;
}
function key(id: string, name: string) {
  requireValid(hex(id) && opaque(name));
  return `${id}:${name}`;
}

function exact(value: object, fields: string[]) {
  requireValid(
    value &&
      Object.getPrototypeOf(value) === Object.prototype &&
      Reflect.ownKeys(value).length === fields.length &&
      fields.every((k) => Object.hasOwn(value, k)),
  );
}
function qualified(k: string) {
  return typeof k === 'string' && k[64] === ':' && hex(k.slice(0, 64)) && opaque(k.slice(65));
}
function checkProof(p: Proof) {
  exact(p, ['issuer', 'reference', 'issued', 'expires']);
  requireValid(
    opaque(p.issuer) &&
      opaque(p.reference) &&
      count(p.issued) &&
      count(p.expires) &&
      p.issued < p.expires,
  );
}
// Persist the final structured answer, never an SDK response, prompt or reasoning trace.
function checkScope(scope: JudgeScope) {
  exact(scope, ['model', 'provider', 'revision', 'comparison', 'rubric', 'criterion', 'evidence']);
  requireValid(judgeRoutes.some((r) => r.model === scope.model && r.provider === scope.provider));
  requireValid(hex(scope.comparison) && hex(scope.rubric) && opaque(scope.criterion));
  requireValid(typeof scope.revision === 'string' && /^[a-f0-9]{40}$/.test(scope.revision));
  requireValid(
    Array.isArray(scope.evidence) &&
      scope.evidence.length > 0 &&
      scope.evidence.length <= 32 &&
      Array.from(scope.evidence).every(opaque) &&
      new Set(scope.evidence).size === scope.evidence.length,
  );
}
function checkJudge(j: JudgeResponse, scope: JudgeScope | undefined) {
  requireValid(scope);
  exact(j, ['model', 'provider', 'generation', 'revision', 'comparison', 'rubric', 'at', 'answer']);
  for (const k of ['model', 'provider', 'revision', 'comparison', 'rubric'] as const)
    requireValid(scope[k] === j[k]);
  requireValid(opaque(j.generation) && hex(j.comparison) && hex(j.rubric) && count(j.at));
  requireValid(typeof j.revision === 'string' && /^[a-f0-9]{40}$/.test(j.revision));
  const a = j.answer;
  exact(a, ['criterion', 'verdict', 'evidence', 'justification']);
  requireValid(opaque(a.criterion) && ['pass', 'fail', 'abstain'].includes(a.verdict));
  requireValid(
    Array.isArray(a.evidence) &&
      a.evidence.length > 0 &&
      a.evidence.length <= 32 &&
      a.criterion === scope.criterion &&
      Array.from(a.evidence).every((ref) => scope.evidence.includes(ref)) &&
      new Set(a.evidence).size === a.evidence.length,
  );
  requireValid(
    typeof a.justification === 'string' &&
      a.justification.trim().length > 0 &&
      Buffer.byteLength(a.justification) <= maxJustification,
  );
}
function checkBudget(b: Budget): Budget {
  const { scope, limit, unit } = b;
  exact(b, unit === 'attempts' ? ['scope', 'limit', 'unit'] : ['scope', 'limit']);
  requireValid(opaque(scope) && count(limit));
  return unit === undefined ? { scope, limit } : { scope, limit, unit };
}

// Reconstruct remaining authorization from durable reservations, never from a
// caller's estimate on restart. Uncertain effects block the whole scope.
function balances(state: History) {
  const scopes = new Map<
    string,
    { limit: number; unit: Budget['unit']; remaining: number; blocked: boolean }
  >();
  for (const effect of Object.values(state.effects)) {
    if (!effect.budget) continue;
    const { scope, limit, unit } = effect.budget;
    const b = scopes.get(scope) ?? { limit, unit, remaining: limit, blocked: false };
    requireValid(
      b.limit === limit && b.unit === unit && !b.blocked && effect.reserved <= b.remaining,
    );
    // An attempted dispatch consumes its slot even if the provider bills zero.
    const charge = unit === 'attempts' ? 1 : (effect.cost ?? effect.reserved);
    b.blocked = effect.state === 'uncertain' || charge > effect.reserved;
    b.remaining = charge > effect.reserved ? 0 : b.remaining - charge;
    scopes.set(scope, b);
  }
  return scopes;
}

function validate(s: History) {
  exact(s, ['version', 'instance', 'proofs', 'withdrawn', 'effects']);
  requireValid(
    s.version === 2 &&
      typeof s.instance === 'string' &&
      /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(s.instance),
  );
  requireValid(
    Array.isArray(s.proofs) &&
      Array.isArray(s.withdrawn) &&
      s.withdrawn.every(opaque) &&
      new Set(s.withdrawn).size === s.withdrawn.length,
  );
  const refs = new Set<string>(),
    issuers = new Set<string>(),
    latest = new Map<string, Proof>();
  for (const entry of s.proofs) {
    exact(entry, ['key', 'proof']);
    const { key: k, proof: p } = entry;
    checkProof(p);
    const ref = JSON.stringify([p.issuer, p.reference]);
    const prior = latest.get(k);
    requireValid(qualified(k) && !issuers.has(ref));
    // An issuer correction may identify the same evidence, not change its scope or validity.
    if (refs.has(p.reference)) {
      requireValid(
        prior &&
          p.reference === prior.reference &&
          p.issued === prior.issued &&
          p.expires === prior.expires,
      );
    } else requireValid(!prior || p.issued > prior.issued);
    refs.add(p.reference);
    issuers.add(ref);
    latest.set(k, p);
  }
  requireValid(s.effects && Object.getPrototypeOf(s.effects) === Object.prototype);
  const receipts = new Set<string>();
  for (const [k, e] of Object.entries(s.effects)) {
    requireValid(qualified(k) && count(e.reserved));
    const fields = ['state', 'reserved'];
    if (k.slice(65) === 'native') {
      requireValid(
        e.binding &&
          hex(e.binding) &&
          e.budget &&
          e.reserved > 0 &&
          e.expected === undefined &&
          e.usage === undefined,
      );
      fields.push('binding');
    }
    if (e.received !== undefined) {
      fields.push('received');
      requireValid(
        e.expected && typeof e.received === 'boolean' && !(e.received && e.state === 'not-run'),
      );
    }
    if (e.usage !== undefined) {
      fields.push('usage');
      if (e.state === 'confirmed') {
        requireValid(e.usage);
        exact(e.usage, ['tokens', 'ms']);
        requireValid(count(e.usage.tokens) && count(e.usage.ms));
      } else requireValid(e.usage === null);
    }
    if (e.budget !== undefined) {
      checkBudget(e.budget);
      if (e.budget.unit === 'attempts') requireValid(e.binding && e.reserved === 1);
      fields.push('budget');
    }
    if (e.expected !== undefined) {
      checkScope(e.expected);
      fields.push('expected');
      requireValid(e.state !== 'confirmed' || !!e.judge);
    }
    if (e.judge !== undefined) {
      checkJudge(e.judge, e.expected);
      fields.push('judge');
      if (e.state === 'confirmed') requireValid(e.receipt === e.judge.generation);
      else {
        requireValid(!receipts.has(e.judge.generation));
        receipts.add(e.judge.generation);
      }
    }
    if (e.state === 'not-run') requireValid(e.expected && !e.judge && e.cost === 0);
    if (e.state === 'confirmed' || e.state === 'not-run') {
      requireValid(e.receipt !== undefined && opaque(e.receipt) && !receipts.has(e.receipt));
      if (e.counted === true) {
        requireValid(e.binding && e.budget?.unit === 'attempts');
        fields.push('counted');
        if (e.shutdown !== undefined) {
          requireValid(
            e.budget.scope.startsWith('managed.') && hex(e.shutdown) && e.shutdown !== e.receipt,
          );
          fields.push('shutdown');
        }
      } else {
        requireValid(e.cost !== undefined && count(e.cost));
        if (e.binding && e.budget?.unit !== 'attempts') requireValid(e.cost <= e.reserved);
        fields.push('cost');
      }
      if (e.binding !== undefined) {
        requireValid(hex(e.receipt) && e.context && hex(e.context));
        fields.push('context');
      }
      receipts.add(e.receipt);
      fields.push('receipt');
    } else requireValid(e.state === 'uncertain');
    exact(e, fields);
  }
  balances(s);
}

// The checkpoint belongs to separate owner custody outside ledger backups.
// Digests detect drift, not replacement of BOTH trusted paths by their owner.
const maxBytes = 8 * 1024 * 1024;
// Reconstruct outstanding capacity from the same v2 records after every restart.
// Both state names (uncertain/confirmed) have equal width. A not-run settlement
// is smaller. Count the leading comma instead of the two enclosing braces.
const longestReceipt = 'x'.repeat(maxOpaque);
function pendingBytes(state: History) {
  let pending = 0;
  for (const { state: status, expected, judge, usage, binding, reserved, budget } of Object.values(
    state.effects,
  )) {
    if (status !== 'uncertain') continue;
    if (binding) {
      // Native receipt and context have the same fixed width as the binding.
      const cost = budget?.unit === 'attempts' ? Number.MAX_SAFE_INTEGER : reserved;
      const terminal =
        budget?.unit === 'attempts' && budget.scope.startsWith('managed.')
          ? { receipt: binding, counted: true, context: binding, shutdown: binding }
          : { receipt: binding, cost, context: binding };
      pending += JSON.stringify(terminal).length - 1;
      continue;
    }
    if (usage === null)
      pending +=
        JSON.stringify({ tokens: Number.MAX_SAFE_INTEGER, ms: Number.MAX_SAFE_INTEGER }).length - 4;
    const receipt = judge?.generation ?? longestReceipt;
    pending += Buffer.byteLength(JSON.stringify({ receipt, cost: Number.MAX_SAFE_INTEGER })) - 1;
    if (expected && !judge) {
      // All scoped refs can occur once. Each input byte can expand to six JSON
      // bytes (a control character); avoid materializing that string per effect.
      const { criterion, evidence, ...route } = expected;
      const answer = { criterion, evidence, verdict: 'abstain', justification: '' } as const;
      const largest: JudgeResponse = {
        ...route,
        generation: longestReceipt,
        at: Number.MAX_SAFE_INTEGER,
        answer,
      };
      pending += Buffer.byteLength(JSON.stringify({ judge: largest })) - 1 + 6 * maxJustification;
    }
  }
  return pending;
}
function directory(path: string) {
  const parent = dirname(path),
    s = statSync(parent);
  requireValid(
    resolve(path) === path &&
      realpathSync(parent) === parent &&
      s.isDirectory() &&
      s.uid === process.getuid?.() &&
      (s.mode & 0o7777) === 0o700,
  );
  return parent;
}
function read(path: string, limit = maxBytes) {
  directory(path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd, { bigint: true });
    requireValid(
      st.isFile() &&
        st.nlink === 1n &&
        Number(st.uid) === process.getuid?.() &&
        [0o400n, 0o600n].includes(st.mode & 0o7777n) &&
        st.size > 0n &&
        st.size <= BigInt(limit),
    );
    const bytes = Buffer.alloc(Number(st.size));
    for (let offset = 0; offset < bytes.length; ) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, null);
      requireValid(n > 0);
      offset += n;
    }
    const end = lstatSync(path, { bigint: true });
    requireValid(st.ino === end.ino && st.dev === end.dev && st.ctimeNs === end.ctimeNs);
    return new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } finally {
    closeSync(fd);
  }
}
function flush(path: string) {
  const fd = openSync(
    directory(path),
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function stage(path: string, data: string) {
  requireValid(Buffer.byteLength(data) <= maxBytes);
  writeFileSync(path, data, { flag: 'wx', mode: 0o600, flush: true });
  flush(path);
}
function exclusive<T>(path: string, checkpoint: string, work: () => T) {
  const lock = `${checkpoint}.lock`;
  requireValid(path !== checkpoint && path !== lock);
  directory(path);
  directory(checkpoint);
  mkdirSync(lock, { mode: 0o700 });
  try {
    return work();
  } finally {
    rmdirSync(lock);
  }
}
function decode(bytes: string, pin: string) {
  requireValid(digest(bytes) === pin);
  const s: History = JSON.parse(bytes);
  requireValid(JSON.stringify(s) === bytes);
  validate(s);
  return s;
}

/** Explicit enrollment only. After a crash the owner must independently verify
 * writer exit and reconcile the staged files offline before removing the empty
 * checkpoint.lock directory. Never remove a lock or re-pin a lone ledger here. */
export function initializeRecords(path: string, checkpoint: string) {
  exclusive(path, checkpoint, () => {
    const pending = `${checkpoint}.enrolling`;
    requireValid(path !== pending && !lstatSync(checkpoint, { throwIfNoEntry: false }));
    const existing = lstatSync(path, { throwIfNoEntry: false });
    if (!lstatSync(pending, { throwIfNoEntry: false })) {
      requireValid(!existing);
      const bytes = JSON.stringify({
        version: 2,
        instance: randomUUID(),
        proofs: [],
        withdrawn: [],
        effects: {},
      });
      const pin = digest(bytes);
      const temp = `${checkpoint}.${randomUUID()}`;
      stage(`${path}.${pin}`, bytes);
      stage(temp, pin);
      renameSync(temp, pending);
      flush(pending);
    }
    // Only the independent, durable enrollment pin can authorize completion.
    // A missing checkpoint after ordinary use must never reset history.
    const pin = read(pending, 64);
    requireValid(hex(pin));
    const staged = `${path}.${pin}`;
    const state = decode(read(existing ? path : staged), pin);
    requireValid(
      !state.proofs.length && !state.withdrawn.length && !Object.keys(state.effects).length,
    );
    if (!existing) renameSync(staged, path);
    flush(path);
    renameSync(pending, checkpoint);
    flush(checkpoint);
  });
}

/** Owner recovery after offline lock reconciliation. Never derive a new
 * checkpoint from an untrusted backup. Only the exact committed bytes qualify. */
export function restoreRecords(path: string, checkpoint: string, backup: string) {
  exclusive(path, checkpoint, () => {
    const bytes = read(backup),
      pin = read(checkpoint, 64);
    decode(bytes, pin);
    const temp = `${path}.${randomUUID()}`;
    stage(temp, bytes);
    requireValid(read(checkpoint, 64) === pin);
    renameSync(temp, path);
    flush(path);
  });
}

/** All access fails closed while a writer owns the lock or after a crash.
 * Never remove an abandoned lock without independent owner reconciliation. */
export function openRecords(path: string, checkpoint: string) {
  let instance: string | undefined;
  function load() {
    const pin = read(checkpoint, 64);
    const bytes = read(path);
    const state = decode(bytes, pin);
    requireValid(instance === undefined || instance === state.instance);
    return { state, pin, size: Buffer.byteLength(bytes) };
  }
  const snapshot = () => exclusive(path, checkpoint, load);
  instance = snapshot().state.instance;
  type JudgeAuthorization = (id: string, name: string, ref: string) => boolean;
  // Authorize every requested response against one snapshot, then fence the
  // entire ordered batch against withdrawals during any callback.
  function judgeResponses(
    id: string,
    names: string[],
    authorized: JudgeAuthorization,
    safe?: (answer: JudgeResponse['answer']) => boolean,
  ): JudgeResponse[] | undefined {
    requireValid(hex(id) && Array.isArray(names));
    const { state, pin } = snapshot();
    const results: JudgeResponse[] = [];
    const withdrawn = new Set(state.withdrawn);
    for (const name of [...names]) {
      const effect = state.effects[key(id, name)];
      const result = effect?.judge;
      if (
        !result ||
        !effect.expected ||
        [result.generation, ...effect.expected.evidence].some(
          (ref) => withdrawn.has(ref) || authorized(id, name, ref) !== true,
        )
      )
        return undefined;
      if (safe && safe(structuredClone(result.answer)) !== true) return undefined;
      results.push(result);
    }
    return snapshot().pin === pin ? results : undefined;
  }
  function update(change: (state: History) => void) {
    exclusive(path, checkpoint, () => {
      const { state, pin } = load();
      change(state);
      validate(state);
      const bytes = JSON.stringify(state);
      decode(bytes, digest(bytes));
      const previous = load();
      requireValid(previous.pin === pin);
      if (digest(bytes) === pin) return;
      // Older ledgers may already be overcommitted. Permit reconciliation that
      // does not grow the deficit; stage still enforces the physical byte cap.
      const projected = Buffer.byteLength(bytes) + pendingBytes(state);
      requireValid(
        projected <= maxBytes || projected <= previous.size + pendingBytes(previous.state),
      );
      // Flush a recoverable copy before committing the independent checkpoint.
      // On interruption the staged file matching that checkpoint is authoritative.
      const next = `${path}.${randomUUID()}`,
        anchor = `${checkpoint}.${randomUUID()}`;
      stage(next, bytes);
      stage(anchor, digest(bytes));
      renameSync(anchor, checkpoint);
      flush(checkpoint);
      renameSync(next, path);
      flush(path);
    });
  }
  // Without a shared grant, reserved is the exact single-operation ceiling.
  // Authorization of the operation and its grant is the protected caller's job.
  function reserve(
    id: string,
    name: string,
    reserved: number,
    budget: Budget | undefined,
    { expected, metered, binding }: { expected?: JudgeScope; metered?: boolean; binding?: string },
  ) {
    const k = key(id, name);
    update((s) => {
      requireValid(count(reserved) && !s.effects[k]);
      const effect: ReservedEffect = { state: 'uncertain', reserved };
      if (binding !== undefined) effect.binding = binding;
      if (metered) effect.usage = null;
      if (metered && expected) effect.received = false;
      if (expected) {
        const scope = structuredClone(expected);
        checkScope(scope);
        requireValid(scope.evidence.every((ref) => !s.withdrawn.includes(ref)));
        effect.expected = scope;
      }
      // validate() checks the new reservation and all prior charges together.
      if (budget !== undefined) effect.budget = checkBudget(budget);
      s.effects[k] = effect;
    });
  }
  type Authenticate = (proof: Readonly<Proof>, id: string, kind: string) => boolean;
  // Read every dependency against one revision, including the last update to
  // each slot. A withdrawal in any callback invalidates the entire batch.
  function currentBatch(
    id: string,
    kinds: readonly string[],
    now: number,
    authenticate: Authenticate,
  ) {
    requireValid(hex(id) && Array.isArray(kinds));
    if (!count(now)) return false;
    const { state, pin } = snapshot();
    const latest = new Map(state.proofs.map((entry) => [entry.key, entry.proof]));
    const withdrawn = new Set(state.withdrawn);
    for (const kind of [...kinds]) {
      const proof = latest.get(key(id, kind));
      if (
        !proof ||
        now < proof.issued ||
        now >= proof.expires ||
        withdrawn.has(proof.reference) ||
        authenticate(Object.freeze(proof), id, kind) !== true
      )
        return false;
    }
    return snapshot().pin === pin;
  }
  function register(s: History, id: string, kind: string, proof: Proof) {
    checkProof(proof);
    const { issuer, reference, issued, expires } = proof;
    requireValid(!s.withdrawn.includes(reference));
    s.proofs.push({ key: key(id, kind), proof: { issuer, reference, issued, expires } });
    return reference;
  }
  type VerifyReceipt = (receipt: string, id: string, name: string, cost: number) => boolean;
  function confirmEffect(
    s: History,
    id: string,
    name: string,
    receipt: string,
    cost: number,
    verify: VerifyReceipt,
    usage?: Usage,
  ) {
    const e = s.effects[key(id, name)];
    requireValid(e && e.binding === undefined && opaque(receipt) && count(cost));
    requireValid(
      e.state === 'uncertain' ||
        (e.state === 'confirmed' && e.receipt === receipt && e.cost === cost),
    );
    requireValid((e.usage !== undefined) === (usage !== undefined));
    if (usage !== undefined) {
      requireValid(
        usage &&
          (e.usage === null || (e.usage?.ms === usage.ms && e.usage.tokens === usage.tokens)),
      );
      e.usage = structuredClone(usage);
    }
    requireValid(verify(receipt, id, name, cost) === true);
    Object.assign(e, { state: 'confirmed', receipt, cost });
  }
  return {
    record(id: string, kind: string, proof: Proof) {
      update((s) => register(s, id, kind, proof));
    },
    // Compare fully validated revisions without holding the writer lock across
    // asynchronous checks or exposing the protected checkpoint to callers.
    fence() {
      const { pin } = snapshot();
      return () => snapshot().pin === pin;
    },
    // External evidence need not be stored here. Non-withdrawal alone never
    // establishes the existence, authenticity or authorization of a reference.
    available(ref: string): boolean {
      return opaque(ref) && !snapshot().state.withdrawn.includes(ref);
    },
    withdraw(reference: string) {
      requireValid(opaque(reference));
      update((s) => {
        if (!s.withdrawn.includes(reference)) s.withdrawn.push(reference);
      });
    },
    currentBatch,
    current(id: string, kind: string, now: number, authenticate: Authenticate) {
      return currentBatch(id, [kind], now, authenticate);
    },
    effect(id: string, name: string): Effect | undefined {
      const effect = snapshot().state.effects[key(id, name)];
      if (!effect) return undefined;
      const { judge: _private, expected: _scope, ...summary } = effect;
      return summary;
    },
    // Never retain an invalid answer, but fence an inconsistent non-execution
    // receipt even when validation fails or the operator stops mid-response.
    received(id: string, name: string) {
      update((s) => {
        const e = s.effects[key(id, name)];
        requireValid(e?.expected && e.received !== undefined && e.state === 'uncertain');
        e.received = true;
      });
    },
    // Save before usage reconciliation. A saved answer is not approval or proof of payment.
    saveJudge(
      id: string,
      name: string,
      input: JudgeResponse,
      safe: (answer: JudgeResponse['answer']) => boolean,
    ) {
      const response = structuredClone(input);
      update((s) => {
        const e = s.effects[key(id, name)];
        requireValid(
          e?.state === 'uncertain' && e.expected && !s.withdrawn.includes(response.generation),
        );
        checkJudge(response, e.expected);
        requireValid(
          e.expected.evidence.every((ref) => !s.withdrawn.includes(ref)) &&
            safe(structuredClone(response.answer)) === true,
        );
        if (e.judge) requireValid(JSON.stringify(e.judge) === JSON.stringify(response));
        else e.judge = structuredClone(response);
      });
    },
    judgeResponses,
    judgeResponse(id: string, name: string, authorized: JudgeAuthorization) {
      return judgeResponses(id, [name], authorized)?.[0];
    },
    /** A spent slot alone cannot distinguish a lost acknowledgement from a
     * settled run. Read the prior native and managed outcomes in one snapshot. */
    settledNative(scope: string, bindings: readonly string[], attempt: string) {
      const { state } = snapshot();
      const active = (ref: string | undefined) =>
        !!ref && hex(ref) && !state.withdrawn.includes(ref);
      const managed = state.effects[key(attempt, 'managed')];
      if (!active(attempt) || managed?.state !== 'confirmed' || !active(managed.receipt))
        return false;
      return Object.entries(state.effects).some(
        ([id, e]) =>
          id.endsWith(':native') &&
          e.budget?.scope === scope &&
          e.budget.unit === 'attempts' &&
          e.budget.limit === 1 &&
          e.state === 'confirmed' &&
          e.reserved === 1 &&
          !!e.binding &&
          bindings.includes(e.binding) &&
          active(id.slice(0, 64)) &&
          active(e.binding) &&
          active(e.receipt) &&
          active(e.context) &&
          // Older counted settlements fold shutdown into a non-invertible
          // context. Any withdrawal makes their eligibility ambiguous.
          (!e.counted || (e.shutdown ? active(e.shutdown) : state.withdrawn.length === 0)),
      );
    },
    /** Debit the full approved ceiling before dispatch, including on lost acknowledgement.
     * These receipts confirm allocation only. Provider usage and destination receipts remain separate.
     * validate() reconciles both scopes under the same lock as withdrawal. */
    allocateDispatch(limits: DispatchLimits, operation: string, refs: string[], now: () => number) {
      const { cycle, deadline, calls, cost, perDispatch } = limits;
      update((s) => {
        const at = now();
        requireValid(
          [cycle, operation, ...refs].every((ref) => hex(ref) && !s.withdrawn.includes(ref)) &&
            [deadline, calls, cost, perDispatch].every((n) => count(n) && n > 0) &&
            count(at) &&
            at < deadline,
        );
        const scope = key(cycle, 'dispatchLimits');
        const receipt = digest(JSON.stringify([cycle, deadline, calls, cost, perDispatch]));
        if (!s.effects[scope])
          s.effects[scope] = { state: 'confirmed', receipt, reserved: 0, cost: 0 };
        requireValid(s.effects[scope].receipt === receipt && !s.withdrawn.includes(receipt));
        for (const [name, limit, amount] of [
          ['calls', calls, 1],
          ['cost', cost, perDispatch],
        ] as const) {
          const slot = key(operation, `dispatch.${name}`);
          requireValid(!s.effects[slot]);
          s.effects[slot] = {
            state: 'confirmed',
            receipt: digest(JSON.stringify([cycle, slot])),
            reserved: amount,
            cost: amount,
            budget: { scope: `dispatch.${cycle}.${name}`, limit },
          };
        }
      });
    },
    remaining(scope: string) {
      const b = balances(snapshot().state).get(scope);
      requireValid(b);
      return b.remaining;
    },
    reserve(id: string, name: string, reserved: number, budget?: Budget, metered = false) {
      reserve(id, name, reserved, budget, { metered });
    },
    reserveNative(id: string, binding: string, reserved: number, budget: Budget) {
      reserve(id, 'native', reserved, budget, { binding });
    },
    // Provider authentication belongs to the caller. Keep the raw receipt in the
    // global uniqueness check; a different context cannot make a second charge valid.
    settleNative(
      id: string,
      binding: string,
      receipt: string,
      cost: number | null,
      context: string,
      shutdown?: string,
    ) {
      update((s) => {
        const e = s.effects[key(id, 'native')];
        // The authenticated context includes shutdown for unpriced attempts.
        // Check withdrawal again under the same lock as the durable transition.
        requireValid(
          e &&
            (cost === null
              ? e.budget?.unit === 'attempts' &&
                shutdown &&
                hex(shutdown) &&
                receipt !== shutdown &&
                !s.withdrawn.includes(shutdown)
              : shutdown === undefined) &&
            e.binding === binding &&
            !s.withdrawn.includes(receipt) &&
            !s.withdrawn.includes(context),
        );
        if (e.state === 'confirmed') {
          requireValid(
            e.receipt === receipt &&
              e.context === context &&
              (e.shutdown === undefined || e.shutdown === shutdown) &&
              (cost === null ? e.counted === true : !e.counted && Object.is(e.cost, cost)),
          );
          return;
        }
        requireValid(e.state === 'uncertain');
        Object.assign(
          e,
          { state: 'confirmed', receipt, context },
          cost === null
            ? { counted: true, ...(e.budget?.scope.startsWith('managed.') ? { shutdown } : {}) }
            : { cost },
        );
      });
    },
    reserveJudge(
      id: string,
      name: string,
      reserved: number,
      expected: JudgeScope,
      budget?: Budget,
      metered = false,
    ) {
      checkScope(expected);
      reserve(id, name, reserved, budget, { expected, metered });
    },
    // A timeout is not proof. Only an authenticated, zero-cost non-execution
    // receipt can settle a judge reservation without a response.
    notRun(
      id: string,
      name: string,
      receipt: string,
      verify: (receipt: string, id: string, name: string) => boolean,
    ) {
      update((s) => {
        const e = s.effects[key(id, name)];
        requireValid(
          e?.expected &&
            !e.received &&
            !e.judge &&
            opaque(receipt) &&
            !s.withdrawn.includes(receipt),
        );
        requireValid(e.state === 'uncertain' || (e.state === 'not-run' && e.receipt === receipt));
        requireValid(verify(receipt, id, name) === true);
        Object.assign(e, { state: 'not-run', receipt, cost: 0 });
      });
    },
    confirm(
      id: string,
      name: string,
      receipt: string,
      cost: number,
      verify: VerifyReceipt,
      usage?: Usage,
    ) {
      update((s) => confirmEffect(s, id, name, receipt, cost, verify, usage));
    },
    // Never publish a confirmed readiness effect without its withdrawal reference.
    confirmRegistered(
      id: string,
      name: string,
      receipt: string,
      cost: number,
      proofKind: string,
      proof: Proof,
      verify: VerifyReceipt,
    ) {
      update((s) => {
        requireValid(register(s, id, proofKind, proof) === receipt);
        confirmEffect(s, id, name, receipt, cost, verify);
      });
    },
  };
}
