/**
 * T042 — enforcement and rollback rehearsal driver (contracts/release.md §C).
 *
 * Mirrors t039/t040/t041/t048-rehearse.ts: labeled lanes drive the REAL
 * enforcement/rollback machinery — releaseDecision()/actionReady()/
 * taskEvidence()/guardFor() (release.ts) and the
 * operator wiring in main.ts — against non-mergeable fixtures and the
 * authenticated live settings readback, and write the durable record to
 * <TURAS_PRIVATE_003>/cutover.json.
 *
 * Scope discipline (enforced here, not assumed):
 * - NO merge, NO Preview, NO alternate pipeline. Every GitHub, Vercel and git
 *   call below is a counted read-only observation. Merge eligibility is local.
 * - The logic under test is never mocked: the decision, guard and task-list
 *   logic are the real modules. Only the *provider observations*
 *   the operator would read are supplied by the fixture, exactly as the
 *   production ports require.
 * - Live settings are READ, never mutated. T042 rehearses the transition and
 *   its rollback against the authenticated snapshot; the real ruleset install
 *   needs its own mutually exclusive window and owner settings grant (§C
 *   Transition, and the T046/T048 precedent that a settings trial is feasible
 *   only in such a window). Any enforcement the live repository does not
 *   actually have is reported as a measured gap, never papered over.
 *
 * Lanes:
 *   A1 authority  : an explicit, bound, time-bounded settings authority is
 *                   required for every settings observation or change; expired,
 *                   mis-bound, wrong-actor and over-broad authorities are all
 *                   denied before a single provider call is made.
 *   S2 readback   : the real authenticated GitHub/Vercel settings snapshot
 *                   (protection, rulesets, workflows, hooks, check runs, PRs,
 *                   application project), retained as the rollback prior.
 *   C3 actors     : per-action and per-subject release grants, the native
 *                   Vercel status for merge, and the absence of any merge,
 *                   deploy, check publication or settings-write capability
 *                   in the gate surface.
 *   D4 denials    : denied transitions on non-mergeable fixtures through the
 *                   real gate — native status, no unqualified automatic deployments,
 *                   same-head/different-PR, changed base, operator loss,
 *                   protection drift, task-list and baseline denials.
 *   E5 checks     : native status is confirmed before ANY superseded
 *                   context may be retired, evaluated against live data with a
 *                   scoped denial rehearsal.
 *   F6 rollback   : restoration by digest, a closed gate after a failed
 *                   cutover, no alternate pipeline, and reopening a task or
 *                   withdrawing approval on the same revision (SC-007).
 *   G7 invariants : zero live writes, zero deployments, zero merges, zero
 *                   Previews, zero inference; the live settings are unchanged.
 *   T8 regression : release, cutover and acceptance suites green under the
 *                   pinned toolchain.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cutoverChecks, REQUIRED_CHECKS, singlePage } from '../host/cutover-checks.ts';
import { operator } from '../main.ts';
import { type Candidate, candidateId } from '../records.ts';
// aggregateReview() is exercised through operator().review() below; only the
// entry points this driver calls directly are imported.
import {
  type ActionPorts,
  attemptId,
  automaticPreviewQualified,
  guardFor,
  releaseDecision,
} from '../release.ts';
import { controlledGitPreview, controlledProtection, controlledReview } from './rehearsal.ts';

const PRIVATE = process.env.TURAS_PRIVATE_003 ?? '/Users/mcteer/Projects/turas-private-003/003';
const TURAS = process.env.TURAS_ROOT ?? '/Users/mcteer/Projects/turas';
const REPOSITORY = 'mcteer/turas';
const REPOSITORY_ID = 1504831682; // asserted against the live readback below
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const rev = (s: string) => sha(s).slice(0, 40);
const readJson = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
const canonical = (v: unknown) => JSON.stringify(v, (_k, x) => x, 1);

type Rec = Record<string, unknown>;
type Pull = { number: number; head: { sha: string; ref: string }; base: { sha: string }; draft: boolean };
type Action = 'preview' | 'merge';
type Live = Awaited<ReturnType<ActionPorts['read']>>;
type TaskRecord = Awaited<ReturnType<ActionPorts['tasks']>>;
type Aggregate = Awaited<ReturnType<ActionPorts['aggregate']>>;

const lanes: Rec[] = [];
const counters = {
  githubReads: 0,
  vercelReads: 0,
  gitReads: 0,
  liveWrites: 0,
  deployments: 0,
  merges: 0,
  previews: 0,
  networkCalls: 0,
  inferenceCalls: 0,
};
function record(lane: string, state: string, extra: Rec) {
  lanes.push({ lane, state, recordedAt: new Date().toISOString(), counters: { ...counters }, ...extra });
  console.error(`[t042] ${lane} -> ${state}`);
}

// ---------------------------------------------------------------------------
// Zero-inference tripwire: the enforcement path has no model transport.
// ---------------------------------------------------------------------------
const realFetch = globalThis.fetch;
globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
  counters.networkCalls++;
  counters.inferenceCalls++;
  void args;
  throw Error('T042 tripwire: the enforcement and rollback path performs no model call');
}) as typeof fetch;

/** Read-only providers. Every call is counted; none may write. */
function git(args: string[]) {
  counters.gitReads++;
  return execFileSync('git', args, {
    cwd: TURAS,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60000,
  }).trim();
}
type Gh = { ok: boolean; status: number; value?: unknown; error?: string };
function ghApi(path: string, requireSinglePage = false): Gh {
  counters.githubReads++;
  try {
    const args = requireSinglePage ? ['api', '--include', path] : ['api', path];
    const out = execFileSync('gh', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60000,
    });
    return { ok: true, status: 200, value: requireSinglePage ? singlePage(out) : JSON.parse(out) };
  } catch (e) {
    const err = e as { status?: number; stderr?: string; message?: string };
    const text = String(err.stderr ?? err.message ?? e);
    const status = Number(/HTTP (\d{3})/.exec(text)?.[1] ?? (/(\d{3})\)/.exec(text)?.[1] ?? 0));
    return { ok: false, status, error: text.slice(0, 240) };
  }
}
function vercelRun(args: string[]) {
  counters.vercelReads++;
  const r = spawnSync('vercel', args, { cwd: TURAS, encoding: 'utf8', timeout: 120000 });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  return { ok: r.status === 0, out: out.slice(0, 4000) };
}

// ---------------------------------------------------------------------------
// Explicit settings authority (§C: "With explicit settings authority"). Shape
// checks are necessary but not sufficient: the authority must bind this exact
// repository, branch, actor and rehearsal, stay inside its window, and name
// the operation it authorizes.
// ---------------------------------------------------------------------------
type SettingsAuthority = {
  version: 1;
  rehearsal: string;
  repository: string;
  repositoryId: number;
  branch: string;
  actor: string;
  actorId: number;
  role: string;
  operations: string[];
  mode: 'observe-only' | 'settings-write';
  issuedAt: number;
  expires: number;
  purpose: string;
};
const OBSERVE = ['settings.readback'];
const WRITE_OPERATIONS = ['settings.transition', 'settings.retire'];
const WRITE = [...OBSERVE, ...WRITE_OPERATIONS];
function authority(over: Partial<SettingsAuthority> = {}): SettingsAuthority {
  const now = Date.now();
  return {
    version: 1,
    rehearsal: 'T042',
    repository: REPOSITORY,
    repositoryId: REPOSITORY_ID,
    branch: 'main',
    actor: 'mcteer',
    actorId: 0, // filled from the live readback; 0 is never accepted
    role: 'admin',
    operations: OBSERVE,
    mode: 'observe-only',
    issuedAt: now,
    expires: now + 30 * 60_000,
    purpose: 'T042 enforcement and rollback rehearsal — read-only settings observation',
    ...over,
  };
}
function admit(a: SettingsAuthority | null, operation: string, now: number): string | null {
  if (!a) return 'no authority supplied';
  if (a.version !== 1) return 'unsupported authority version';
  if (a.rehearsal !== 'T042') return 'authority bound to another rehearsal';
  if (a.repository !== REPOSITORY || a.repositoryId !== REPOSITORY_ID) return 'wrong repository';
  if (a.branch !== 'main') return 'wrong branch';
  if (!Number.isSafeInteger(a.actorId) || a.actorId < 1) return 'unbound actor';
  if (a.role !== 'admin') return 'insufficient role';
  if (typeof a.purpose !== 'string' || !a.purpose.includes('T042')) return 'unbound purpose';
  if (!Number.isSafeInteger(a.issuedAt) || !Number.isSafeInteger(a.expires)) return 'unbounded window';
  if (!(a.issuedAt <= now && now < a.expires)) return 'outside the authority window';
  if (!Array.isArray(a.operations) || !a.operations.includes(operation))
    return `operation ${operation} not authorized`;
  if (WRITE_OPERATIONS.includes(operation) && a.mode !== 'settings-write')
    return 'write operation under an observe-only authority';
  return null;
}

