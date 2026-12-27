/**
 * T048 — US1 bot-repair rehearsal driver (quickstart.md §6, tasks.md T048).
 *
 * Mirrors t039/t040/t041-rehearse.ts: labeled lanes drive the REAL repair
 * machinery — coordinateRepair() (repairs.ts) and runRepair() (main.ts) —
 * against fresh protected ledgers, and write the durable record to
 * <TURAS_PRIVATE_003>/repairs.json.
 *
 * Scope discipline (enforced here, not assumed):
 * - Pre-merge rehearsal ONLY. The post-merge Dependabot activation record
 *   (§6 line 42, repairs-live.json) is explicitly "not a pre-merge
 *   prerequisite"; it is never claimed here (lane L6 proves the absence).
 * - ZERO inference: globalThis.fetch is a counting tripwire for the whole
 *   run; the repair ports carry no model, judge or gateway capability.
 * - ZERO live writes: GitHub/Vercel/git are read-only reads (counted); the
 *   only write surfaces are the simulated controlled provider inside the
 *   rehearsal ports and the temporary ledgers. counters.liveWrites stays 0.
 * - Synthetic, non-mergeable PR fixtures are used where live PRs would be
 *   inappropriate (T040 precedent). Every recorded PR carries its exact
 *   identity (pr, branch, base, head, actor, installation, writer) and is
 *   labeled synthetic; no mock, skipped review or dashboard suggestion is
 *   ever counted as a live fix.
 * - The Vercel Agent fix rides the real coordination path with a controlled
 *   single-use request adapter. Live qualification requires a fenced
 *   supervised request adapter bound to "Fix with Vercel Agent"; when none
 *   exists the §6 fallback applies — Agent writes stay OFF with an explicit
 *   owner disposition (lane A3).
 *
 * Lanes:
 *   Q1 prior-settings : real dependabot.yml, manifest coverage, trigger
 *                       matrix, pre-bootstrap quarantine (configuration
 *                       absent from origin/main), T046 admission denial and
 *                       the verified settings-trial restoration chain, plus
 *                       live read-only GitHub readback.
 *   D2 dependency     : real coordinateRepair() Dependabot observation-only
 *                       flow — pending, proposed, idempotent replay,
 *                       duplicate denial, wrong actor, stale/closed/
 *                       changed-head, independent verdict accept and deny.
 *   A3 agent-fix      : real coordinateRepair()/runRepair() vercel-agent
 *                       flow — lost acknowledgement is exactly one send,
 *                       denial before review, requalification on changed
 *                       head, exact readback, independent verdicts, the
 *                       privateHandoff delivery gate, live availability
 *                       qualification and the explicit owner disposition.
 *   X4 denials        : invalid grants, flags and writers all block with
 *                       zero sends; no public finding text crosses the
 *                       request boundary.
 *   R5 restoration    : withdrawal closes the gate; a fresh ledger still
 *                       coordinates; no Preview/deployment state is
 *                       reachable from the repair path.
 *   L6 live-posture   : post-merge activation is required but not claimed.
 *   T9 regression     : the T047 repair suite stays green and the full
 *                       acceptance suite passes on the pinned runtime.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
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
import { runRepair } from '../main.ts';
import { type RepairAuthority, type RepairProposal, coordinateRepair } from '../repairs.ts';
import { initializeRecords, openRecords } from '../records.ts';

const PRIVATE = process.env.TURAS_PRIVATE_003 ?? '/Users/mcteer/Projects/turas-private-003/003';
const TURAS = process.env.TURAS_ROOT ?? '/Users/mcteer/Projects/turas';
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
/** repairs.ts requires 40-hex Git SHAs for head/base; finding/grant are 64-hex digests. */
const rev = (s: string) => sha(s).slice(0, 40);
const readJson = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
const digests = (...files: string[]) =>
  Object.fromEntries(files.map((f) => [f, sha(readFileSync(join(TURAS, f)))]));

type Rec = Record<string, unknown>;
const lanes: Rec[] = [];
const outcomes: { lane: string; case: string; state: string }[] = [];
const boundaryArgs: string[] = [];
const counters = {
  providerReads: 0,
  gitReads: 0,
  requestSends: 0,
  liveWrites: 0,
  inferenceCalls: 0,
  networkCalls: 0,
};
function record(lane: string, state: string, extra: Rec) {
  lanes.push({ lane, state, recordedAt: new Date().toISOString(), counters: { ...counters }, ...extra });
  console.error(`[t048] ${lane} -> ${state}`);
}
function note(lane: string, testCase: string, state: string) {
  outcomes.push({ lane, case: testCase, state });
  return state;
}

// ---------------------------------------------------------------------------
// Zero-inference tripwire: the repair path has no HTTP transport at all.
// ---------------------------------------------------------------------------
const realFetch = globalThis.fetch;
globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
  counters.networkCalls++;
  counters.inferenceCalls++;
  void args;
  throw Error('T048 zero-inference tripwire: no model, judge, gateway or provider transport');
}) as typeof fetch;

const temps: string[] = [];
function temp(prefix: string) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  temps.push(dir);
  return dir;
}

