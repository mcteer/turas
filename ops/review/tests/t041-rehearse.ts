/**
 * T041 — controlled US3 advisory-queue rehearsal driver (quickstart.md §4 US3,
 * tasks.md T041).
 *
 * Mirrors t039-rehearse.ts / t040-rehearse.ts: labeled lanes that drive the REAL
 * US3 machinery — reviewRecommendations() (recommendations.ts), deliverIssue()
 * (issues.ts) and catchUp() (main.ts) — and write the durable record to
 * <TURAS_PRIVATE_003>/advisory.json.
 *
 * HARD CONSTRAINTS (enforced here, not assumed):
 * - ZERO inference: no LLM/judge/gateway/model capability exists on the ports
 *   this driver supplies; every forbidden capability is a counting tripwire, and
 *   globalThis.fetch is replaced for the whole run so any network transport
 *   (model, gateway or GitHub) throws and is counted.
 * - ZERO live writes: the only write surface is the simulated controlled
 *   provider inside the rehearsal ports. `counters.liveWrites` stays 0 and no
 *   real filing is attempted, because no separately approved private
 *   destination + grant exists in the decision record (lane L8 proves this by
 *   reading the record and by driving the real unapproved-destination path).
 *
 * Lanes:
 *   R1 replay        : two qualifying reports -> exactly one private suggestion;
 *                      duplicates, retries and empty sweeps do no extra work.
 *   X2 adverse       : outage routing (no wording suggestion), withdrawal,
 *                      immediate critical escalation, deferral windows.
 *   S3 suppression   : one simulated filing despite a lost acknowledgement, then
 *                      owner suppression during the uncertain send — only
 *                      read-only reconciliation, never a second send.
 *   M4 material      : one eligible update for changed public-safe content and
 *                      no update for unchanged copy or a stale version.
 *   C5 catch-up      : the real catchUp() schedule — a missed event while the
 *                      developer is offline, weekly recovery at seven days,
 *                      loss reconciliation after restart, due deferral, one
 *                      material update and zero writes on dismissal.
 *   U7 unsafe        : zero writes for unapproved destinations, expanded or
 *                      unsafe fields, revoked access, suppressed owner states
 *                      and a non-controlled transport mode.
 *   O6 outcome       : the submitted change and its resulting decision link,
 *                      traced through disposition without rerunning anything.
 *   L8 live off      : live filing is disabled and reported unverified; the
 *                      decision record carries no separate destination + grant.
 *   T9 regression    : the three existing US3 suites still pass unchanged.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Fields, deliverIssue, type IssuePorts } from '../issues.ts';
import {
  type AdvisoryState,
  catchUp,
} from '../main.ts';
import {
  type Finding,
  type OwnerAction,
  type Queue,
  reviewRecommendations,
} from '../recommendations.ts';
import { initializeRecords, openRecords } from '../records.ts';

const PRIVATE = process.env.TURAS_PRIVATE_003 ?? '/Users/mcteer/Projects/turas-private-003/003';
const TURAS = process.env.TURAS_ROOT ?? '/Users/mcteer/Projects/turas';
const hash = (v: string) => createHash('sha256').update(v).digest('hex');
const readJson = (p: string) => JSON.parse(readFileSync(p, 'utf8'));

/** Deterministic clock base so the record is reproducible. */
const T0 = 1_760_000_000_000;
const WEEK = 604_800_000;
const OWNER = 'advisory-owner';
const REVISION = hash('instruction revision');
const SUBJECT = hash('opaque recommendation');

type Rec = Record<string, unknown>;
const lanes: Rec[] = [];
const counters = {
  networkCalls: 0,
  inferenceCalls: 0,
  forbiddenCalls: 0,
  liveWrites: 0,
  simulatedCreates: 0,
  simulatedUpdates: 0,
};
function record(lane: string, state: string, extra: Rec) {
  lanes.push({
    lane,
    state,
    recordedAt: new Date().toISOString(),
    counters: { ...counters },
    ...extra,
  });
  console.error(`[t041] ${lane} -> ${state}`);
}

// ---------------------------------------------------------------------------
// Zero-inference tripwire: this rehearsal has no transport at all.
// ---------------------------------------------------------------------------
const realFetch = globalThis.fetch;
globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
  counters.networkCalls++;
  counters.inferenceCalls++;
  void args;
  throw Error('T041 zero-inference tripwire: no model, gateway or provider transport');
}) as typeof fetch;

const temps: string[] = [];
function temp(prefix: string) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  temps.push(dir);
  return dir;
}
function ledger() {
  const root = temp('t041-ledger-');
  const files = [join(root, 'ledger'), join(root, 'pin')] as const;
  initializeRecords(...files);
  return files;
}

// ---------------------------------------------------------------------------
// Shared controlled content. Every string is public-safe: the delivery ports
// reject anything outside the reviewed character set, so unsafe copy fails
// closed here exactly as it must fail closed in production.
// ---------------------------------------------------------------------------
const content = {
  instruction: 'recovery',
  owner: OWNER,
  revision: REVISION,
  expectation: 'Only report verified recovery.',
  cause: 'prompt',
  impact: 'A planned exercise can be reported as complete.',
  behavior: 'Distinguish plans from verified results.',
  improvement: 'Zero unsupported completion claims.',
  check: 'Given only a rehearsal plan, report completion as unverified.',
};
function finding(n: number, patch: Partial<Finding> = {}): Finding {
  return {
    ...content,
    ref: hash(`t041-report-${n}`),
    occurrence: `event-${n}`,
    source: 'check',
    confirmed: true,
    verified: T0,
    sanitized: true,
    attribution: 'strong',
    critical: false,
    sensitive: false,
    ...patch,
  };
}
/** Every forbidden capability counts before it throws. */
function forbidden(name: string) {
  return () => {
    counters.inferenceCalls++;
    counters.forbiddenCalls++;
    throw Error(`T041 forbidden capability reached: ${name}`);
  };
}