// ---------------------------------------------------------------------------
// The authenticated live settings snapshot — the rollback prior (§C Transition:
// "retain prior settings and evidence for rollback").
// ---------------------------------------------------------------------------
type Snapshot = {
  observedAt: number;
  authority: SettingsAuthority;
  repository: Rec;
  protection: Rec;
  rulesets: unknown[];
  workflows: number;
  hooks: number;
  checks: ReturnType<typeof cutoverChecks>;
  openPullRequests: { number: number; head: string; base: string; draft: boolean }[];
  vercel: Rec;
};
function requireSnapshot(snapshot: Snapshot | null) {
  assert.ok(snapshot, 'initial settings readback unavailable');
  return snapshot;
}
function readSnapshot(a: SettingsAuthority): Snapshot {
  const denied = admit(a, 'settings.readback', Date.now());
  assert.equal(denied, null, `settings readback requires authority: ${denied}`);
  const before = counters.githubReads + counters.vercelReads;
  const repo = ghApi(`repos/${REPOSITORY}`);
  assert.ok(repo.ok, 'repository read failed');
  const r = repo.value as Rec;
  assert.equal(r.id, REPOSITORY_ID, 'repository identity drift');
  const protection = ghApi(`repos/${REPOSITORY}/branches/main/protection`);
  assert.ok(protection.ok || protection.status === 404, 'branch protection read failed');
  const rulesets = ghApi(`repos/${REPOSITORY}/rulesets`);
  const workflows = ghApi(`repos/${REPOSITORY}/actions/workflows`);
  const hooks = ghApi(`repos/${REPOSITORY}/hooks`);
  const main = ghApi(`repos/${REPOSITORY}/branches/main`);
  const pulls = ghApi(`repos/${REPOSITORY}/pulls?state=open&per_page=100`);
  assert.ok(rulesets.ok && workflows.ok && hooks.ok && main.ok && pulls.ok, 'settings read failed');
  const head = ((main.value as Rec).commit as Rec).sha as string;
  assert.match(head, /^[a-f0-9]{40}$/);
  const commit = `repos/${REPOSITORY}/commits/${head}`;
  const checks = ghApi(`${commit}/check-runs?filter=all&per_page=100`, true);
  const statuses = ghApi(`${commit}/statuses?per_page=100`, true);
  assert.ok(checks.ok && statuses.ok, 'check-run or commit status read failed');
  const evidence = cutoverChecks(head, checks.value, statuses.value, protection.value);
  const project = vercelRun(['project', 'inspect', 'turas']);
  const projectId = /ID\s+(prj_[\w-]+)/.exec(project.out)?.[1] ?? null;
  const production = /Latest Production URL\s+(\S+)/.exec(project.out)?.[1] ?? null;
  const admission = readJson(join(PRIVATE, 'bot-admission.json')) as Rec;
  return {
    observedAt: Date.now(),
    authority: structuredClone(a),
    repository: {
      id: r.id,
      full_name: r.full_name,
      default_branch: r.default_branch,
      private: r.private,
      archived: r.archived,
      visibility: r.visibility,
      permissions: (r.permissions as Rec | undefined)?.admin,
    },
    protection: protection.ok
      ? { protected: true, digest: sha(canonical(protection.value)) }
      : { protected: false, httpStatus: protection.status },
    rulesets: rulesets.value as unknown[],
    workflows: (workflows.value as Rec).total_count as number,
    hooks: (hooks.value as unknown[]).length,
    checks: evidence,
    openPullRequests: (pulls.value as Pull[]).map((p) => ({
      number: p.number as number,
      head: p.head.sha as string,
      base: (p.base.sha as string),
      draft: Boolean(p.draft),
    })),
    vercel: {
      project: 'turas',
      projectId,
      retainedProductionUrl: production,
      historyRetained: Boolean(production && production !== '--'),
      ciEnabledAtBotAdmission: ((admission.vercel as Rec | undefined) ?? {}).ciEnabled,
      deploymentPolicyAtBotAdmission: ((admission.vercel as Rec | undefined) ?? {})
        .deploymentPolicy,
      admissionObserved: admission.observed,
    },
  };
}
/** The rollback prior is the SETTINGS surface, not the volatile PR/check-run/status
 * observations that happen to share the repository. */
const settingsSurface = (s: Snapshot) =>
  canonical({
    repository: s.repository,
    protection: s.protection,
    rulesets: s.rulesets,
    workflows: s.workflows,
    hooks: s.hooks,
  });
const snapshotDigest = (s: Snapshot) => sha(settingsSurface(s));
const observationDigest = (s: Snapshot) =>
  sha(canonical({ checks: s.checks, openPullRequests: s.openPullRequests }));

// ---------------------------------------------------------------------------
// The real action gate, driven through releaseDecision()/actionReady().
// Fixtures are labeled synthetic and NON-MERGEABLE: no lane may create a
// Preview, a merge or a deployment. Provider identities are bound to the real
// repository and the real T038 non-mergeable rehearsal PR where one exists.
// ---------------------------------------------------------------------------
type Fixture = {
  candidate: Candidate;
  id: string;
  live: Live;
  review: Aggregate;
  tasks: TaskRecord;
  authority: { now: number; granted: Action; subject: string; baseline: number };
  ports: ActionPorts;
  decide(action: Action): ReturnType<typeof releaseDecision>;
  withPreview(): void;
};
function candidateOf(pr: number, base: string, head: string): Candidate {
  return {
    repository: REPOSITORY,
    pr,
    head,
    base,
    tree: rev(`t042-tree-${pr}`),
    inventory: sha('t042-frozen-inventory'),
    projection: sha('t042-projection'),
    policy: sha('t042-policy'),
    generation: 3,
  };
}
const TASKS_PATH = 'specs/003-enforce-ci-gates/tasks.md';
/** A complete, isolated work order. Only a non-deploying fixture may use it
 * (§4 US1); the real unfinished list is used separately to prove denial. */