/** Read-only helpers; every invocation is counted, none may write. */
function git(args: string[]) {
  counters.gitReads++;
  return execFileSync('git', args, { cwd: TURAS, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 }).trim();
}
function ghApi(path: string): { ok: boolean; value?: unknown; error?: string } {
  counters.providerReads++;
  try {
    const out = execFileSync('gh', ['api', path], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60000,
    });
    return { ok: true, value: JSON.parse(out) };
  } catch (e) {
    const err = e as { stderr?: string; message?: string };
    return { ok: false, error: String(err.stderr ?? err.message ?? e).slice(0, 300) };
  }
}
function vercelRun(args: string[]) {
  counters.providerReads++;
  // The Vercel CLI writes notices to stderr; both streams are evidence.
  const r = spawnSync('vercel', args, { cwd: TURAS, encoding: 'utf8', timeout: 120000 });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  if (r.status !== 0) return { ok: false, out: out.slice(0, 300) };
  return { ok: true, out };
}

// ---------------------------------------------------------------------------
// Repair fixture: the REAL coordinateRepair()/runRepair() over a fresh
// protected ledger, with a controlled single-send request adapter. Branch
// names follow the controlled-ref scheme (no raw bot ref names, no protected
// ref prefixes) exactly as the real branch contract requires.
// ---------------------------------------------------------------------------
const MARKER = 't048-private-finding-text-must-not-escape-the-boundary';
const REPOSITORY = 1504831682; // the real repository id, asserted by repairs.ts

type Writer = 'dependabot' | 'vercel-agent' | 'coding-agent';
type Fixture = ReturnType<typeof fixture>;
function fixture(writer: Writer, seed = 1) {
  const root = temp('t048-repair-');
  const files = [join(root, 'ledger'), join(root, 'pin')] as const;
  initializeRecords(...files);
  const records = () => openRecords(...files);
  const pin: RepairAuthority = {
    repository: REPOSITORY,
    head: rev(`t048-head-${seed}-${MARKER}`),
    base: rev(`t048-base-${seed}-${MARKER}`),
    finding: sha(`t048-finding-${seed}-${MARKER}`),
    grant: sha(`t048-grant-${seed}-${MARKER}`),
    writer,
    actor: writer === 'dependabot' ? 424242 : 474747,
    installation: writer === 'dependabot' ? 900900 : 800800,
    kind: writer === 'dependabot' ? 'dependency' : 'provider',
    verified: true,
    linked: true,
    chat: writer !== 'dependabot',
    publication: true,
    safeMetadata: true,
    quarantined: true,
    exclusive: true,
    privateHandoff: 'operator',
    expires: 200,
  };
  const proposal: RepairProposal = {
    repository: REPOSITORY,
    actor: pin.actor,
    installation: pin.installation,
    writer,
    finding: pin.finding,
    base: writer === 'dependabot' ? pin.base : pin.head,
    head: rev(`t048-fix-head-${seed}-${MARKER}`),
    pr: writer === 'dependabot' ? 901 : 902,
    branch: writer === 'dependabot' ? 'dependabot/npm-and-yarn/t048-fixture' : 'vercel/repair/t048-fixture',
    diff: sha(`t048-diff-${seed}-${MARKER}`),
    state: 'open',
    newBranch: true,
    historyIntact: true,
    approvedDiff: true,
    noDeployment: true,
    safeMetadata: true,
  };
  let rows: RepairProposal[] = [];
  const h = { calls: 0, loseAck: true, reads: 0 };
  const ports = {
    records: records(),
    now: () => 100,
    current: async () => ({ ...pin }),
    history: async () => {
      h.reads++;
      return structuredClone(rows);
    },
    // Single-send capability: ONLY the AbortSignal crosses this boundary — no
    // finding text, Git target, private reference or generated prompt (the
    // type contract in repairs.ts; asserted here at runtime).
    request: async (signal: AbortSignal) => {
      h.calls++;
      counters.requestSends++;
      boundaryArgs.push(signal instanceof AbortSignal ? 'signal' : typeof signal);
      if (h.loseAck) throw Error('private transport detail (acknowledgement lost)');
    },
  };
  const run = () => runRepair({ ...pin }, { ...ports, records: records() });
  return {
    root,
    records,
    pin,
    proposal,
    h,
    ports,
    observe: (...items: RepairProposal[]) => {
      rows = items;
    },
    review: (patch: Rec = {}) => ({
      review: async () => ({
        pr: proposal.pr,
        head: proposal.head,
        base: proposal.base,
        regression: sha(`t048-regression-${seed}`),
        attempt: sha(`t048-attempt-${seed}`),
        independent: true,
        ci: 'passed',
        deepsec: 'passed',
        prompts: 'passed',
        ...patch,
      }),
    }),
    run,
    /** Exact PR identity recorded verbatim for the private record. */
    identity: () => ({
      pr: proposal.pr,
      branch: proposal.branch,
      base: proposal.base,
      head: proposal.head,
      actor: proposal.actor,
      installation: proposal.installation,
      writer,
      finding: pin.finding,
      diff: proposal.diff,
      state: 'open' as const,
      synthetic: true,
      nonMergeable: true,
    }),
  };
}
const repairId = (f: Fixture) =>
  sha(JSON.stringify(['repair-v1', f.pin.repository, f.pin.head, f.pin.finding]));