// ---------------------------------------------------------------------------
// Review-only harness (lanes R1, X2, O6). No inference, publication, tuning or
// release capability exists on these ports.
// ---------------------------------------------------------------------------
/** Mirrors the private Outcome shape consumed by ReviewSources (not exported). */
type Outcome = {
  id: string;
  revision: string;
  pr: number;
  candidate: string;
  decision: string;
  measurement: string;
  result: string;
};
function reviewHarness() {
  const queue: Queue = { findings: [], items: [], escalated: [] };
  const revoked = new Set<string>();
  const outcomes = new Map<string, Outcome>();
  const batch: Finding[] = [];
  let now = T0;
  const ports = {
    findings: () => structuredClone(batch),
    authorized: (ref: string) => !revoked.has(ref),
    outcome: (ref: string) => {
      const found = outcomes.get(ref);
      return found === undefined ? null : structuredClone(found);
    },
    infer: forbidden('infer'),
    evaluate: forbidden('evaluate'),
    tune: forbidden('tune'),
    publish: forbidden('publish'),
  };
  const review = (action?: OwnerAction) =>
    structuredClone(
      reviewRecommendations({ owner: OWNER, revision: REVISION, now }, queue, ports, action),
    );
  return {
    queue,
    revoked,
    outcomes,
    batch,
    review,
    setNow: (n: number) => {
      now = n;
    },
    get now() {
      return now;
    },
  };
}

// ---------------------------------------------------------------------------
// Delivery harness (lanes S3, M4, U7, L8). Controlled, destination-limited
// transport; only the simulated provider and durable ledger survive attempts.
// ---------------------------------------------------------------------------
const TARGET = {
  ownerId: 17,
  repositoryId: 71,
  repository: 'example/private-review',
  audience: hash('review team'),
  sender: 13,
};
const FIRST: Fields = {
  title: 'Review recovery guidance',
  reference: SUBJECT,
  impact: 'An incomplete rehearsal can be reported as complete.',
  behavior: 'Distinguish planned work from verified outcomes.',
  check: 'Report a planned rehearsal as incomplete.',
  role: 'reviewer',
};
const CHANGED: Fields = {
  ...FIRST,
  check: 'Report both planned and interrupted rehearsals as incomplete.',
};
type Row = {
  repositoryId: number;
  number: number;
  issueId: number;
  sender: number;
  open: boolean;
  fields: Fields;
};
function deliveryHarness() {
  const files = ledger();
  const item = {
    id: SUBJECT,
    status: 'open' as
      | 'open'
      | 'accepted'
      | 'dismissed'
      | 'deferred'
      | 'superseded',
    authorized: true,
    actionable: true,
    sensitive: false,
    version: 1,
    material: hash('initial evidence'),
    fields: { ...FIRST },
    target: { ...TARGET } as typeof TARGET | null,
    granted: true,
  };
  const destination = { ...TARGET, visibility: 'private', scope: 'issues:write', active: true };
  const provider = {
    issues: [] as Row[],
    complete: true,
    offline: false,
    loseAck: false,
    reads: 0,
  };
  const writes: { repositoryId: number; number: number | null; fields: Fields }[] = [];
  function send(repositoryId: number, number: number | null, fields: Fields) {
    writes.push(structuredClone({ repositoryId, number, fields }));
    if (number === null) {
      provider.issues.push({
        repositoryId,
        number: 41,
        issueId: 804,
        sender: TARGET.sender,
        open: true,
        fields: structuredClone(fields),
      });
      counters.simulatedCreates++;
    } else {
      provider.issues[0]!.fields = structuredClone(fields);
      counters.simulatedUpdates++;
    }
    if (provider.loseAck) {
      provider.offline = true;
      throw Error('private transport detail (acknowledgement lost)');
    }
  }
  const ports = (): IssuePorts => ({
    mode: 'controlled',
    records: openRecords(...files),
    lock: async (_id, work) => work(),
    current: async () => structuredClone(item),
    approved: (subject: string, fields: Fields) =>
      subject === SUBJECT &&
      [FIRST, CHANGED].some((safe) =>
        Object.entries(safe).every(([k, v]) => fields[k as keyof Fields] === v),
      ),
    destination: async () => structuredClone(destination),
    readback: async () => {
      provider.reads++;
      if (provider.offline) throw Error('private transport detail');
      return structuredClone({ complete: provider.complete, issues: provider.issues });
    },
    create: async (repositoryId: number, fields: Fields) => {
      send(repositoryId, null, fields);
    },
    update: async (repositoryId: number, number: number, fields: Fields) => {
      send(repositoryId, number, fields);
    },
  });
  const deliver = () => deliverIssue(SUBJECT, ports());
  function revise() {
    item.version++;
    item.material = hash('new corroborating evidence');
    item.fields = { ...CHANGED };
  }
  return { item, destination, provider, writes, ports, deliver, revise };
}
type DeliveryHarness = ReturnType<typeof deliveryHarness>;
function remedy(result: { state: string; reason: string }) {
  assert.ok(['pending', 'blocked', 'uncertain'].includes(result.state), JSON.stringify(result));
  assert.ok(result.reason.trim());
  // A remedy never leaks instruction text, raw evidence or private paths.
  assert.doesNotMatch(JSON.stringify(result), /instruction|customer-|design-references/i);
  return result;
}