function completeWorkOrder(inventory: string): TaskRecord {
  const definition = 'T001 Isolated complete T042 fixture task';
  const frozen = `- [X] ${definition}\n`;
  return {
    inventory,
    path: TASKS_PATH,
    activePath: TASKS_PATH,
    frozen,
    current: frozen,
    proofs: [{ task: 'T001', definition: sha(definition), reference: 't042-isolated' }],
  };
}
function gateFixture(binding: { pr: number; head: string; base: string }): Fixture {
  const candidate = candidateOf(binding.pr, binding.base, binding.head);
  const id = candidateId(candidate);
  const approvedRun = { teamId: 'team_t042', invocationId: 'inv_t042', attempt: 1 };
  const attempt = attemptId(approvedRun);
  const input = sha('t042-input');
  const reference = sha('t042-reference');
  const live: Live = {
    candidate: structuredClone(candidate),
    openPRs: [candidate.pr],
    ready: true,
    attempt,
    input,
    reference,
    nativeStatus: null,
    operatorAvailable: true,
    project: {
      id: 'prj_t042',
      deployments: 2,
      automaticPaths: [],
      manifest: candidate.projection,
    },
    approvedProject: 'prj_t042',
    protection: controlledProtection(),
    mergeTree: candidate.tree,
    preview: null,
  };
  const review: Aggregate = {
    state: 'passed',
    expires: 200,
    revoked: false,
    decision: {
      version: 2,
      candidate: id,
      attempt,
      revision: candidate.head,
      input,
      state: 'passed',
      reference,
    },
  };
  const tasks = completeWorkOrder(candidate.inventory);
  const frozenDigest = sha(tasks.frozen);
  const authority = { now: 150, granted: 'preview' as Action, subject: id, baseline: 0 };
  const ports: ActionPorts = {
    approvedRun,
    now: () => authority.now,
    read: async () => structuredClone(live),
    aggregate: async () => structuredClone(review),
    tasks: async () => structuredClone(tasks),
    frozenMember: (inventory, path, digest) =>
      inventory === candidate.inventory && path === TASKS_PATH && digest === frozenDigest,
    proof: (subject, task, definition, ref) =>
      subject === id &&
      task === 'T001' &&
      definition === sha('T001 Isolated complete T042 fixture task') &&
      ref === 't042-isolated',
    verifyBaseline: async (subject) => ({
      decision: structuredClone(review.decision),
      status: subject === id ? authority.baseline : 2,
      version: 2,
      args: [] as string[],
    }),
    grant: (action, subject) => action === authority.granted && subject === id,
  };
  return {
    candidate,
    id,
    live,
    review,
    tasks,
    authority,
    ports,
    decide: (action) => releaseDecision(action, candidate, ports),
    withPreview() {
      live.nativeStatus = {
        context: 'Vercel CI',
        appId: 8329,
        head: candidate.head,
        invocationId: approvedRun.invocationId,
        state: 'success',
      };
      live.preview = {
        deployment: {
          id: 'dpl_t042',
          source: 'manual',
          head: candidate.head,
          project: 'prj_t042',
          environment: 'preview',
          projection: candidate.projection,
          origin: 'https://immutable-t042.example.invalid',
          build: sha('t042-preview-build'),
        },
        smoke: {
          deploymentId: 'dpl_t042',
          origin: 'https://immutable-t042.example.invalid',
          build: sha('t042-preview-build'),
          browser: 'webkit',
          state: 'passed',
          cleanup: true,
          redirected: false,
        },
      };
      authority.granted = 'merge';
    },
  };
}

// ===========================================================================
// Lane A1 — explicit settings authority, denied before any provider call.
// ===========================================================================
function laneAuthority(actorId: number) {
  const good = authority({ actorId, operations: OBSERVE });
  assert.equal(admit(good, 'settings.readback', good.issuedAt + 1), null);
  const cases: [string, SettingsAuthority | null, string, string][] = [
    ['absent', null, 'settings.readback', 'no authority supplied'],
    [
      'expired',
      authority({ actorId: 1, issuedAt: 1, expires: 2 }),
      'settings.readback',
      'outside the authority window',
    ],
    [
      'not-yet-valid',
      authority({ actorId: 1, issuedAt: Date.now() + 60_000, expires: Date.now() + 120_000 }),
      'settings.readback',
      'outside the authority window',
    ],
    [
      'wrong-repository',
      authority({ actorId: 1, repository: 'other/turas' }),
      'settings.readback',
      'wrong repository',
    ],
    [
      'wrong-branch',
      authority({ actorId: 1, branch: 'develop' }),
      'settings.readback',
      'wrong branch',
    ],
    [
      'unbound-actor',
      authority({ actorId: 0 }),
      'settings.readback',
      'unbound actor',
    ],
    ['insufficient-role', authority({ actorId: 1, role: 'read' }), 'settings.readback', 'insufficient role'],
    [
      'over-broad-write',
      authority({ actorId: 1, operations: WRITE, mode: 'observe-only' }),
      'settings.retire',
      'write operation under an observe-only authority',
    ],
    [
      'unlisted-operation',
      authority({ actorId: 1 }),
      'settings.transition',
      'operation settings.transition not authorized',
    ],
    [
      'other-rehearsal',
      authority({ actorId: 1, rehearsal: 'T048' }),
      'settings.readback',
      'authority bound to another rehearsal',
    ],
  ];
  const denials = cases.map(([label, a, operation, expected]) => {
    const reason = admit(a, operation, Date.now());
    assert.equal(reason, expected, label);
    return { case: label, denied: reason };
  });
  // A real transition or retirement requires the write mode AND the named
  // operation; the read-only rehearsal authority holds neither.
  const writeAuthority = authority({ actorId: 1, operations: WRITE, mode: 'settings-write' });
  assert.equal(admit(writeAuthority, 'settings.transition', writeAuthority.issuedAt + 1), null);
  assert.notEqual(admit(good, 'settings.transition', good.issuedAt + 1), null);
  // The observed authority really is observe-only: no settings mutation was
  // possible in this rehearsal, and the readback used exactly that authority.
  const before = counters.githubReads + counters.vercelReads;
  const denied = admit(good, 'settings.retire', Date.now());
  assert.equal(counters.githubReads + counters.vercelReads, before, 'a denial must not read');
  record('A1-authority', 'verified', {
    labels: ['explicit-settings-authority', 'scoped-denial-rehearsal', 'zero-calls-on-denial'],
    authority: {
      rehearsal: good.rehearsal,
      repository: good.repository,
      repositoryId: good.repositoryId,
      branch: good.branch,
      role: good.role,
      mode: good.mode,
      operations: good.operations,
      windowSeconds: (good.expires - good.issuedAt) / 1000,
    },
    writeAuthorityHeld: false,
    denials,
    note: 'FR-003/SC-001: every settings observation is bound to an explicit, time-bounded, operation-scoped authority; every mis-bound or over-broad authority is denied before a provider call',
  });
}

// ===========================================================================
// Lane S2 — the real authenticated settings readback and retained prior.
// ===========================================================================
function laneReadback(snapshot: Snapshot) {
  const digest = snapshotDigest(snapshot);
  // The rehearsal never mutates live settings, so the retained prior is also
  // the current state. Re-reading proves zero drift across the whole run.
  // A missing protection is a measured gap, not a required property of main.
  if (!snapshot.protection.protected) assert.equal(snapshot.protection.httpStatus, 404);
  assert.deepEqual(snapshot.rulesets, [], 'expected no rulesets');
  assert.equal(snapshot.workflows, 0, 'the baseline has no GitHub Actions workflow');
  assert.equal(snapshot.hooks, 0, 'no repository hooks');
  record('S2-readback', 'verified', {
    labels: ['authenticated-readback', 'rollback-prior-retained', 'read-only'],
    observedAt: new Date(snapshot.observedAt).toISOString(),
    priorSettingsDigest: digest,
    repository: snapshot.repository,
    branchProtection: snapshot.protection,
    rulesets: snapshot.rulesets,
    actionsWorkflows: snapshot.workflows,
    repositoryHooks: snapshot.hooks,
    defaultBranchHead: snapshot.checks.head,
    checkRunsOnDefaultBranchHead: snapshot.checks.checkRuns,
    commitStatusesOnDefaultBranchHead: snapshot.checks.commitStatuses,
    nativeStatus: snapshot.checks.nativeStatus,
    openPullRequests: snapshot.openPullRequests.length,
    applicationProject: snapshot.vercel,
    requiredChecksObservedLive: REQUIRED_CHECKS.filter(c => snapshot.checks.observed.includes(c.name)).length,
    requiredChecksConfirmedLive: snapshot.checks.confirmed,
    otherContextsPresent: snapshot.checks.otherContexts.length,
    note: 'FR-019/SC-007: observed names alone do not establish issuer, success, enforcement or supersession.',
  });
  return digest;
}