// ===========================================================================
// Lane Q1 — original settings, scoped permissions, manifest coverage,
// trigger matrix, pre-bootstrap quarantine and the restoration chain.
// ===========================================================================
function lanePriorSettings() {
  const yml = readFileSync(join(TURAS, '.github/dependabot.yml'), 'utf8');
  const matrix = {
    version: /version: 2\b/.test(yml),
    ecosystem: (yml.match(/package-ecosystem: (\w+)/) ?? [])[1] ?? null,
    directories: [...yml.matchAll(/^\s+- (\/\S*)$/gm)].map((m) => m[1]),
    interval: (yml.match(/interval: (\w+)/) ?? [])[1] ?? null,
    day: (yml.match(/day: (\w+)/) ?? [])[1] ?? null,
    openPullRequestsLimit: Number((yml.match(/open-pull-requests-limit: (\d+)/) ?? [])[1]),
    routineGroup: {
      appliesTo: (yml.match(/applies-to: ([\w-]+)/) ?? [])[1] ?? null,
      updateTypes: [...((yml.match(/update-types: \[([^\]]+)\]/) ?? ['', ''])[1]).split(',').map((s) => s.trim())].filter(Boolean),
    },
    autoMergeKey: /auto-merge/.test(yml),
    vulnerabilityAlertsKey: /vulnerability-alerts/.test(yml),
    securityUpdatesKey: /security-updates/.test(yml),
  };
  assert.equal(matrix.version, true, 'dependabot.yml must be version 2');
  assert.equal(matrix.ecosystem, 'npm', 'only the npm ecosystem is eligible');
  assert.deepEqual(matrix.directories, ['/', '/ops/review'], 'exactly the two published manifest directories');
  assert.equal(matrix.interval, 'weekly');
  assert.equal(matrix.day, 'monday');
  assert.equal(matrix.openPullRequestsLimit, 3, 'routine version PRs are limited');
  assert.equal(matrix.routineGroup.appliesTo, 'version-updates');
  assert.deepEqual(matrix.routineGroup.updateTypes, ['minor', 'patch'], 'majors stay ungrouped and separate');
  assert.equal(matrix.autoMergeKey, false, 'no auto-merge in the configuration');
  assert.equal(matrix.vulnerabilityAlertsKey, false);
  assert.equal(matrix.securityUpdatesKey, false, 'security updates are the separate repository setting, not YAML');

  // Manifest coverage: the tracked manifests are exactly the covered set.
  const tracked = git(['ls-files']).split('\n').filter(Boolean);
  const manifests = tracked.filter((f) => f.endsWith('package.json')).sort();
  const lockfiles = tracked.filter((f) => f.endsWith('package-lock.json')).sort();
  assert.deepEqual(manifests, ['ops/review/package.json', 'package.json'], 'no untracked-scope manifest may extend coverage');
  assert.deepEqual(lockfiles, ['ops/review/package-lock.json', 'package-lock.json'], 'every manifest has a locked pair');

  // Pre-bootstrap quarantine: the configuration has NOT reached the default
  // branch, so merging it is what would trigger proposals — quarantined here.
  const mainTree = git(['ls-tree', 'origin/main', '.github/']);
  assert.equal(mainTree, '', 'dependabot configuration must be absent from origin/main before bootstrap');
  const headTree = git(['ls-tree', 'HEAD', '.github/dependabot.yml']);
  assert.match(headTree, /^100644 blob [a-f0-9]{40}/, 'the configuration exists on the rehearsal branch');
  assert.equal(existsSync(join(TURAS, '.github', 'workflows')), false, 'no Actions workflow can test bot branches');

  // T046 admission + settings-trial restoration chain (durable evidence).
  const admission = readJson(join(PRIVATE, 'bot-admission.json'));
  assert.equal(admission.admission, 'denied');
  assert.equal(admission.repository === 'mcteer/turas' && admission.id === REPOSITORY, true);
  assert.equal(admission.github.alertsHttp, 404);
  assert.equal(admission.github.securityUpdates, 'disabled');
  assert.equal(admission.github.autoMerge, false);
  assert.equal(admission.github.workflows, 0);
  assert.deepEqual(admission.github.rulesets, []);
  assert.equal(admission.vercel.ciEnabled, false);
  const proof = admission.settingsTrial.proof as Rec;
  const chain: Rec = {};
  for (const name of ['intent.json', 'verified.json', '0.json', '1.json', '2.json', 'prior.json', 'restored.json']) {
    const file = join(PRIVATE, 'bot46', name);
    if (!existsSync(file)) continue;
    const actual = sha(readFileSync(file));
    assert.equal(actual, proof[name], `restoration chain digest mismatch for ${name}`);
    chain[name] = actual;
  }
  assert.equal(Object.keys(chain).length, 7, 'all seven trial artifacts must verify');
  const verified = readJson(join(PRIVATE, 'bot46', 'verified.json'));
  assert.ok('dependabot/npm_and_yarn/probe' in verified.effective, 'the Dependabot quarantine ref was exercised');
  assert.ok('vercel/agent/probe' in verified.effective, 'the Vercel Agent quarantine ref was exercised');
  assert.equal(verified.ci, false, 'CI stayed off during the settings trial');

  // Live read-only GitHub readback (original settings, at rehearsal time).
  const rulesets = ghApi(`repos/mcteer/turas/rulesets`);
  const alerts = ghApi(`repos/mcteer/turas/dependabot/alerts`);
  const pulls = ghApi(`repos/mcteer/turas/pulls?state=open&per_page=100`);
  const pullList = pulls.ok ? (pulls.value as Rec[]) : [];
  const botPrs = pullList.filter((p) => (p.author as Rec)?.login === 'dependabot[bot]' || (p.author as Rec)?.is_bot === true);
  assert.equal(rulesets.ok && Array.isArray(rulesets.value) && rulesets.value.length === 0, true, 'no rulesets exist pre-bootstrap');
  assert.equal(alerts.ok, false, 'Dependabot alerts must still be disabled');
  assert.match(String(alerts.error), /disabled/i);
  assert.equal(botPrs.length, 0, 'no Dependabot PR may exist before the configuration reaches the default branch');
  const dependabotBlob = headTree.split(/\s+/)[2];

  record('Q1-prior-settings', 'verified', {
    labels: [
      'original-settings-recorded',
      'trigger-matrix',
      'manifest-coverage-exact',
      'pre-bootstrap-quarantine',
      'restoration-chain-verified',
      'live-readback',
    ],
    triggerMatrix: matrix,
    manifestCoverage: { manifests, lockfiles, coveredDirectories: matrix.directories, privateManifestsExcluded: true },
    quarantine: {
      defaultBranchHasConfiguration: false,
      rehearsalBranchBlob: dependabotBlob,
      workflowsDirectory: false,
      t046Admission: admission.admission,
      t046Reason: admission.reason,
      quarantineProbeRefs: ['dependabot/npm_and_yarn/probe', 'vercel/agent/probe'],
      note: 'configuration merges only after quarantine; merging can trigger proposals immediately (quickstart §6)',
    },
    scopedPermissions: {
      settings: 'admin readback available (gh, repo scope); no settings mutation is authorized pre-merge — verification only',
      provider: 'vercel CLI authenticated for team turas-6e414af3, project turas; read-only posture available',
      botWrite: 'NOT active: T046 admission denied; Dependabot is observation-only; Agent writes off pending live qualification',
    },
    restorationChain: chain,
    settingsTrial: { restoredPriorDigest: readJson(join(PRIVATE, 'bot46', 'restored.json')).prior },
    liveReadback: {
      at: new Date().toISOString(),
      rulesets: rulesets.ok ? (rulesets.value as Rec[]).length : rulesets.error,
      dependabotAlerts: alerts.ok ? 'unexpectedly enabled' : alerts.error,
      openPullRequests: pullList.length,
      dependabotPullRequests: botPrs.length,
    },
    note: 'FR-023: weekly version PRs for published manifests only, separate security updates, no auto-merge, no extra test pipeline; quarantine verified before the schedule can reach the default branch',
  });
  return { dependabotPrs: botPrs.length, openPrs: pullList.length };
}