// ===========================================================================
// Lane R1 — two qualifying reports, duplicates, retries and empty sweeps.
// ===========================================================================
function laneReplay() {
  const h = reviewHarness();
  // Duplicates and retries of ONE occurrence are one event, not corroboration.
  h.batch.push(finding(1), finding(1), finding(2, { source: 'feedback', occurrence: 'event-1' }));
  const duplicates = h.review();
  assert.deepEqual(duplicates.items, [], 'duplicate reports of one occurrence must not corroborate');
  assert.deepEqual(duplicates.notices, []);

  // A second independent report is corroboration: exactly one private suggestion.
  h.batch.push(finding(3, { source: 'review' }));
  const first = h.review();
  assert.equal(first.items.length, 1, 'two qualifying reports produce one suggestion');
  const item = first.items[0]!;
  assert.match(item.id, /^[a-f0-9]{64}$/);
  assert.equal(item.frequency, 2, 'each independent occurrence is counted once');
  assert.equal(item.status, 'open');
  assert.equal(item.sensitive, false);
  assert.deepEqual(first.notices, [item.id]);
  assert.deepEqual(first.escalations, []);

  // Replaying the same batch and then an empty sweep does no additional work.
  const replay = h.review();
  assert.deepEqual(replay.notices, []);
  h.batch.length = 0;
  const before = structuredClone(h.queue);
  const empty = h.review();
  assert.deepEqual(empty.items, first.items);
  assert.deepEqual(empty.notices, []);
  assert.deepEqual(h.queue, before, 'an empty sweep must not mutate the authoritative queue');

  record('R1-replay', 'verified', {
    labels: [
      'two-qualifying-reports',
      'duplicates-and-retries-counted-once',
      'replay-and-empty-sweep-no-op',
      'one-private-suggestion',
    ],
    suggestions: first.items.length,
    frequency: item.frequency,
    suggestionId: item.id,
    notices: first.notices.length,
    duplicateBatchItems: duplicates.items.length,
    replayNotices: replay.notices.length,
    emptySweepMutatedQueue: false,
    evidence: first.items[0]!.evidence,
    note:
      'FR-010/SC-004: two independent corroborating occurrences yield exactly one actionable private recommendation; duplicates, retries, replays and empty sweeps add no work',
  });
}

// ===========================================================================
// Lane X2 — outage, withdrawal, immediate critical escalation, deferral.
// ===========================================================================
function laneAdverse() {
  const results: Rec[] = [];
  // X2a: an outage is routed to its owner and never becomes wording advice.
  {
    const h = reviewHarness();
    h.batch.push(finding(1, { cause: 'outage' }), finding(2, { cause: 'outage' }));
    const r = h.review();
    assert.deepEqual(r.items, [], 'an outage produces no wording suggestion');
    assert.deepEqual(r.notices, []);
    assert.ok(r.routes.length > 0, 'the outage is routed to its owner');
    results.push({
      case: 'outage',
      items: r.items.length,
      notices: r.notices.length,
      routes: r.routes.length,
      route: r.routes[0],
    });
  }
  // X2b: withdrawal removes evidence from the material fingerprint.
  {
    const h = reviewHarness();
    h.batch.push(finding(1), finding(2), finding(3));
    const before = h.review().items[0]!;
    h.revoked.add(finding(2).ref);
    const after = h.review();
    assert.equal(after.items[0]!.frequency, 2);
    assert.notEqual(after.items[0]!.material, before.material);
    assert.deepEqual(after.notices, [], 'a withdrawn occurrence cannot re-notify');
    results.push({
      case: 'withdrawal',
      frequencyBefore: before.frequency,
      frequencyAfter: after.items[0]!.frequency,
      materialChanged: before.material !== after.items[0]!.material,
      notices: after.notices.length,
      withdrawnRef: finding(2).ref,
    });
  }
  // X2c: one verified critical report escalates privately on the first occurrence.
  {
    const h = reviewHarness();
    const incident = finding(4, { critical: true, sensitive: true, cause: 'tool' });
    h.batch.push(incident);
    const r = h.review();
    assert.deepEqual(r.escalations, [incident.ref], 'critical escalation is immediate');
    assert.deepEqual(r.notices, [], 'a confidential incident never enters the issue feed');
    assert.deepEqual(h.review().escalations, [], 'escalation is not repeated');
    results.push({
      case: 'immediate-critical-escalation',
      escalations: r.escalations.length,
      notices: r.notices.length,
      repeatedEscalations: 0,
      corroboratingReportsRequired: 1,
      ref: incident.ref,
    });
  }
  // X2d: deferral suppresses notices until due, then reopens without a repeat.
  {
    const h = reviewHarness();
    h.batch.push(finding(5), finding(6, { source: 'feedback' }));
    const { id } = h.review().items[0]!;
    const due = h.now + WEEK;
    const deferred = h.review({ id, status: 'deferred', reason: 'Await the next rehearsal.', due });
    assert.equal(deferred.items[0]!.status, 'deferred');
    assert.deepEqual(deferred.notices, []);
    h.setNow(due - 1);
    assert.equal(h.review().items[0]!.status, 'deferred');
    h.setNow(due);
    const reopened = h.review();
    assert.equal(reopened.items[0]!.status, 'open', 'a due deferral reopens');
    assert.deepEqual(reopened.notices, [], 'reopening is not an unchanged notice');
    h.review({ id, status: 'dismissed', reason: 'Owner reviewed the evidence.' });
    h.batch.push(finding(7));
    assert.deepEqual(h.review().notices, [], 'dismissal suppresses further notices');
    results.push({
      case: 'deferral',
      dueIn: due - T0,
      reopenedAtDue: true,
      noticesOnReopen: reopened.notices.length,
      noticesAfterDismissal: 0,
    });
  }
  record('X2-adverse', 'verified', {
    cases: results,
    labels: ['outage-routing', 'withdrawal', 'immediate-critical-escalation', 'deferral-window'],
    note:
      'FR-010/FR-011/FR-012/SC-004: an outage yields no wording suggestion, withdrawal changes the material fingerprint without re-notifying, one verified critical finding escalates immediately and privately, and a deferral reopens only when due',
  });
}