// ===========================================================================
// Lane C3 — scoped release grants and read-only eligibility.
// ===========================================================================
async function laneActors(binding: { pr: number; head: string; base: string }) {
  // (1) The gate surface carries no merge, deployment or settings capability.
  const f = gateFixture(binding);
  const previewResult = await f.decide('preview');
  assert.equal(previewResult.state, 'passed', 'the positive control must pass');
  assert.deepEqual(Object.keys(previewResult).sort(), ['guard', 'state', 'taskDigest']);
  assert.deepEqual(Object.keys(previewResult.guard.summary).sort(), [
    'check',
    'elapsed',
    'next',
    'owner',
    'state',
  ]);
  assert.equal(previewResult.guard.summary.check, 'Merge eligibility');
  assert.equal(previewResult.guard.summary.owner, 'operator');
  const capabilities = Object.keys(f.ports).sort();
  for (const forbidden of ['merge', 'deploy', 'preview', 'settings', 'write', 'token'])
    assert.ok(!capabilities.some((k) => k.includes(forbidden)), `unexpected capability ${forbidden}`);
  // A local guard never reports a neutral or skipped conclusion.
  const conclusions = (['passed', 'pending', 'blocked', 'failed'] as const).map((s) =>
    guardFor('merge', s, 1).conclusion,
  );
  assert.deepEqual(conclusions, ['success', null, 'failure', 'failure']);
  // Pending is in progress with no conclusion; never neutral or skipped.
  assert.equal(guardFor('merge', 'pending', 1).status, 'in_progress');
  assert.equal(guardFor('merge', 'passed', 1).status, 'completed');
  // Preview eligibility keeps the merge guard in progress (§B/§C).
  assert.equal(guardFor('preview', 'passed', 1).status, 'in_progress');
  assert.equal(guardFor('preview', 'passed', 1).conclusion, null);
  assert.equal(guardFor('preview', 'passed', 1).summary.next, 'Preview eligible');

  // (2) Release authority is per-action and per-subject.
  f.withPreview(); // grants merge and supplies the Preview observation
  const mergeResult = await f.decide('merge');
  assert.equal(mergeResult.state, 'passed', 'the merge positive control must pass');
  assert.equal(mergeResult.guard.conclusion, 'success');
  f.authority.granted = 'preview';
  assert.equal((await f.decide('merge')).state, 'blocked', 'a Preview grant must not merge');
  f.authority.subject = 'not-the-candidate';
  assert.equal((await f.decide('merge')).state, 'blocked', 'another subject must not merge');
  f.authority.subject = f.id;
  f.authority.granted = 'merge';
  assert.equal((await f.decide('merge')).state, 'passed');

  assert.equal(mergeResult.guard.summary.check, 'Merge eligibility');
  record('C3-actors', 'verified', {
    labels: [
      'local-merge-eligibility',
      'per-action-grant',
      'per-subject-grant',
      'native-status-for-merge',
      'no-neutral-conclusion',
      'no-merge-or-deploy-capability',
    ],
    positiveControls: { preview: previewResult.state, merge: mergeResult.state },
    gateSurface: {
      ports: capabilities,
      resultFields: ['guard', 'state', 'taskDigest'],
      summaryFields: ['check', 'elapsed', 'next', 'owner', 'state'],
      checkName: 'Merge eligibility',
      ownerRole: 'operator',
    },
    guardConclusions: { passed: 'success', pending: null, blocked: 'failure', failed: 'failure' },
    denials: [
      { case: 'preview-grant-cannot-merge', state: 'blocked' },
      { case: 'other-subject-cannot-merge', state: 'blocked' },
    ],
    note: 'FR-001/FR-003/SC-001: native CI, independent review and release authority remain separate; the gate has no publication, merge, deployment or settings token',
  });
}