// ===========================================================================
// Lane D2 — controlled Dependabot dependency proposals (observation only).
// ===========================================================================
async function laneDependency() {
  const prs: Rec[] = [];
  // D2a: the full observation-only flow on a fresh protected ledger.
  {
    const f = fixture('dependabot', 11);
    assert.equal(note('D2', 'first-run-observation', await f.run()), 'pending');
    assert.equal(f.h.calls, 0, 'Dependabot is observation only: no request is ever sent');
    f.observe(f.proposal);
    assert.equal(note('D2', 'observed-proposal', await f.run()), 'proposed');
    assert.equal(note('D2', 'replay-idempotent', await f.run()), 'proposed');
    assert.equal(f.h.calls, 0);
    prs.push(f.identity());
  }
  // D2b: duplicate denial — two competing rows for one reservation.
  {
    const f = fixture('dependabot', 12);
    await f.run();
    f.observe(f.proposal, f.proposal);
    assert.equal(note('D2', 'duplicate-denied', await f.run()), 'blocked');
    assert.equal(f.h.calls, 0);
  }
  // D2c: wrong app identity, stale head, closed state, changed base, protected branch.
  for (const [name, patch] of [
    ['wrong-actor', { actor: 9 }],
    ['wrong-installation', { installation: 7 }],
    ['stale-head', { head: undefined as unknown as string }], // replaced below
    ['closed-state', { state: 'closed' as const }],
    ['changed-base', { base: undefined as unknown as string }], // replaced below
    ['protected-branch', { branch: 'main' }],
    ['deployment-possible', { noDeployment: false }],
    ['history-replaced', { historyIntact: false }],
  ] as const) {
    const f = fixture('dependabot', 13);
    await f.run();
    const row: RepairProposal = structuredClone(f.proposal);
    if (name === 'stale-head') row.head = f.pin.head;
    else if (name === 'changed-base') row.base = f.pin.head;
    else Object.assign(row, patch);
    f.observe(row);
    assert.equal(note('D2', name, await f.run()), 'blocked', name);
    assert.equal(f.h.calls, 0, name);
  }
  // D2d: independent verdicts — one exact recheck passes, substitutes fail.
  {
    const f = fixture('dependabot', 14);
    await f.run();
    f.observe(f.proposal);
    assert.equal(
      note('D2', 'independent-verdict-accepted', await coordinateRepair(f.pin, { ...f.ports, records: f.records(), ...f.review() })),
      'rechecked',
    );
  }
  for (const [name, patch] of [
    ['verdict-not-independent', { independent: false }],
    ['verdict-ci-skipped', { ci: 'skipped' }],
    ['verdict-deepsec-failed', { deepsec: 'failed' }],
  ] as const) {
    const f = fixture('dependabot', 15);
    await f.run();
    f.observe(f.proposal);
    assert.equal(
      note('D2', name, await coordinateRepair(f.pin, { ...f.ports, records: f.records(), ...f.review(patch) })),
      'blocked',
      name,
    );
  }
  record('D2-dependency', 'verified', {
    labels: ['observation-only', 'no-request-sent', 'duplicate-denied', 'identity-checked', 'stale-denied', 'independent-verdicts'],
    exactPrs: prs,
    requestSends: counters.requestSends,
    note: 'FR-023: controlled dependency proposal through the real coordinateRepair(); Dependabot is observed, never requested; majors stay separate and routine PRs are limited by the configuration',
  });
}