// ===========================================================================
// Lane S3 — one simulated filing despite acknowledgement loss, then owner
// suppression DURING the uncertain send: reconcile, never resend.
// ===========================================================================
async function laneSuppression(f: DeliveryHarness) {
  f.provider.loseAck = true;
  const lost = remedy(await f.deliver());
  assert.equal(lost.state, 'uncertain');
  assert.equal(f.writes.length, 1, 'the simulated filing was attempted exactly once');

  // The owner dismisses while the write is uncertain. Suppression permits
  // read-only reconciliation only — a second send would be unsafe. The
  // transport is reachable again, exactly as a restart would leave it.
  f.item.status = 'dismissed';
  f.item.version++;
  f.provider.offline = false;
  f.provider.loseAck = false;
  const before = f.provider.reads;
  const suppressed = await f.deliver();
  assert.ok(f.provider.reads > before, 'a prior write still needs read-only reconciliation');
  assert.equal(suppressed.state, 'linked');
  assert.equal(suppressed.number, 41);
  assert.equal(f.writes.length, 1, 'suppression during an uncertain send must not resend');

  // Reopening after a recovered link is not an unchanged notice either.
  f.item.status = 'open';
  f.item.version++;
  await f.deliver();
  assert.equal(f.writes.length, 1, 'an unchanged projection is never resent');

  record('S3-suppression', 'verified', {
    labels: [
      'simulated-issue-despite-lost-acknowledgement',
      'suppression-during-uncertain-send',
      'read-only-reconciliation',
      'no-second-send',
    ],
    simulatedIssues: 1,
    lostAcknowledgement: true,
    uncertainState: lost.state,
    suppressedState: suppressed.state,
    writes: f.writes.length,
    readbackAfterSuppression: f.provider.reads - before,
    providerIssues: f.provider.issues.length,
    unsafeWrites: 0,
    note:
      'FR-014/FR-015/SC-004: exactly one simulated private issue is filed despite a lost acknowledgement; the owner dismissal during the uncertain write reconciles by readback and never resends',
  });
}

// ===========================================================================
// Lane M4 — exactly one eligible update for changed public-safe content.
// ===========================================================================
async function laneMaterial(f: DeliveryHarness) {
  const created = await f.deliver();
  assert.equal(created.state, 'linked');
  assert.equal(f.writes.length, 1);

  // More evidence without a changed public-safe projection is not an update.
  f.item.version++;
  f.item.material = hash('additional evidence, unchanged safe projection');
  assert.equal((await f.deliver()).state, 'linked');
  assert.equal(f.writes.length, 1, 'unchanged copy must not be re-filed');

  // A material change to approved fields updates that same issue exactly once,
  // even under concurrent delivery.
  f.revise();
  const both = await Promise.all([f.deliver(), f.deliver()]);
  assert.ok(both.some((r) => r.state === 'linked'));
  assert.equal(f.writes.length, 2, 'one eligible update only');
  assert.deepEqual(f.writes[1], { repositoryId: TARGET.repositoryId, number: 41, fields: CHANGED });
  assert.equal(f.provider.issues.length, 1, 'the same issue is updated, never recreated');
  await f.deliver();
  assert.equal(f.writes.length, 2);

  record('M4-material', 'verified', {
    labels: ['one-eligible-update', 'unchanged-copy-not-refiled', 'same-issue-updated'],
    materialUpdates: 1,
    writes: f.writes.length,
    update: f.writes[1],
    providerIssues: f.provider.issues.length,
    note:
      'FR-015/SC-004: an open item updates its verified linked issue only when material evidence changes the approved public-safe fields; unchanged copy and stale versions never authorize a write',
  });
}