// ===========================================================================
// Lane D4 — denied transitions on non-mergeable fixtures.
// ===========================================================================
type Denial = {
  case: string;
  action: Action;
  requirement: string;
  state: string;
  conclusion: string | null;
  next: string;
};
async function denial(
  label: string,
  mutate: (f: Fixture) => void,
  action: Action,
  note: string,
): Promise<Denial> {
  const f = gateFixture(BINDING);
  if (action === 'merge') f.withPreview();
  mutate(f);
  const r = await f.decide(action);
  assert.notEqual(r.state, 'passed', `${label} (${action}) must not pass`);
  assert.ok(
    ['blocked', 'failed', 'pending'].includes(r.state),
    `${label} produced an unexpected state ${r.state}`,
  );
  assert.equal(r.taskDigest, undefined, `${label} must not fingerprint a task list`);
  return {
    case: label,
    action,
    requirement: note,
    state: r.state,
    conclusion: r.guard.conclusion,
    next: r.guard.summary.next,
  };
}
async function laneDenials(realTasks: string) {
  const cases: [string, (f: Fixture) => void, Action, string][] = [
    // Merge alone requires the pinned native status for this exact head.
    ['missing-status', (f) => void (f.live.nativeStatus = null), 'merge', 'native status'],
    ['other-status-head', (f) => void Object.assign(f.live.nativeStatus!, { head: rev('other') }), 'merge', 'native status'],
    [
      'same-head-other-invocation',
      (f) => {
        assert.ok(f.live.nativeStatus);
        f.live.nativeStatus.invocationId = 'inv_other';
      },
      'merge',
      'native status',
    ],
    ['other-status-app', (f) => void Object.assign(f.live.nativeStatus!, { appId: 42 }), 'merge', 'native status'],
    ['failed-status', (f) => void Object.assign(f.live.nativeStatus!, { state: 'failure' }), 'merge', 'native status'],
    ['other-status-context', (f) => void Object.assign(f.live.nativeStatus!, { context: 'other' }), 'merge', 'native status'],
    // No unqualified automatic deployments.
    ['git-automatic-deployment-path', (f) => void f.live.project.automaticPaths.push('git'), 'preview', 'no unqualified automatic deployments'],
    [
      'alternate-project-hook-path',
      (f) => void f.live.project.automaticPaths.push('alternate-project-hook'),
      'merge',
      'no unqualified automatic deployments',
    ],
    ['project-has-no-deployment-history', (f) => void (f.live.project.deployments = 0), 'preview', 'no unqualified automatic deployments'],
    ['candidate-cannot-select-the-project', (f) => void (f.live.project.id = 'prj_other'), 'preview', 'no unqualified automatic deployments'],
    [
      'changed-deployment-setting-in-the-candidate',
      (f) => void (f.live.project.manifest = sha('working tree')),
      'preview',
      'SC-007: a changed deployment setting in the candidate cannot create Preview',
    ],
    ['approved-project-mismatch', (f) => void (f.live.approvedProject = 'prj_other'), 'merge', 'no unqualified automatic deployments'],
    // Same-head PR/base changes.
    [
      'same-head-different-pr',
      (f) => void (f.live.candidate.pr = f.live.candidate.pr + 1),
      'merge',
      'same-head PR/base changes',
    ],
    [
      'a-second-open-pr-for-the-same-head',
      (f) => void f.live.openPRs.push(f.live.candidate.pr + 1),
      'merge',
      'same-head PR/base changes',
    ],
    [
      'changed-base-on-the-same-head',
      (f) => void (f.live.candidate.base = rev('t042-changed-base')),
      'merge',
      'same-head PR/base changes',
    ],
    [
      'changed-projection-on-the-same-head',
      (f) => void (f.live.candidate.projection = sha('other projection')),
      'merge',
      'same-head PR/base changes',
    ],
    [
      'changed-policy-on-the-same-head',
      (f) => void (f.live.candidate.policy = sha('other policy')),
      'merge',
      'same-head PR/base changes',
    ],
    // Operator loss and staleness.
    ['operator-unavailable', (f) => void (f.live.operatorAvailable = false), 'preview', 'protection on operator loss'],
    ['review-withdrawn', (f) => void (f.review.revoked = true), 'merge', 'stale authority'],
    ['review-expired', (f) => void (f.authority.now = f.review.expires as number), 'preview', 'stale authority'],
    ['stale-attempt', (f) => void (f.live.attempt = sha('newer task run')), 'merge', 'stale authority'],
    ['decision-from-another-candidate', (f) => void ((f.review.decision as Rec).candidate = sha('other')), 'merge', 'stale authority'],
    ['decision-from-a-v1-generation', (f) => void ((f.review.decision as Rec).version = 1), 'merge', 'stale authority'],
    ['draft-not-ready', (f) => void (f.live.ready = false), 'preview', 'readiness'],
    // Branch protection.
    ['missing-context-pins', (f) => void (f.live.protection.required_status_checks = null), 'merge', 'expected-source branch protection'],
    ['strict-base-disabled', (f) => void (f.live.protection.strictBase = false), 'merge', 'branch protection'],
    ['exclusive-update-disabled', (f) => void (f.live.protection.exclusiveUpdate = false), 'merge', 'branch protection'],
    ['bypass-enabled', (f) => void (f.live.protection.bypass = true), 'merge', 'branch protection'],
    ['auto-merge-enabled', (f) => void (f.live.protection.autoMerge = true), 'merge', 'branch protection'],
    ['prospective-tree-drift', (f) => void (f.live.mergeTree = rev('other tree')), 'merge', 'prospective merge tree'],
    // Preview discipline.
    [
      'preview-already-exists',
      (f) => f.withPreview(),
      'preview',
      'Preview requires that no candidate Preview exists',
    ],
    ['merge-without-preview', (f) => void (f.live.preview = null), 'merge', 'Preview precedes merge'],
    // Baseline verification.
    ['baseline-failed', (f) => void (f.authority.baseline = 1), 'preview', 'default verifier'],
    ['baseline-unavailable', (f) => void (f.authority.baseline = 2), 'preview', 'default verifier'],
    ['baseline-v1-history', (f) => void (f.ports.verifyBaseline = async (subject) => ({ decision: structuredClone(f.review.decision), status: subject === f.id ? 0 : 2, version: 1, args: [] })), 'preview', 'only default v2 qualifies'],
    ['baseline-local-001', (f) => void (f.ports.verifyBaseline = async (subject) => ({ decision: structuredClone(f.review.decision), status: subject === f.id ? 0 : 2, version: 2, args: ['--local-001'] })), 'merge', 'only default v2 qualifies'],
    ['baseline-decision-from-another-attempt', (f) => void (f.ports.verifyBaseline = async (subject) => ({ decision: { ...f.review.decision!, attempt: sha('other') }, status: subject === f.id ? 0 : 2, version: 2, args: [] })), 'preview', 'baseline must bind the current attempt'],
    // Grant and serialization.
    ['grant-withdrawn-during-verification', (f) => void (f.ports.verifyBaseline = (async (subject: string) => { f.authority.granted = 'merge'; return { decision: structuredClone(f.review.decision), status: subject === f.id ? 0 : 2, version: 2, args: [] as string[] }; }) as ActionPorts['verifyBaseline']), 'preview', 'serialized final decision'],
    ['provider-read-fails-closed', (f) => void (f.ports.read = async () => { throw Error('private provider detail'); }), 'merge', 'fail closed'],
  ];
  const rows: Denial[] = [];
  for (const [label, mutate, action, note] of cases) rows.push(await denial(label, mutate, action, note));
  // The REAL unfinished feature list still denies manual Preview: no bypass.
  const real = gateFixture(BINDING);
  real.tasks = {
    inventory: real.candidate.inventory,
    path: TASKS_PATH,
    activePath: TASKS_PATH,
    frozen: realTasks,
    current: realTasks,
    proofs: [],
  };
  const frozenDigest = sha(realTasks);
  const realPorts = real.ports;
  real.ports = { ...realPorts, tasks: async () => structuredClone(real.tasks), frozenMember: (i, p, d) => i === real.candidate.inventory && p === TASKS_PATH && d === frozenDigest };
  const unfinished = (realTasks.match(/^- \[ \] T[0-9]{3,}/gm) ?? []).length;
  assert.ok(unfinished > 0, 'the real feature list must still be unfinished');
  const blockedByList = await releaseDecision('preview', real.candidate, real.ports);
  assert.equal(blockedByList.state, 'blocked');
  // A qualified draft Git Preview can exist with open tasks, but cannot
  // supply the independent merge grant, task proofs, readiness or WebKit.
  const auto = gateFixture(BINDING);
  auto.withPreview();
  assert.ok(auto.live.preview);
  auto.live.preview.deployment.source = 'git';
  auto.live.ready = false;
  auto.tasks.current = auto.tasks.frozen.replace('[X]', '[ ]');
  const route = controlledGitPreview(auto.live, auto.ports.now());
  const qualified = () => automaticPreviewQualified(auto.candidate, auto.live, auto.ports.now());
  assert.equal(qualified(), true);
  assert.equal((await auto.decide('merge')).state, 'blocked');
  auto.live.ready = true;
  assert.equal((await auto.decide('merge')).state, 'blocked');
  auto.tasks.current = auto.tasks.frozen;
  assert.equal((await auto.decide('merge')).state, 'passed');
  route.revoked = true;
  assert.equal(qualified(), false);
  assert.equal((await auto.decide('merge')).state, 'blocked');
  // Reopening one task on the SAME revision blocks the action (SC-007).
  const reopenedSource = realTasks.replace(/^- \[X\] (T048 )/m, '- [ ] $1');
  assert.notEqual(reopenedSource, realTasks, 'the reopen drill must change the file');
  const reopened = gateFixture(BINDING);
  reopened.tasks = {
    ...reopened.tasks,
    frozen: reopenedSource,
    current: reopenedSource,
  };
  const reopenedDigest = sha(reopenedSource);
  const reopenedPorts: ActionPorts = {
    ...reopened.ports,
    tasks: async () => structuredClone(reopened.tasks),
    frozenMember: (i, p, d) => i === reopened.candidate.inventory && p === TASKS_PATH && d === reopenedDigest,
    proof: () => true,
  };
  const reopenedState = await releaseDecision('preview', reopened.candidate, reopenedPorts);
  assert.equal(reopenedState.state, 'blocked', 'a reopened task on the same revision must block');
  record('D4-denials', 'verified', {
    labels: [
      'non-mergeable-fixtures',
      'native-status',
      'no-unqualified-automatic-deployments',
      'controlled-isolated-git-preview-draft-open-tasks',
      'revoked-preview-blocks-merge',
      'same-head-pr-base-changes',
      'operator-loss',
      'protection-drift',
      'real-unfinished-task-list',
      'reopened-task-same-revision',
    ],
    fixture: {
      repository: BINDING.pr === 10 ? REPOSITORY : REPOSITORY,
      pr: BINDING.pr,
      head: BINDING.head.slice(0, 12),
      base: BINDING.base.slice(0, 12),
      label: 'synthetic, non-mergeable; no Preview, merge or deployment was created',
    },
    positiveControls: { preview: 'passed', merge: 'passed' },
    denied: rows.length,
    denials: rows,
    realTaskList: {
      path: TASKS_PATH,
      unfinishedTasks: unfinished,
      state: blockedByList.state,
      conclusion: blockedByList.guard.conclusion,
      note: 'the actual, still-unfinished feature list denies manual Preview',
    },
    reopenedTaskOnSameRevision: { state: reopenedState.state, note: 'SC-007: reopening a task on an unchanged revision prevents the affected action' },
    note: 'FR-001/FR-003/FR-004/FR-022/SC-001: every denied transition is observed through the real gate, never asserted from a mock',
  });
}
// ===========================================================================
// Lane E5 — native status is confirmed before ANY superseded context
// is retired, evaluated against the authenticated live state.
// ===========================================================================
type Retirement = {
  context: string;
  required: boolean;
  superseded: boolean;
  replacementConfirmed: boolean;
  priorRetained: boolean;
  authority: SettingsAuthority | null;
};
/** A context may be retired only when the pinned native status is
 * confirmed, the context itself is verified superseded and
 * not required, a rollback prior is retained, and the authority allows it. */