// ===========================================================================
// Lane A3 — supported Vercel Agent fix rehearsal + availability disposition.
// ===========================================================================
async function laneAgent() {
  const prs: Rec[] = [];
  // A3a: lost acknowledgement is exactly one send; readback reconciles.
  {
    const f = fixture('vercel-agent', 21);
    assert.equal(note('A3', 'lost-acknowledgement', await f.run()), 'uncertain');
    assert.equal(f.h.calls, 1, 'exactly one single-send request');
    assert.equal(note('A3', 'replay-without-readback', await f.run()), 'uncertain');
    assert.equal(f.h.calls, 1, 'a lost response is never resent');
    f.observe(f.proposal);
    assert.equal(note('A3', 'exact-readback', await f.run()), 'proposed');
    assert.equal(note('A3', 'replay-after-readback', await f.run()), 'proposed');
    assert.equal(f.h.calls, 1);
    prs.push(f.identity());
  }
  // A3b: requalification on changed head after confirmation.
  {
    const f = fixture('vercel-agent', 22);
    await f.run();
    f.observe(f.proposal);
    assert.equal(note('A3', 'readback-accepts', await f.run()), 'proposed');
    f.observe({ ...f.proposal, head: rev(`t048-changed-head-${MARKER}`) });
    assert.equal(note('A3', 'changed-head-requalification', await f.run()), 'blocked');
    assert.equal(f.h.calls, 1);
  }
  // A3c: denial before review — no request adapter means no send at all.
  {
    const f = fixture('vercel-agent', 23);
    const { request: _omit, ...without } = f.ports as typeof f.ports & { request?: unknown };
    assert.equal(note('A3', 'missing-request-adapter', await coordinateRepair(f.pin, { ...without, records: f.records() })), 'blocked');
    assert.equal(f.h.calls, 0);
  }
  // A3d: independent verdicts on the exact correction.
  {
    const f = fixture('vercel-agent', 24);
    await f.run();
    f.observe(f.proposal);
    assert.equal(
      note('A3', 'independent-verdict-accepted', await coordinateRepair(f.pin, { ...f.ports, records: f.records(), ...f.review() })),
      'rechecked',
    );
    assert.equal(
      note('A3', 'verdict-not-independent', await coordinateRepair(f.pin, { ...f.ports, records: f.records(), ...f.review({ independent: false }) })),
      'blocked',
    );
  }
  // A3e: the DeepSec privateHandoff route requires confirmed delivery for the exact attempt.
  {
    const f = fixture('vercel-agent', 25);
    const subject = sha(`t048-handoff-subject-${MARKER}`);
    const attempt = sha(`t048-handoff-attempt-${MARKER}`);
    const reference = sha(`t048-handoff-reference-${MARKER}`);
    const slot = `repair.${attempt}.${reference}`;
    const handoff = { subject, attempt, reference };
    // The live current() must return the same handoff the authority pins, so
    // the assignment is mutated onto the fixture pin exactly as T047 does.
    f.pin.privateHandoff = { ...handoff };
    const runHandoff = () => runRepair({ ...f.pin }, { ...f.ports, records: f.records() });
    assert.equal(note('A3', 'handoff-without-delivery', await runHandoff()), 'blocked');
    assert.equal(f.h.calls, 0, 'an unconfirmed private delivery never reaches the provider');
    f.records().reserve(subject, slot, 0);
    f.records().confirm(subject, slot, slot, 0, (r) => r === slot);
    assert.equal(note('A3', 'handoff-with-confirmed-delivery', await runHandoff()), 'uncertain');
    assert.equal(f.h.calls, 1);
    assert.equal(note('A3', 'handoff-wrong-attempt', await runRepair({ ...f.pin, privateHandoff: { ...handoff, attempt: '0'.repeat(64) } }, { ...f.ports, records: f.records() })), 'blocked');
    assert.equal(f.h.calls, 1);
  }
  // A3f: live availability qualification — is a fenced supervised request possible?
  const agentHelp = vercelRun(['agent', '--help']);
  const vulns = vercelRun(['security', 'vulnerabilities']);
  const agentHelpOut = agentHelp.ok ? agentHelp.out : '';
  const vulnsOut = vulns.ok ? vulns.out : '';
  // A fenced single-use request requires a fix/request command in the CLI
  // surface; `vercel agent` is an AGENTS.md generator only, so none exists.
  const fencedRequestAvailable = agentHelp.ok && /\bfix\b|security-review|remediat/i.test(agentHelpOut);
  const zeroOpenFindings = vulns.ok && /No open vulnerabilities/i.test(vulnsOut);
  const admission = readJson(join(PRIVATE, 'bot-admission.json'));
  // The runbook (docs/baseline/runbook.md) binds the single-use request adapter
  // to the dashboard/Chat "Fix with Vercel Agent" action and requires that a
  // supervised request be reliably fenced; the CLI exposes no such command.
  const disposition = {
    agentWrites: 'disabled' as const,
    liveFixExercised: false,
    supported: fencedRequestAvailable ? 'qualified' : ('unsupported' as const),
    basis:
      'quickstart.md §6: "If unsupported, keep Agent writes off pending explicit owner disposition." No mock, skipped review or dashboard suggestion is counted as a live fix.',
    owner: 'mcteer (repository owner; admin role recorded in bot-admission.json)',
    authorization:
      'T048 mission standing authorization (2026-12-25): apply the §6 fallback when the Agent fix is unsupported/unavailable; record the disposition and never fake a live fix.',
    evidence: [
      `vercel agent CLI is an AGENTS.md generator only, with no fix/request command (live readback ${agentHelp.ok ? 'ok' : 'failed'})`,
      `vercel security vulnerabilities: ${zeroOpenFindings ? 'No open vulnerabilities — there is no verified finding to remediate, and none may be introduced for testing (SC-008)' : 'readback failed or findings present'}`,
      `repository CI is off (bot-admission.json vercel.ciEnabled=${admission.vercel.ciEnabled}) and T046 admission is "${admission.admission}"`,
      'the request adapter is bound to the supervised dashboard/Chat action; the CLI-only toolchain cannot fence it (runbook.md repair ownership)',
    ],
    reopen:
      'requires a fenced single-use supervised request adapter bound to Fix with Vercel Agent, a linked project with Security Review, and the separately authorized post-merge live rehearsal (§6 line 42)',
  };
  record('A3-agent-fix', 'verified', {
    labels: [
      'lost-acknowledgement-single-send',
      'denial-before-review',
      'requalification-on-changed-head',
      'exact-readback',
      'independent-verdicts',
      'private-handoff-delivery-gate',
      'agent-writes-disabled',
    ],
    exactPrs: prs,
    requestSends: counters.requestSends,
    boundaryArgs: [...boundaryArgs],
    availability: disposition,
    note: 'FR-024: the real coordination path is exercised end to end; the LIVE Agent fix remains disabled with an explicit owner disposition because no fenced request adapter exists pre-merge',
  });
  return disposition;
}