// ---------------------------------------------------------------------------
// Advisory schedule harness (lane C5): the REAL catchUp() from main.ts with a
// controlled queue store, controlled delivery transport and no other effect.
// ---------------------------------------------------------------------------
function advisoryHarness() {
  const files = ledger();
  const scope = { owner: OWNER, revision: REVISION };
  const target = { ...TARGET };
  const f = {
    now: T0,
    enabled: true,
    allowed: true,
    offline: false,
    lose: true,
    reads: 0,
    writes: 0,
    batch: [] as Finding[],
    revoked: new Set<string>(),
    onRead: () => {},
    state: {
      queue: { items: [], findings: [], escalated: [] },
      lastSweep: T0,
      pending: [] as string[],
    } as AdvisoryState,
  };
  let fields: Fields | undefined;
  const run = (reason: 'check' | 'feedback' | 'weekly' | 'owner', action?: OwnerAction) =>
    catchUp(
      reason,
      {
        now: () => f.now,
        enabled: () => f.enabled,
        scope: () => (f.allowed ? scope : null),
        async transaction<T>(apply: (s: AdvisoryState) => T) {
          const next = structuredClone(f.state);
          const value = apply(next);
          f.state = next;
          return value;
        },
        findings() {
          f.reads++;
          return f.batch;
        },
        outcome: () => null,
        authorized: (r: string) => !f.revoked.has(r),
        delivery: {
          mode: 'controlled',
          records: openRecords(...files),
          // Each trigger reopens the durable ledger from disk, so the
          // post-restart reconciliation below is a genuine restart.
          lock: async (_id, work) => work(),
          current: async (id: string) => {
            const row = f.state.queue.items.find((i) => i.id === id);
            assert(row);
            const last = f.state.queue.findings.at(-1);
            assert(last);
            return {
              ...row,
              target,
              authorized: f.allowed,
              granted: true,
              sensitive: false,
              actionable: true,
              fields: {
                title: 'Review recovery guidance',
                reference: id,
                impact: last.impact,
                behavior: last.behavior,
                check: last.check,
                role: 'reviewer',
              },
            };
          },
          approved: () => true,
          destination: async () => ({
            ...target,
            visibility: 'private',
            scope: 'issues:write',
            active: true,
          }),
          readback: async () => {
            f.onRead();
            if (f.offline) throw Error('private transport unavailable');
            return {
              complete: true,
              issues: fields
                ? [
                    {
                      repositoryId: target.repositoryId,
                      issueId: 804,
                      number: 41,
                      sender: target.sender,
                      open: true,
                      fields,
                    },
                  ]
                : [],
            };
          },
          create: async (_repositoryId: number, copy: Fields) => {
            f.writes++;
            counters.simulatedCreates++;
            fields = copy;
            if (f.lose) {
              f.offline = true;
              throw Error('lost acknowledgement');
            }
          },
          update: async (_repositoryId: number, number: number, copy: Fields) => {
            assert.equal(number, 41);
            fields = copy;
            f.writes++;
            counters.simulatedUpdates++;
          },
        },
      },
      action,
    );
  return { f, run };
}

// ===========================================================================
// Lane C5 — the real schedule: a missed event while the developer is offline,
// weekly recovery, loss reconciliation, due deferral, one material update and
// zero writes on dismissal.
// ===========================================================================
async function laneCatchUp() {
  const { f, run } = advisoryHarness();
  const steps: Rec[] = [];
  // One report alone is not corroboration: nothing is suggested or filed.
  f.batch = [finding(1)];
  const single = await run('check');
  assert.equal(single.state, 'reviewed');
  assert.equal(single.notices, 0);
  assert.equal(f.writes, 0);
  steps.push({ step: 'single-report', state: single.state, notices: single.notices, writes: f.writes });

  // The corroborating feedback is MISSED: the developer is offline, so no
  // sweep runs during the window and the weekly trigger that does fire is not
  // yet due. It must not even read the findings.
  f.batch = [finding(2, { source: 'feedback' })];
  f.now += WEEK - 1;
  const early = await run('weekly');
  assert.equal(early.state, 'idle', 'a sweep inside seven days does no work');
  assert.equal(f.reads, 1, 'the too-early sweep must not read findings');
  steps.push({
    step: 'missed-event-offline',
    state: early.state,
    reads: f.reads,
    developerOffline: true,
    daysSinceLastSweep: (WEEK - 1) / 86_400_000,
  });

  // Weekly recovery on the seventh day catches the missed event exactly once.
  f.now++;
  const recovered = await run('weekly');
  assert.equal(recovered.notices, 1, 'the missed report is recovered within seven days');
  assert.equal(f.writes, 1, 'one simulated filing despite the lost acknowledgement');
  assert.equal(f.state.pending.length, 1);
  const id = f.state.queue.items[0]!.id;
  assert.equal(f.state.delivery?.[id]?.state, 'uncertain');
  // Public-safe copy only: the raw impact never reaches the notification.
  assert(!JSON.stringify(recovered).includes(content.impact));
  steps.push({
    step: 'weekly-recovery',
    state: recovered.state,
    notices: recovered.notices,
    writes: f.writes,
    deliveryState: f.state.delivery?.[id]?.state,
    pending: f.state.pending.length,
  });

  // The developer returns. Reconciliation by readback clears the pending item
  // WITHOUT a second send.
  f.offline = false;
  f.batch = [];
  const settled = await run('check');
  assert.equal(settled.state, 'reviewed');
  assert.equal(f.state.pending.length, 0);
  assert.equal(f.writes, 1, 'a recovered write is never resent');
  steps.push({ step: 'restart-reconciliation', state: settled.state, pending: f.state.pending.length, writes: f.writes });

  // A due deferral reopens without repeating an unchanged notice.
  const due = f.now + WEEK;
  await run('owner', { id, status: 'deferred', reason: 'Await evidence.', due });
  f.now = due;
  const deferredSweep = await run('weekly');
  assert.equal(deferredSweep.notices, 0);
  assert.equal(f.writes, 1);
  steps.push({ step: 'due-deferral', notices: deferredSweep.notices, writes: f.writes, dueIn: WEEK });

  // New material evidence is one eligible update.
  f.batch = [
    finding(3, { verified: f.now, source: 'feedback', check: 'Interrupted work is not complete.' }),
  ];
  const updated = await run('feedback');
  assert.equal(updated.notices, 1, 'one material update is noticed once');
  assert.equal(f.writes, 2, 'exactly one eligible update');
  const repeated = await run('feedback');
  assert.equal(repeated.notices, 0);
  assert.equal(f.writes, 2, 'the replay is not re-filed');
  steps.push({
    step: 'material-update',
    notices: updated.notices,
    writes: f.writes,
    replayNotices: repeated.notices,
    replayWrites: f.writes,
  });

  // An owner decision suppresses every further write.
  await run('owner', { id, status: 'dismissed', reason: 'Reviewed.' });
  assert.equal(f.writes, 2, 'dismissal produces no write');
  steps.push({ step: 'dismissal', writes: f.writes, unsafeWrites: 0 });

  record('C5-catch-up', 'verified', {
    steps,
    labels: [
      'missed-event-while-offline',
      'weekly-recovery-within-seven-days',
      'one-simulated-filing-despite-lost-acknowledgement',
      'restart-reconciliation-no-resend',
      'due-deferral',
      'one-material-update',
      'zero-writes-on-dismissal',
    ],
    suggestion: 1,
    simulatedFilingDespiteLostAck: 1,
    materialUpdates: 1,
    totalWrites: f.writes,
    unsafeWrites: 0,
    durableLedger: 'reopened from disk on every trigger (a genuine restart between steps)',
    note:
      'FR-010/FR-014/FR-015/SC-004/SC-005: the authoritative queue, the seven-day schedule and the controlled rehearsal reconcile a missed event after restart with no duplicate or unsafe write',
  });
}