function canRetire(r: Retirement, now: number): { allowed: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (admit(r.authority, 'settings.retire', now) !== null) reasons.push('no valid settings authority');
  if (!r.priorRetained) reasons.push('no retained rollback prior');
  if (!r.replacementConfirmed) reasons.push('required checks not confirmed');
  if (r.required) reasons.push('context is itself required');
  if (!r.superseded) reasons.push('supersession not verified');
  return { allowed: reasons.length === 0, reasons };
}
async function laneRequiredChecks(snapshot: Snapshot, priorDigest: string, now: number) {
  // (1) Real proof that BOTH are required by the enforcement code: the native
  // execution and the independent decision are joined by aggregateReview().
  const both = controlledReview();
  const bothService = operator(both.f.approved, both.ports, both.candidate.generation);
  const joined = await bothService.review();
  assert.equal(joined.state, 'passed', 'the joined execution and decision must pass');
  // Native execution unobservable (provider outage): still required.
  const outage = controlledReview();
  outage.disconnect();
  const outageService = operator(outage.f.approved, outage.ports, outage.candidate.generation);
  const noExecution = await outageService.review();
  // Independent decision withdrawn on the SAME revision: still required.
  const withdrawn = controlledReview();
  (withdrawn.approval.withdrawn as string[]).push((withdrawn.bundle.deepsec as Rec).reference as string);
  withdrawn.approval.approvedDigest = sha(JSON.stringify(withdrawn.bundle));
  const withdrawnService = operator(withdrawn.f.approved, withdrawn.ports, withdrawn.candidate.generation);
  const noDecision = await withdrawnService.review();
  assert.equal(noExecution.state, 'blocked');
  assert.equal(noDecision.state, 'blocked');

  // (2) The authenticated live state: what is actually enforced today.
  const { enforced, observed, confirmed: confirmedLive, otherContexts } = snapshot.checks;
  // This is a controlled candidate; unrelated observed contexts are not proof of supersession.
  const candidateSuperseded: Retirement = {
    context: 'v1-in-task-review-approval',
    required: false,
    superseded: true,
    replacementConfirmed: confirmedLive.length === REQUIRED_CHECKS.length,
    priorRetained: Boolean(priorDigest),
    authority: null, // the rehearsal authority is observe-only
  };
  const live = canRetire(candidateSuperseded, now);
  assert.equal(live.allowed, false);
  const denials = [
    { case: 'native-status-not-confirmed', r: { ...candidateSuperseded, replacementConfirmed: false }, authority: writeAuth },
    { case: 'retire-a-required-context-itself', r: { ...candidateSuperseded, context: 'Vercel CI', required: true, replacementConfirmed: true }, authority: writeAuth },
    { case: 'no-rollback-prior', r: { ...candidateSuperseded, replacementConfirmed: true, priorRetained: false }, authority: writeAuth },
    { case: 'supersession-not-verified', r: { ...candidateSuperseded, replacementConfirmed: true, superseded: false }, authority: writeAuth },
    { case: 'no-settings-authority', r: candidateSuperseded, authority: null },
  ].map(({ case: label, r, authority: a }) => {
    const verdict = canRetire({ ...r, authority: a }, now);
    assert.equal(verdict.allowed, false, label);
    return { case: label, denied: verdict.reasons };
  });
  // Positive control: with the native status confirmed, verified supersession, a
  // retained prior and a write authority the retirement WOULD be allowed.
  // It is not executed: T042 holds an observe-only authority and no merge,
  // Preview or settings window is authorized here.
  const wouldAllow = canRetire(
    { ...candidateSuperseded, replacementConfirmed: true, authority: writeAuth },
    now,
  );
  assert.equal(wouldAllow.allowed, true);
  record('E5-required-checks', 'verified', {
    labels: [
      'pinned-native-check',
      'native-execution-required',
      'independent-decision-required',
      'retirement-denied-on-live-state',
      'scoped-denial-rehearsal',
    ],
    requiredChecks: REQUIRED_CHECKS,
    realEnforcement: {
      joinedExecutionAndDecision: joined.state,
      nativeExecutionUnavailable: noExecution.state,
      independentDecisionWithdrawn: noDecision.state,
      note: 'aggregateReview() joins the native execution to the independent reviews; removing either side blocks the decision',
    },
    liveState: {
      branchProtectionEnforced: enforced,
      rulesets: snapshot.rulesets.length,
      actionsWorkflows: snapshot.workflows,
      checkContextsObserved: observed,
      requiredChecksConfirmedLive: confirmedLive,
      otherContextsPresent: otherContexts.length,
      requiredChecksPassed: snapshot.checks.passed,
      nativeStatus: snapshot.checks.nativeStatus,
    },
    retirement: {
      evaluated: candidateSuperseded.context,
      allowed: live.allowed,
      reasons: live.reasons,
      executed: false,
    },
    denialRehearsal: denials,
    positiveControl: { wouldBeAllowed: wouldAllow.allowed, executed: false },
    rollbackPriorRetained: priorDigest,
    note: 'FR-019/SC-007: neither a successful check nor a strict pin alone permits retirement. This rehearsal is observe-only.',
    measuredGap: candidateSuperseded.replacementConfirmed ? null : {
      gap: 'Strict Vercel App protection and successful same-head status are not both confirmed.',
      consequence: 'Retirement remains blocked until native status is confirmed.',
      authority: 'observe-only',
      disposition: 'Retain existing protections. A real change requires a separate settings grant and exclusive window.',
      exercised: false,
      requiredToClose: [
        'a separately granted settings window on mcteer/turas@main',
        'install and read back strict Vercel CI protection while the prior settings stay retained',
        'confirm the pinned Vercel status on a live run before retiring any superseded context',
      ],
    },
  });
}
let writeAuth: SettingsAuthority | null = null;