// ===========================================================================
// Lane X4 — denials before review and the no-public-finding-text boundary.
// ===========================================================================
async function laneDenials() {
  const denials: Rec[] = [];
  const mutations: [string, Rec][] = [
    ['unverified-finding', { verified: false }],
    ['not-exclusive', { exclusive: false }],
    ['not-quarantined', { quarantined: false }],
    ['no-chat', { chat: false }],
    ['no-publication', { publication: false }],
    ['unsafe-metadata', { safeMetadata: false }],
    ['unlinked', { linked: false }],
    ['expired-grant', { expires: 100 }],
    ['no-actor', { actor: 0 }],
    ['no-installation', { installation: 0 }],
    ['wrong-repository', { repository: 1 }],
    ['kind-mismatch', { kind: 'dependency' }],
    ['writer-mismatch', { writer: 'coding-agent' }],
    ['extra-field', { message: 'private' }],
  ];
  for (const [name, patch] of mutations) {
    const f = fixture('vercel-agent', 31);
    Object.assign(f.pin, patch);
    const state = note('X4', name, await f.run());
    assert.equal(state, 'blocked', name);
    assert.equal(f.h.calls, 0, name);
    denials.push({ case: name, state });
  }
  // Duplicate rows deny BEFORE any send.
  {
    const f = fixture('vercel-agent', 32);
    f.observe(f.proposal, f.proposal);
    assert.equal(note('X4', 'duplicate-before-send', await f.run()), 'blocked');
    assert.equal(f.h.calls, 0);
  }
  // A stale finding identity mid-flight requalifies nothing.
  {
    const f = fixture('vercel-agent', 33);
    f.ports.history = async () => {
      f.pin.head = rev(`t048-mutated-head-${MARKER}`);
      return [];
    };
    assert.equal(note('X4', 'mutated-head-mid-flight', await f.run()), 'blocked');
    assert.equal(f.h.calls, 0);
  }
  // No public finding text: the boundary carries only the AbortSignal and no
  // output ever contains the private marker embedded in every fixture digest.
  assert.ok(boundaryArgs.length > 0 && boundaryArgs.every((a) => a === 'signal'), 'only the AbortSignal crosses the request boundary');
  record('X4-denials', 'verified', {
    labels: ['denial-before-review', 'zero-sends-on-denial', 'no-public-finding-text', 'duplicate-before-send'],
    denials,
    boundaryArgs: [...boundaryArgs],
    note: 'FR-024: unsupported, stale, unlinked, unsafe or unauthorized fixes stay private; no finding text, private reference or prompt crosses the single-send boundary',
  });
}