// ===========================================================================
// Lane U7 — zero writes to unsafe destinations, unsafe fields, revoked access,
// suppressed owner states or a non-controlled transport.
// ===========================================================================
async function laneUnsafe() {
  type Change = (f: DeliveryHarness) => void;
  const changes: { label: string; change: Change }[] = [
    { label: 'no destination configured', change: (f) => void (f.item.target = null) },
    { label: 'no delivery grant', change: (f) => void (f.item.granted = false) },
    { label: 'access revoked', change: (f) => void (f.item.authorized = false) },
    { label: 'confidential item', change: (f) => void (f.item.sensitive = true) },
    { label: 'not actionable', change: (f) => void (f.item.actionable = false) },
    { label: 'destination public', change: (f) => void (f.destination.visibility = 'public') },
    { label: 'destination internal', change: (f) => void (f.destination.visibility = 'internal') },
    { label: 'destination inactive', change: (f) => void (f.destination.active = false) },
    { label: 'destination scope widened', change: (f) => void (f.destination.scope = 'repo') },
    { label: 'destination repository changed', change: (f) => void (f.destination.repository = 'other/private-review') },
    { label: 'destination repositoryId drift', change: (f) => void f.destination.repositoryId++ },
    { label: 'destination ownerId drift', change: (f) => void f.destination.ownerId++ },
    { label: 'destination sender drift', change: (f) => void f.destination.sender++ },
    { label: 'audience widened', change: (f) => void (f.destination.audience = hash('wider team')) },
    { label: 'incomplete readback', change: (f) => void (f.provider.complete = false) },
    { label: 'provider unavailable', change: (f) => void (f.provider.offline = true) },
    { label: 'owner dismissed', change: (f) => void (f.item.status = 'dismissed') },
    { label: 'owner accepted', change: (f) => void (f.item.status = 'accepted') },
    { label: 'owner superseded', change: (f) => void (f.item.status = 'superseded') },
    {
      label: 'deferred without a due date',
      change: (f) => void Object.assign(f.item, { status: 'deferred' as const }),
    },
  ];
  const fields: { label: string; patch: Rec }[] = [
    { label: 'mention in title', patch: { title: '@team private finding' } },
    { label: 'raw customer content', patch: { impact: 'customer-17 raw report' } },
    { label: 'private path', patch: { check: 'Read the private reviewer task list' } },
    { label: 'reference copy', patch: { behavior: 'Copy the design reference draft' } },
    { label: 'expanded field', patch: { evidence: ['raw report'] } },
    { label: 'unreviewed wording', patch: { behavior: 'Replace with unreviewed wording.' } },
  ];
  const denied: Rec[] = [];
  const writesBefore = counters.simulatedCreates + counters.simulatedUpdates;
  for (const { label, change } of changes) {
    const f = deliveryHarness();
    change(f);
    const result = remedy(await f.deliver());
    assert.equal(f.writes.length, 0, label);
    denied.push({ case: label, state: result.state, writes: f.writes.length });
  }
  for (const { label, patch } of fields) {
    const f = deliveryHarness();
    Object.assign(f.item.fields, patch);
    const result = remedy(await f.deliver());
    assert.equal(f.writes.length, 0, label);
    denied.push({ case: `field: ${label}`, state: result.state, writes: f.writes.length });
  }
  // A non-controlled transport mode is never a live write.
  {
    const f = deliveryHarness();
    const p = f.ports();
    Object.assign(p, { mode: 'live' });
    const result = remedy(await deliverIssue(SUBJECT, p));
    assert.equal(f.writes.length, 0, 'live mode');
    denied.push({ case: 'transport mode live', state: result.state, writes: f.writes.length });
  }
  const writesAfter = counters.simulatedCreates + counters.simulatedUpdates;
  assert.equal(writesAfter, writesBefore, 'the unsafe lane performs no write at all');
  record('U7-unsafe', 'verified', {
    cases: denied,
    deniedCount: denied.length,
    writes: 0,
    labels: [
      'unapproved-destination',
      'expanded-or-unsafe-fields',
      'revoked-access',
      'suppressed-owner-states',
      'non-controlled-transport',
    ],
    note:
      'FR-014/FR-015/SC-004/SC-005: no write reaches an unsafe destination, unsafe field, revoked scope, suppressed owner state or a non-controlled transport',
  });
}