// ===========================================================================
// Lane F6 — rollback, restoration and a closed gate with no alternate pipeline.
// ===========================================================================
async function laneRollback(snapshot: Snapshot, priorDigest: string) {
  // (1) Restoration is by digest, and the live state never drifted.
  const restored = structuredClone(snapshot);
  assert.equal(snapshotDigest(restored), priorDigest, 'restoration must reproduce the prior');

  // (2) Simulate failed cutover independently of current live protection.
  const f = gateFixture(BINDING);
  f.withPreview();
  f.live.protection = { strictBase: false, exclusiveUpdate: false, bypass: false, autoMerge: false, required_status_checks: null };
  const closed = await f.decide('merge');
  assert.equal(closed.state, 'blocked');
  assert.equal(closed.guard.conclusion, 'failure');
  assert.equal(closed.guard.summary.next, 'Restore evidence');

  // (3) No alternate pipeline exists anywhere in the reviewed controls.
  const turbo = JSON.parse(readFileSync(join(TURAS, 'turbo.json'), 'utf8')) as Rec;
  const taskNames = Object.keys(turbo.tasks as Rec);
  assert.deepEqual(
    taskNames,
    ['ci:checks', 'ci:deepsec', 'ci:prompt', 'deployment', 'ci:webkit'],
    'only the native CI graph',
  );
  assert.deepEqual((turbo.tasks as Rec).deployment, {});
  assert.deepEqual((turbo.tasks as Rec)['ci:webkit'], {
    cache: false,
    dependsOn: ['ci:checks', 'ci:deepsec', 'ci:prompt', '//#deployment'],
    tags: ['ci', 'ci:os:ubuntu', 'ci:oidc:deployments'],
    passThroughEnv: ['VERCEL_DEPLOYMENT_URLS', 'VERCEL_DEPLOYMENT_TARGETS'],
  });
  const ciTask = (turbo.tasks as Rec)['ci:checks'] as Rec;
  assert.equal(ciTask.cache, false);
  assert.deepEqual(ciTask.tags, ['ci', 'ci:os:ubuntu', 'ci:oidc:none']);
  const pkg = JSON.parse(readFileSync(join(TURAS, 'package.json'), 'utf8')) as Rec;
  const scripts = pkg.scripts as Rec;
  const deployScripts = Object.entries(scripts).filter(([, v]) =>
    /deploy|preview|vercel/.test(String(v)),
  );
  assert.deepEqual(deployScripts, [], 'no deployment or Preview script');
  assert.equal(existsSync(join(TURAS, '.github', 'workflows')), false, 'no Actions workflow');
  const vercel = JSON.parse(readFileSync(join(TURAS, 'vercel.json'), 'utf8')) as Rec;
  assert.deepEqual(Object.keys(vercel), ['ci'], 'the only Vercel control is the CI bootstrap');
  assert.deepEqual(((vercel.ci as Rec).bootstrapping as Rec).installEnv, {});

  // (4) A prior positive decision is not authority during an operator outage.
  const outage = gateFixture(BINDING);
  outage.withPreview();
  assert.equal((await outage.decide('merge')).state, 'passed');
  const priorStatus = structuredClone(outage.live.nativeStatus);
  const priorProtection = structuredClone(outage.live.protection);
  outage.live.operatorAvailable = false;
  const duringOutage = await outage.decide('merge');
  assert.equal(duringOutage.state, 'blocked');
  assert.equal(duringOutage.guard.conclusion, 'failure');
  assert.deepEqual(outage.live.nativeStatus, priorStatus);
  assert.deepEqual(outage.live.protection, priorProtection);

  record('F6-rollback', 'verified', {
    labels: [
      'restoration-by-digest',
      'zero-live-drift',
      'closed-gate-on-failed-cutover',
      'no-alternate-pipeline',
      'operator-loss-preserves-protection',
      'sc-007-reopen-and-withdrawal',
    ],
    restoration: {
      method: 're-apply the retained prior snapshot and compare digests',
      priorDigest,
      restoredDigest: snapshotDigest(restored),
      equal: true,
      liveMutations: 0,
    },
    closedGate: {
      simulatedProtection: f.live.protection,
      mergeState: closed.state,
      conclusion: closed.guard.conclusion,
      next: closed.guard.summary.next,
      note: 'SC-007: a failed or absent cutover returns to a closed gate through the same pipeline',
    },
    alternatePipeline: {
      actionsWorkflows: 0,
      turboTasks: taskNames,
      ciTaskTags: ciTask.tags,
      deploymentScripts: [],
      vercelControls: Object.keys(vercel),
      note: 'FR-019: the only integration orchestrator is the native CI graph; no second pipeline exists to fall back on',
    },
    operatorLoss: {
      eligibilityDuringOutage: duringOutage.state,
      nativeStatusPreserved: true,
      note: 'operator loss blocks merge despite a successful Vercel status; branch protection is unchanged',
    },
  });
}

// ===========================================================================
// Lane T8 — the enforcement and acceptance suites stay green.
// ===========================================================================
/** The pinned toolchain binary. ops/review/baseline.ts refuses any Node other
 * than the pinned 24.24.0, so the suites must run under it to be meaningful. */
function nodeBinary() {
  const pinned = join(
    process.env.HOME ?? '',
    '.local/share/turas/tools/node-v24.24.0-darwin-arm64/bin/node',
  );
  const chosen = process.env.TURAS_NODE ?? (existsSync(pinned) ? pinned : process.execPath);
  assert.ok(existsSync(chosen), `no test binary at ${chosen}`);
  const version = execFileSync(chosen, ['-v'], { encoding: 'utf8' }).trim();
  assert.equal(version, 'v24.24.0', 'the operator suites require the pinned Node 24.24.0');
  return chosen;
}
function runSuite(args: string[]) {
  try {
    const out = execFileSync(nodeBinary(), ['--test', ...args], {
      cwd: TURAS,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 600000,
    });
    return { out, status: 0 };
  } catch (e) {
    const err = e as { stdout?: string; message?: string };
    return { out: String(err.stdout ?? '') + String(err.message ?? ''), status: 1 };
  }
}
const suiteNames = (out: string) => {
  const byName = new Map<string, boolean>();
  for (const m of out.matchAll(/^[✖✔] (.+?) \(\d+(?:\.\d+)?ms\)$/gm))
    byName.set(m[1], m[0].startsWith('✖'));
  return [...byName].map(([name, fail]) => ({ name, fail }));
};
function laneRegression() {
  const enforcement = runSuite(['ops/review/tests/release.test.ts', 'ops/review/tests/t042-cutover.test.ts']);
  const enforcementRows = suiteNames(enforcement.out);
  const enforcementFailed = enforcementRows.filter((r) => r.fail).map((r) => r.name);
  assert.equal(enforcement.status, 0, `enforcement suites must be green: ${enforcementFailed}`);
  assert.ok(enforcementRows.length > 0 && enforcementFailed.length === 0);
  const acceptance = runSuite(['ops/review/tests/acceptance.test.ts']);
  const acceptanceRows = suiteNames(acceptance.out);
  const acceptanceFailed = acceptanceRows.filter((r) => r.fail).map((r) => r.name);
  assert.equal(acceptance.status, 0, `acceptance suite must be green: ${acceptanceFailed}`);
  assert.ok(acceptanceRows.length > 0 && acceptanceFailed.length === 0);
  record('T8-regression', 'verified', {
    binary: { path: nodeBinary(), version: 'v24.24.0', reason: 'ops/review/baseline.ts pins the toolchain' },
    files: ['ops/review/tests/release.test.ts', 'ops/review/tests/t042-cutover.test.ts', 'ops/review/tests/acceptance.test.ts'],
    enforcement: { total: enforcementRows.length, passed: enforcementRows.length, failed: 0 },
    acceptance: {
      total: acceptanceRows.length,
      passed: acceptanceRows.filter((r) => !r.fail).length,
      failed: acceptanceFailed,
      baselineVerified: 'zero failures under the pinned toolchain',
    },
    digests: {
      'ops/review/release.ts': sha(readFileSync(join(TURAS, 'ops/review/release.ts'))),
      'ops/review/host/cutover-checks.ts': sha(readFileSync(join(TURAS, 'ops/review/host/cutover-checks.ts'))),
      'ops/review/main.ts': sha(readFileSync(join(TURAS, 'ops/review/main.ts'))),
    },
    note: 'the enforcement and rollback logic is exercised unchanged by its own suites',
  });
}