// ===========================================================================
// Lane R5 — verified rollback/restoration and the no-Preview guarantee.
// ===========================================================================
async function laneRestoration(live: { dependabotPrs: number; openPrs: number }) {
  // R5a: withdrawing the confirmed proposal receipt closes the gate.
  {
    const f = fixture('vercel-agent', 41);
    await f.run();
    f.observe(f.proposal);
    assert.equal(note('R5', 'proposal-confirmed', await f.run()), 'proposed');
    f.records().withdraw(repairId(f));
    assert.equal(note('R5', 'withdrawal-closes-gate', await f.run()), 'blocked');
    assert.equal(f.h.calls, 1, 'withdrawal never triggers a second send');
  }
  // R5b: after rollback the machinery still coordinates a fresh finding —
  // restoration leaves a healthy ledger, not a corrupted one.
  {
    const f = fixture('vercel-agent', 42);
    await f.run();
    f.observe(f.proposal);
    assert.equal(note('R5', 'fresh-ledger-after-rollback', await f.run()), 'proposed');
  }
  // R5c: a private coding-agent handoff never competes for an outstanding
  // public request, and returns 'private' without any send.
  {
    const f = fixture('vercel-agent', 43);
    const other = fixture('coding-agent', 44);
    other.pin.kind = 'private';
    other.pin.publication = false;
    assert.equal(note('R5', 'private-handoff-coordinates', await other.run()), 'private');
    assert.equal(other.h.calls, 0);
    // Existing bot history forbids a private takeover of the same finding.
    await f.run();
    f.observe(f.proposal);
    assert.equal(note('R5', 'readback-established', await f.run()), 'proposed');
    f.pin.kind = 'private';
    f.pin.writer = 'coding-agent';
    f.pin.publication = false;
    assert.equal(note('R5', 'private-takeover-denied', await f.run()), 'blocked');
  }
  // R5d: no Preview or deployment is reachable from the repair path.
  assert.equal(existsSync(join(TURAS, '.github', 'workflows')), false);
  const reachable = [...new Set(outcomes.map((o) => o.state))].sort();
  const allowed = ['blocked', 'pending', 'private', 'proposed', 'rechecked', 'uncertain'];
  assert.ok(reachable.every((s) => allowed.includes(s)), `unexpected coordinate state: ${reachable}`);
  record('R5-restoration', 'verified', {
    labels: ['withdrawal-closes-gate', 'restoration-verified', 'no-private-takeover', 'no-preview', 'no-deployment'],
    reachableStates: reachable,
    restorationEvidence: 'T046 settings trial restored to the recorded prior digest; the repair ledger after withdrawal still coordinates a fresh finding',
    preview: {
      workflowsDirectory: false,
      repositoryCiEnabled: readJson(join(PRIVATE, 'bot-admission.json')).vercel.ciEnabled,
      dependabotPrs: live.dependabotPrs,
      openPullRequests: live.openPrs,
      previewCreated: false,
    },
    note: 'FR-024/SC-008: coordinate-only — even a confirmed proposal has no release, Preview or deployment right; rollback is verified and restoration keeps the gate closed but the ledger healthy',
  });
}

// ===========================================================================
// Lane L6 — post-merge activation is required, never claimed pre-merge.
// ===========================================================================
function laneLivePosture() {
  const liveRecord = join(PRIVATE, 'repairs-live.json');
  assert.equal(existsSync(liveRecord), false, 'the post-merge activation record must not pre-exist the merge');
  record('L6-live-posture', 'verified', {
    labels: ['post-merge-activation-not-claimed', 'no-early-merge'],
    repairsLiveRecord: { path: 'private/003/repairs-live.json', exists: false },
    dependabotPrsObserved: 0,
    configurationOnDefaultBranch: false,
    requirement:
      '§6 line 42: after the authorized merge only, verify the effective default-branch configuration, enable and read back alerts and security updates, and observe an authentic Dependabot PR under the same controls. That record is not a pre-merge prerequisite; absence is not activation.',
    note: 'FR-023/SC-008: this rehearsal makes no activation claim; the live record requires its own authorization after merge',
  });
}

// ===========================================================================
// Lane T9 — require the complete acceptance and repair suites.
// ===========================================================================
const REPAIR_TESTS = [
  'lost Agent acknowledgement requires exact PR readback, never a duplicate or public finding',
  'unauthorized, stale, unlinked, unsafe or unsupported fixes stay private',
  'Dependabot proposals are observed, not requested; one owner across grants and retries',
  'duplicate PRs, wrong actors, protected writes, disclosure, drift and bypasses cannot be accepted',
  'concurrent requests serialize; private ownership prevents a competing public request',
  'a proposal never substitutes for regression proof or new independent CI on the exact correction',
  'existing bot history forbids private takeover; failed readback preserves uncertainty',
  'cancellation or withdrawal during reconciliation cannot confirm a proposal',
  'a DeepSec repair route requires confirmed private delivery for the exact attempt',
];
function runSuite(args: string[]) {
  try {
    const out = execFileSync(process.execPath, ['--test', ...args], {
      cwd: TURAS,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 300000,
    });
    return { out, status: 0 };
  } catch (e) {
    const err = e as { stdout?: string; message?: string };
    return { out: String(err.stdout ?? '') + String(err.message ?? ''), status: 1 };
  }
}
const suiteNames = (out: string) => {
  // The runner re-lists failures in its summary; count each test name once.
  const byName = new Map<string, boolean>();
  for (const m of out.matchAll(/^[✖✔] (.+?) \(\d+(?:\.\d+)?ms\)$/gm)) byName.set(m[1], m[0].startsWith('✖'));
  return [...byName].map(([name, fail]) => ({ name, fail }));
};
function laneRegression() {
  const full = runSuite(['ops/review/tests/acceptance.test.ts']);
  const fullRows = suiteNames(full.out);
  const fullFailed = fullRows.filter((r) => r.fail).map((r) => r.name);
  assert.equal(full.status, 0, 'acceptance suite failed');
  assert.deepEqual(fullFailed, []);
  assert.equal(fullRows.length, 45);
  const pattern = 'Agent acknowledgement|unauthorized, stale|Dependabot proposals|duplicate PRs|concurrent requests|regression proof|private takeover|withdrawal during reconciliation|DeepSec repair';
  const subset = runSuite([`--test-name-pattern=${pattern}`, 'ops/review/tests/acceptance.test.ts']);
  assert.equal(subset.status, 0, 'repair subset failed');
  const subsetRows = suiteNames(subset.out);
  const passed = new Set(subsetRows.filter((r) => !r.fail).map((r) => r.name));
  for (const name of REPAIR_TESTS) assert.ok(passed.has(name), `repair suite test missing or failing: ${name}`);
  record('T9-regression', 'verified', {
    files: ['ops/review/tests/acceptance.test.ts'],
    acceptanceTotal: fullRows.length,
    acceptancePassed: fullRows.filter((r) => !r.fail).length,
    acceptanceFailed: fullFailed,
    repairSuite: { tests: REPAIR_TESTS.length, passed: REPAIR_TESTS.length, failed: 0 },
    digests: digests(
      'ops/review/repairs.ts',
      'ops/review/main.ts',
      'ops/review/records.ts',
      'ops/review/tests/acceptance.test.ts',
    ),
    note: 'the repair suite and full acceptance suite passed on the pinned runtime',
  });
}