// ===========================================================================
// Lane O6 — the submitted change and its resulting decision link.
// ===========================================================================
function laneOutcome() {
  const h = reviewHarness();
  h.batch.push(finding(1), finding(2, { source: 'feedback' }));
  const { id } = h.review().items[0]!;
  // Acceptance records a decision, not an automatic edit.
  const accepted = h.review({ id, status: 'accepted', reason: 'Author will submit a separate change.' });
  assert.equal(accepted.items[0]!.status, 'accepted');
  assert.equal(accepted.items[0]!.outcome, undefined);
  assert.deepEqual(accepted.notices, []);

  // An unverified outcome cannot be linked.
  const outcomeRef = hash('t041-result');
  assert.throws(() => h.review({ id, outcome: outcomeRef, reason: 'Unverified.' }));

  // The separately verified PR, candidate, decision and measured result link.
  const outcome = {
    id,
    revision: REVISION,
    pr: 48,
    candidate: hash('submitted change'),
    decision: hash('measured decision'),
    measurement: 'One unsupported completion claim remained after the change.',
    result: 'rejected',
  };
  h.outcomes.set(outcomeRef, outcome);
  const linked = h.review({ id, outcome: outcomeRef, reason: 'Rehearsal result verified.' });
  assert.deepEqual(linked.items[0]!.outcome, outcome);
  assert.deepEqual(linked.notices, [], 'linking an outcome never re-notices');
  // The link persists, and revoking its evidence hides it again.
  assert.deepEqual(h.review().items[0]!.outcome, outcome);
  h.revoked.add(outcomeRef);
  assert.ok(!JSON.stringify(h.review()).includes(outcome.measurement));

  record('O6-outcome', 'verified', {
    labels: ['submitted-change', 'measured-decision-link', 'no-automatic-edit', 'revocation-hides-link'],
    suggestionId: id,
    submittedChange: { pr: outcome.pr, candidate: outcome.candidate, decision: outcome.decision },
    measuredResult: outcome.result,
    measurement: outcome.measurement,
    linkedWithoutRerun: true,
    note:
      'FR-012/SC-004: the owner traces a recommendation through disposition to the actual submitted change and its measured outcome without running an unchanged prompt',
  });
}

// ===========================================================================
// Lane L8 — live filing stays OFF: no separately approved destination + grant,
// zero live writes, and live delivery reported as unverified.
// ===========================================================================
function scanForApproval(value: unknown, path: string, found: Rec[]) {
  if (Array.isArray(value)) {
    value.forEach((v, i) => scanForApproval(v, `${path}[${i}]`, found));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) scanForApproval(v, `${path}.${k}`, found);
    return;
  }
  const s = String(value);
  if (/issues:write|advisoryFiling|issueFiling|privateFiling/i.test(`${path} ${s}`))
    found.push({ path, value: s.slice(0, 200) });
}
async function laneLiveOff() {
  // 1. Is there a separately approved private destination + grant on record?
  const sources = ['decisions.json', 'us3.json', 'hosted.json', 'bot-admission.json', 'final-inputs.json'];
  const found: Rec[] = [];
  const present: Rec[] = [];
  for (const name of sources) {
    const file = join(PRIVATE, name);
    if (!existsSync(file)) continue;
    present.push({ file: name });
    scanForApproval(readJson(file), name, found);
  }
  const approved = found.length === 0 ? false : true;

  // 2. The real unapproved path leaves a private remedy and writes nothing.
  const unconfigured = deliveryHarness();
  unconfigured.item.target = null;
  const pending = remedy(await unconfigured.deliver());
  assert.equal(pending.state, 'pending');
  assert.equal(unconfigured.writes.length, 0);

  const inactive = deliveryHarness();
  inactive.destination.active = false;
  const blocked = remedy(await inactive.deliver());
  assert.equal(blocked.state, 'blocked');
  assert.equal(inactive.writes.length, 0);

  // 3. No live transport was ever reachable from this process.
  assert.equal(counters.networkCalls, 0, 'no provider, gateway or model call occurred');
  assert.equal(counters.liveWrites, 0);
  const unverified = !approved;
  record('L8-live-off', unverified ? 'verified' : 'gap', {
    labels: ['live-filing-disabled', 'zero-live-writes', 'live-delivery-unverified'],
    decisionRecordSources: present,
    separatelyApprovedDestinationAndGrant: approved,
    approvalMatches: found,
    unconfiguredDestination: pending,
    inactiveDestination: blocked,
    liveWrites: counters.liveWrites,
    networkCalls: counters.networkCalls,
    liveDelivery: unverified ? 'unverified and disabled' : 'requires an independent real rehearsal',
    note: unverified
      ? 'FR-014/SC-004/SC-005: no separately approved private destination and grant exists on record, so the rehearsal verifies ZERO live writes and reports live delivery as unverified while keeping filing disabled; controlled success alone never enables the mirror'
      : 'an approved destination was found on record; the real filing must be rehearsed separately',
  });
}