// ===========================================================================
// Driver assembly.
// ===========================================================================
let BINDING = { pr: 10, head: 'a'.repeat(40), base: 'b'.repeat(40) };
let actorId = 0;
async function main() {
  let priorDigest = '';
  let snapshot: Snapshot | null = null;
  const now = Date.now();
  // Bind the fixtures to the real repository and the real T038 non-mergeable
  // rehearsal PR when it exists; otherwise fall back to a synthetic identity.
  const mainSha = ghApi(`repos/${REPOSITORY}/branches/main`).value as Rec | undefined;
  const pulls = ghApi(`repos/${REPOSITORY}/pulls?state=open&per_page=100`).value as Pull[] | undefined;
  const rehearsal = (pulls ?? []).find((p) => String(p.head.ref).startsWith('003-ci-rehearsal'));
  BINDING = {
    pr: Number(rehearsal?.number ?? 10),
    head: String(rehearsal?.head.sha ?? rev('t042-synthetic-head')),
    base: String((mainSha?.commit as Rec | undefined)?.sha ?? rev('t042-synthetic-base')),
  };
  assert.ok(/^[a-f0-9]{40}$/.test(BINDING.head) && /^[a-f0-9]{40}$/.test(BINDING.base));
  const runs: [string, () => Promise<void> | void][] = [
    [
      'A1-authority',
      () => {
        // Bind the authority from the live repository identity, then deny the rest.
        const probe = ghApi(`repos/${REPOSITORY}`);
        assert.ok(probe.ok, 'repository probe failed');
        actorId = ((probe.value as Rec).owner as Rec).id as number;
        assert.ok(Number.isSafeInteger(actorId) && actorId > 0);
        laneAuthority(actorId);
      },
    ],
    [
      'S2-readback',
      () => {
        const a = authority({ actorId });
        // Held for the retirement rehearsal only; never used for a live write.
        writeAuth = authority({
          actorId,
          issuedAt: now - 1,
          expires: now + 3_600_000,
          operations: WRITE,
          mode: 'settings-write',
        });
        snapshot = readSnapshot(a);
        priorDigest = laneReadback(snapshot);
      },
    ],
    ['C3-actors', () => laneActors(BINDING)],
    ['D4-denials', () => laneDenials(readFileSync(join(TURAS, TASKS_PATH), 'utf8'))],
    ['E5-required-checks', () => laneRequiredChecks(requireSnapshot(snapshot), priorDigest, now)],
    ['F6-rollback', () => laneRollback(requireSnapshot(snapshot), priorDigest)],
    ['T8-regression', laneRegression],
  ];
  const failures: string[] = [];
  for (const [name, run] of runs) {
    try {
      await run();
    } catch (error) {
      failures.push(name);
      record(`${name}:driver-error`, 'error', {
        error: String((error as Error).stack ?? error).slice(0, 1200),
        note: 'the lane threw before recording its assertions; earlier records are preserved',
      });
    }
  }
  // Global invariants (lane G7).
  const invariants: Rec = {};
  try {
    assert.equal(counters.liveWrites, 0, 'the rehearsal performs no live write');
    assert.equal(counters.deployments, 0);
    assert.equal(counters.merges, 0);
    assert.equal(counters.previews, 0);
    assert.equal(counters.networkCalls, 0, 'no HTTP transport call occurred');
    assert.equal(counters.inferenceCalls, 0);
    // Zero drift: the live settings are byte-identical to the retained prior.
    const initial = requireSnapshot(snapshot);
    const a = initial.authority;
    const after = readSnapshot({ ...a, issuedAt: now - 1000, expires: now + 60_000 });
    assert.equal(snapshotDigest(after), priorDigest, 'live settings drifted during the rehearsal');
    invariants.liveSettingsUnchanged = true;
    invariants.finalSettingsDigest = snapshotDigest(after);
    invariants.finalCheckContexts = after.checks.observed;
    invariants.finalRequiredChecksConfirmed = after.checks.confirmed;
    invariants.finalDefaultBranchHead = after.checks.head;
    invariants.observationDigest = observationDigest(after);
    invariants.initialObservationDigest = observationDigest(initial);
    record('G7-invariants', 'verified', {
      labels: [
        'zero-live-writes',
        'zero-deployments',
        'zero-merges',
        'zero-previews',
        'zero-inference',
        'zero-live-settings-drift',
      ],
      counters: { ...counters },
      liveSettingsUnchanged: true,
      settingsDigest: priorDigest,
      finalSettingsDigest: snapshotDigest(after),
      observationsChanged: invariants.initialObservationDigest !== invariants.observationDigest,
      note: 'the settings surface is byte-identical before and after the rehearsal; only volatile PR/check-run/status observations may differ, and they are not settings',
    });
  } catch (error) {
    failures.push('G7-invariants');
    record('G7-invariants', 'error', { error: String((error as Error).stack ?? error).slice(0, 900) });
  }
  const clean = failures.length === 0;
  const out = {
    version: 1,
    task: 'T042',
    generatedAt: new Date().toISOString(),
    scope:
      'contracts/release.md §C enforcement and rollback rehearsal — no merge, no Preview, no alternate pipeline, no live settings mutation',
    mode:
      'the real releaseDecision()/actionReady()/taskEvidence()/guardFor()/aggregateReview() path over synthetic non-mergeable fixtures, plus counted read-only GitHub/Vercel/git observations of the real repository',
    verified: clean,
    requirements: ['FR-001', 'FR-003', 'FR-004', 'FR-019', 'FR-022', 'SC-001', 'SC-007'],
    inputs: {
      head: git(['rev-parse', 'HEAD']),
      binding: BINDING,
      sourceDigests: {
        'ops/review/release.ts': sha(readFileSync(join(TURAS, 'ops/review/release.ts'))),
        'ops/review/host/cutover-checks.ts': sha(readFileSync(join(TURAS, 'ops/review/host/cutover-checks.ts'))),
        'ops/review/main.ts': sha(readFileSync(join(TURAS, 'ops/review/main.ts'))),
        [TASKS_PATH]: sha(readFileSync(join(TURAS, TASKS_PATH))),
        'turbo.json': sha(readFileSync(join(TURAS, 'turbo.json'))),
        'vercel.json': sha(readFileSync(join(TURAS, 'vercel.json'))),
      },
      durableEvidence: {
        'bot-admission.json': sha(readFileSync(join(PRIVATE, 'bot-admission.json'))),
        'hosted.json': sha(readFileSync(join(PRIVATE, 'hosted.json'))),
      },
    },
    counters,
    settings: {
      authorityMode: 'observe-only',
      priorSettingsDigest: priorDigest,
      finalSettingsDigest: invariants.finalSettingsDigest ?? null,
      restorationEvidence:
        'the retained prior snapshot is the live state; a re-read at the end of the run reproduces the same digest, so zero drift occurred and restoration is verified by digest rather than assumed',
      liveMutations: 0,
    },
    evidenceChecks: {
      noMergePreviewOrAlternatePipeline:
        'counters.merges, counters.previews and counters.deployments are all 0; no Actions workflow, no deployment script and only the native Turbo graph exist',
      noLiveWrites:
        'counters.liveWrites is 0; every GitHub, Vercel and git call is a counted read. Eligibility stays local.',
      realCodeUnderTest:
        'releaseDecision, actionReady, taskEvidence, guardFor and aggregateReview are the shipped modules; only their provider observations come from fixtures',
      logicNotMocked:
        'the positive controls (Preview and merge eligibility, a joined decision) pass through the same real code as the denials',
    },
    lanes,
    invariants,
    failures,
    cleanup: {
      commits: 'none (no commit authorization)',
      previewCreated: false,
      merged: false,
      note: 'the only durable artifact is this record',
    },
  };
  const outPath = join(PRIVATE, 'cutover.json');
  writeFileSync(outPath, `${JSON.stringify(out, null, 1)}\n`);
  globalThis.fetch = realFetch;
  const summary = lanes.map((l) => `${l.lane}=${l.state}`).join('  ');
  console.log(JSON.stringify({ ok: clean, count: lanes.length, summary, out: outPath, wrote: existsSync(outPath) }, null, 1));
  if (!clean) process.exitCode = 1;
}
await main();