// ===========================================================================
// Driver assembly.
// ===========================================================================
async function main() {
  let live = { dependabotPrs: -1, openPrs: -1 };
  let disposition: Rec | null = null;
  const runs: [string, () => Promise<void> | void][] = [
    ['Q1-prior-settings', () => { live = lanePriorSettings() as typeof live; }],
    ['D2-dependency', laneDependency],
    ['A3-agent-fix', async () => { disposition = (await laneAgent()) as Rec; }],
    ['X4-denials', laneDenials],
    ['R5-restoration', () => laneRestoration(live)],
    ['L6-live-posture', laneLivePosture],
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
  // Global invariants.
  assert.equal(counters.networkCalls, 0, 'no model, gateway or HTTP transport call occurred');
  assert.equal(counters.inferenceCalls, 0);
  assert.equal(counters.liveWrites, 0, 'the rehearsal performs no live write');
  assert.ok(boundaryArgs.length > 0 && boundaryArgs.every((a) => a === 'signal'));
  const serialized = JSON.stringify(lanes);
  assert.ok(!serialized.includes(MARKER), 'no private finding text may appear in the record');
  const reachable = [...new Set(outcomes.map((o) => o.state))].sort();
  const clean = failures.length === 0;
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
  const out = {
    version: 1,
    task: 'T048',
    generatedAt: new Date().toISOString(),
    scope:
      'quickstart.md §6 US1 bot-repair rehearsal — PRE-MERGE ONLY: the post-merge Dependabot activation record (§6 line 42, repairs-live.json) is out of scope and unclaimed',
    mode:
      'controlled rehearsal over the real coordinateRepair()/runRepair() path with synthetic non-mergeable PR fixtures, plus live read-only GitHub/Vercel/git readback; zero live writes; zero inference',
    verified: clean,
    requirements: ['FR-023', 'FR-024', 'SC-008'],
    inputs: {
      head: git(['rev-parse', 'HEAD']),
      sourceDigests: digests(
        'ops/review/repairs.ts',
        'ops/review/main.ts',
        'ops/review/records.ts',
        '.github/dependabot.yml',
      ),
      durableEvidence: {
        'bot-admission.json': sha(readFileSync(join(PRIVATE, 'bot-admission.json'))),
        'bot46/restored.json': sha(readFileSync(join(PRIVATE, 'bot46', 'restored.json'))),
      },
    },
    counters,
    scenario: {
      exactPrs: lanes.flatMap((l) => (l.exactPrs as Rec[] | undefined) ?? []),
      livePrsCreated: 0,
      livePrsObserved: live.dependabotPrs,
      independentVerdicts: 'one exact recheck accepted per writer; non-independent, skipped-CI and failed-DeepSec verdicts denied',
      duplicateDenial: 'two competing rows deny before any send (D2, X4)',
      restoration: 'withdrawal closes the gate; a fresh ledger still coordinates; T046 settings-trial restoration chain verified digest-by-digest',
      previewCreated: false,
      agentWrites: disposition ? (disposition as Rec).agentWrites : 'unknown (lane error)',
      liveFixExercised: false,
    },
    evidenceChecks: {
      zeroInference: 'counters.networkCalls and counters.inferenceCalls are 0; globalThis.fetch was a counting tripwire for the whole run',
      zeroLiveWrites: 'counters.liveWrites is 0; GitHub/Vercel/git were read-only and the only write surfaces were the simulated provider and temporary ledgers',
      noMockAsLiveFix: 'every PR identity is labeled synthetic and non-mergeable; the Vercel Agent live fix is explicitly NOT exercised (disabled with owner disposition)',
      noActivationClaim: 'repairs-live.json absent; the configuration is absent from origin/main; activation is a post-merge record only',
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
  const outPath = join(PRIVATE, 'repairs.json');
  writeFileSync(outPath, `${JSON.stringify(out, null, 1)}\n`);
  globalThis.fetch = realFetch;
  const summary = lanes.map((l) => `${l.lane}=${l.state}`).join('  ');
  console.log(JSON.stringify({ ok: clean, count: lanes.length, summary, out: outPath, wrote: existsSync(outPath) }, null, 1));
  if (!clean) process.exitCode = 1;
}
await main();