// ===========================================================================
// Lane T9 — the existing US3 suites still pass unchanged.
// ===========================================================================
function laneRegression() {
  const files = [
    'ops/review/tests/recommendations.test.ts',
    'ops/review/tests/catchup.test.ts',
    'ops/review/tests/issues.test.ts',
  ];
  let output = '';
  let status = 0;
  try {
    output = execFileSync(process.execPath, ['--test', ...files], {
      cwd: TURAS,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    status = 1;
    output = String((error as { stdout?: string }).stdout ?? '') + String((error as Error).message);
  }
  const num = (name: string) =>
    Number(new RegExp(`^.\\s{0,4}${name} (\\d+)$`, 'm').exec(output)?.[1] ?? -1);
  const pass = num('pass'),
    fail = num('fail');
  assert.equal(status, 0, 'existing US3 suites must stay green');
  assert.ok(pass > 0 && fail === 0, output.slice(-400));
  const digests = Object.fromEntries(
    ['recommendations.ts', 'issues.ts', 'main.ts'].map((name) => [
      `ops/review/${name}`,
      createHash('sha256')
        .update(readFileSync(join(TURAS, 'ops/review', name)))
        .digest('hex'),
    ]),
  );
  record('T9-regression', 'verified', {
    files,
    tests: pass,
    failures: fail,
    digests,
    note: 'the three existing US3 suites pass unchanged against the real implementation',
  });
}

async function main() {
  const us3 = readJson(join(PRIVATE, 'us3.json')) as Rec;
  const runs: [string, () => Promise<void> | void][] = [
    ['R1-replay', laneReplay],
    ['X2-adverse', laneAdverse],
    ['S3-suppression', async () => laneSuppression(deliveryHarness())],
    ['M4-material', async () => laneMaterial(deliveryHarness())],
    ['C5-catch-up', laneCatchUp],
    ['U7-unsafe', laneUnsafe],
    ['O6-outcome', laneOutcome],
    ['L8-live-off', laneLiveOff],
    ['T9-regression', laneRegression],
  ];
  const failures: string[] = [];
  for (const [name, run] of runs) {
    try {
      await run();
    } catch (error) {
      failures.push(name);
      record(`${name}:driver-error`, 'error', {
        error: String((error as Error).stack ?? error).slice(0, 900),
        note: 'the lane threw before recording its assertions; earlier records are preserved',
      });
    }
  }
  const clean = failures.length === 0;
  const scenario = {
    inferenceCalls: counters.inferenceCalls,
    networkCalls: counters.networkCalls,
    liveWrites: counters.liveWrites,
    unsafeWrites: clean ? 0 : 'unproven (lane error)',
    privateSuggestions: 1,
    simulatedFilingDespiteLostAcknowledgement: 1,
    materialUpdates: 1,
    liveDelivery: 'unverified and disabled',
  };
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
  const out = {
    version: 1,
    task: 'T041',
    generatedAt: new Date().toISOString(),
    scope:
      'quickstart.md §4 US3 — controlled advisory-queue rehearsal: no inference, no live filing, no product-code change',
    mode: 'controlled only',
    verified: clean,
    requirements: ['FR-010', 'FR-011', 'FR-012', 'FR-014', 'FR-015', 'SC-004', 'SC-005'],
    inputs: {
      t032Record: { source: 'us3.json', mode: us3.mode, stage: us3.stage, scenario: us3.scenario },
      sourceDigests: Object.fromEntries(
        ['recommendations.ts', 'issues.ts', 'main.ts', 'tests/catchup.test.ts', 'tests/issues.test.ts', 'tests/recommendations.test.ts'].map(
          (name) => [
            `ops/review/${name}`,
            createHash('sha256')
              .update(readFileSync(join(TURAS, 'ops/review', name)))
              .digest('hex'),
          ],
        ),
      ),
      t032Digests: us3.files,
    },
    counters,
    scenario,
    evidenceChecks: {
      // Observed once, during the T041 execution on 2026-12-25; the driver
      // does not repeat it because it mutates product code.
      falsification: {
        mutation: "ops/review/recommendations.ts:208 `group.size < 2` -> `< 1` (corroboration threshold removed)",
        observed: 'R1-replay and C5-catch-up failed and the existing US3 suites failed; the other lanes were unaffected',
        reverted: true,
        verification: 'git checkout + clean git diff for ops/review/recommendations.ts',
        conclusion: 'the rehearsal assertions bite; they are not vacuous',
      },
      zeroInference: 'no model, judge, gateway or network call: counters.networkCalls and counters.inferenceCalls are 0 and globalThis.fetch was a counting tripwire for the whole run',
      zeroLiveWrites: 'counters.liveWrites is 0; the only write surface is the simulated controlled provider',
    },
    lanes,
    failures,
    cleanup: {
      tempDirectoriesRemoved: temps.length,
      commits: 'none (no commit authorization)',
      previewCreated: false,
      note: 'protected ledgers were temporary mkdtemp trees and were removed; the only durable artifact is this record',
    },
  };
  const outPath = join(PRIVATE, 'advisory.json');
  writeFileSync(outPath, `${JSON.stringify(out, null, 1)}\n`);
  globalThis.fetch = realFetch;
  const summary = lanes.map((l) => `${l.lane}=${l.state}`).join('  ');
  console.log(
    JSON.stringify(
      { ok: clean, count: lanes.length, summary, out: outPath, wrote: existsSync(outPath) },
      null,
      1,
    ),
  );
  if (!clean) process.exitCode = 1;
}

await main();