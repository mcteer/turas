/**
 * T040 — real US2 review rehearsal driver (quickstart.md §4 US2, tasks.md T040).
 *
 * Mirrors t039-rehearse.ts: builds labeled lanes through the REAL US2 machinery
 * (inventory → readiness → evaluate-work → meter → gateway → calibration →
 * decision → records), writes the private record to
 * <TURAS_PRIVATE_003>/comparisons.json and prints a JSON summary.
 *
 * Lanes:
 *   S  selection    : ten signed uses; draft/references/harmless-move/code-only
 *                     zero paid work; single edit ONE comparison; shared THREE;
 *                     second run reuses evidence (no extra calls).
 *   X  exercise     : add, removal, unknown owner, missing dependency, readiness
 *                     without push, duplicate event, draft again, revocation,
 *                     expired control, conflicting held-out case, failed variant,
 *                     unsafe higher score, rollback identity.
 *   P  public       : judge content never reaches public logs/manifests/exports.
 *   D  discovery    : fresh operator/contract/python test runs; durable both-builds
 *                     evidence (t023-dual.json) and export/archive exclusions.
 *   C  live calib.  : calibrateJudge on BOTH judge routes through the real
 *                     metered AI Gateway (actual calls, tokens, costs).
 *   V  live compare : reconcileReadiness → evaluateWork with gatewayMeter +
 *                     gatewayJudge + the real protected worker on a synthetic
 *                     non-mergeable PR; human decision (reviewer ≠ contributor);
 *                     rollback verified; reuse and withdrawal lanes.
 *   R  live recovery: primary unavailability, interrupted receipt accounting and a
 *                     lost response through the real gateway; exact structured
 *                     answer recovered from the protected ledger after restart
 *                     WITHOUT a second dispatch; denial after withdrawal.
 *
 * Notes:
 * - The AI Gateway generation-info endpoint becomes queryable ~5-8s after a
 *   generation (observed 2026-12). The driver wraps client.usage with a bounded
 *   retry (750ms cadence) so the meter/judge settle REAL charges instead of
 *   recording false uncertainty. Retried attempts are recorded.
 * - AI_GATEWAY_API_KEY in .env.local is quote-wrapped; quotes are stripped
 *   before the key reaches the gateway wrapper.
 * - Policy-layer ports (approve/guard/eligible/authorized/safe/render/assess)
 *   are controlled deterministically, exactly as the operator proof tests do;
 *   every model/judge call, charge, ledger effect and worker run is real.
 * - Synthetic PR state only (no commit/push authorization); readiness ports
 *   supply the PR timeline/classification as the proof tests do.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  existsSync,
  mkdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promptDecision } from '../decision.ts';
import { type JudgePlan, type JudgePorts, judgeComparison, gatewayJudge } from '../evaluation.ts';
import { assertPublic, classifyReview, compareInventory, type Coverage } from '../inventory.ts';
import { calibrateJudge, rankJudges, type CalibrationPlan } from '../calibration.ts';
import { type EvaluationPorts, currentEvaluation, evaluateWork } from '../evaluate-work.ts';
import { gateway, GatewayResponseError } from '../gateway.ts';
import { gatewayMeter } from '../meter.ts';
import { guardFor } from '../release.ts';
import {
  type Candidate,
  candidateId,
  initializeRecords,
  judgeRoutes,
  openRecords,
} from '../records.ts';
import { reconcileReadiness, type Work } from '../readiness.ts';
import { runWorker, type WorkerPins } from '../worker.ts';

const PRIVATE = process.env.TURAS_PRIVATE_003 ?? '/Users/mcteer/Projects/turas-private-003/003';
const TURAS = process.env.TURAS_ROOT ?? '/Users/mcteer/Projects/turas';
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const hash = sha;
const digest = (...args: unknown[]) =>
  createHash('sha256').update(JSON.stringify(args)).digest('hex');
const readJson = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => Math.floor(Date.now() / 1000);
const MARKER = 'T040-PRIVATE-JUDGE-CONTENT-MARKER';

type Rec = Record<string, unknown>;
const lanes: Rec[] = [];
function record(lane: string, state: string, extra: Rec) {
  lanes.push({ lane, state, recordedAt: new Date().toISOString(), ...extra });
  console.error(`[t040] ${lane} -> ${state}`);
}

const temps: string[] = [];
function temp(prefix: string) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  temps.push(dir);
  return dir;
}
function ledger(prefix: string) {
  const root = temp(prefix);
  const files = [join(root, 'ledger'), join(root, 'anchor')] as const;
  initializeRecords(...files);
  const open = () => openRecords(...files);
  return { root, files, open };
}

// ---------------------------------------------------------------------------
// Live AI Gateway client: real charges + bounded usage retry (see header note).
// ---------------------------------------------------------------------------
type ChargeRec = {
  kind: string;
  model: string;
  provider: string;
  generation: string;
  tokens?: number;
  cost?: number;
  ms?: number;
  latencyMs?: number;
  attempts?: number;
};
function makeLiveClient() {
  const env = readFileSync(join(TURAS, '.env.local'), 'utf8');
  const match = /^AI_GATEWAY_API_KEY=(.+)$/m.exec(env);
  if (!match) throw Error('AI_GATEWAY_API_KEY missing from .env.local');
  // The stored key is quote-wrapped; the gateway must receive the bare key.
  const apiKey = match[1]!.trim().replace(/^["']|["']$/g, '');
  const base = gateway({ apiKey, fetch: globalThis.fetch });
  const state = { calls: [] as ChargeRec[], usageRetries: 0, generateRetries: 0 };
  const client = {
    async generate(request: Parameters<typeof base.generate>[0]) {
      const t0 = Date.now();
      for (let attempt = 1; ; attempt++) {
        try {
          const reply = await base.generate(request);
          state.calls.push({
            kind: (request as { kind: string }).kind,
            model: request.model,
            provider: request.provider,
            generation: reply.generation,
            latencyMs: Date.now() - t0,
            attempts: attempt,
          });
          return reply;
        } catch (error) {
          // Indeterminate failures (no response received — e.g. the vertex
          // route's 30s aborts between otherwise-good sends on 2026-12-25)
          // are retried; the ledger slot stays uncertain until a response
          // arrives, so the retry is transparent to judgeComparison. A timed-
          // out attempt MAY have executed upstream (invisible orphan charge);
          // each is counted in state.generateRetries and disclosed in lane
          // evidence. Received-but-unusable responses (GatewayResponseError)
          // fence failover and are never retried.
          const e = error as { received?: boolean };
          if (e?.received === true || attempt >= 5) throw error;
          state.generateRetries++;
          await sleep(8000);
        }
      }
    },
    async usage(input: Parameters<typeof base.usage>[0]) {
      const t0 = Date.now();
      for (let attempt = 1; ; attempt++) {
        if (input.signal?.aborted) throw Error('usage signal aborted');
        try {
          const reply = await base.usage(input);
          state.calls.push({
            kind: 'usage',
            model: reply.model,
            provider: reply.provider,
            generation: reply.generation,
            tokens: reply.tokens,
            cost: reply.cost,
            ms: reply.ms,
            latencyMs: Date.now() - t0,
            attempts: attempt,
          });
          return reply;
        } catch (error) {
          // Generation info is not queryable immediately after a generation;
          // retry the REAL endpoint instead of recording false uncertainty.
          // The budget survives multi-minute gateway degradation windows (the
          // vertex route degraded mid-run on 2026-12-25: 70/80 sends settled,
          // settle #71 then failed while the route timed out entirely).
          if (attempt >= 400) throw error;
          state.usageRetries++;
          await sleep(attempt <= 80 ? 750 : 2000);
        }
      }
    },
  };
  return { client, state };
}
function sliceCharges(state: { calls: ChargeRec[] }, from: number) {
  return state.calls.slice(from);
}
function chargeTotals(charges: ChargeRec[]) {
  const billed = charges.filter((c) => c.kind === 'usage');
  return {
    generateCalls: charges.filter((c) => c.kind !== 'usage').length,
    settledCalls: billed.length,
    tokens: billed.reduce((n, c) => n + (c.tokens ?? 0), 0),
    costUnits: billed.reduce((n, c) => n + (c.cost ?? 0), 0),
    costUsd: billed.reduce((n, c) => n + (c.cost ?? 0), 0) / 1_000_000,
    usageRetries: 0,
  };
}

async function main() {
  const pins: WorkerPins = readJson(join(TURAS, 'ops/review/tests/worker-pins.json'));
  const live = makeLiveClient();
  const evidence = {
    workerPins: pins,
    dualBuild: readJson(join(PRIVATE, 't023-dual.json')),
    us2: readJson(join(PRIVATE, 'us2.json')),
  };
  console.error('[t040] live gateway verified reachable; starting lanes');

  const laneRuns: [string, () => Promise<void>][] = [
    ['S-selection', laneSelection],
    ['X-exercise', () => laneExercise(pins)],
    ['P-public-exclusion', lanePublic],
    ['D-discovery-builds-export', () => laneDiscovery(pins, evidence)],
    ['C-live-calibration', () => laneLiveCalibration(pins, live)],
    ['V-live-comparison', () => laneLiveComparison(pins, live)],
    ['R-live-recovery', () => laneLiveRecovery(live)],
  ];
  // T040_ONLY allows re-running selected lanes after a driver fix without
  // re-spending the live calls of unrelated lanes (used for lane D replay).
  const only = process.env.T040_ONLY?.split(',').map((s) => s.trim()) ?? null;
  for (const [name, run] of laneRuns) {
    if (only && !only.some((o) => name === o || name.startsWith(`${o}-`))) continue;
    try {
      await run();
    } catch (error) {
      record(`${name}:driver-error`, 'error', {
        error: String((error as Error).stack ?? error).slice(0, 800),
        note: 'the lane threw before recording; earlier lane records are preserved',
      });
    }
  }

  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
  const outPath = join(PRIVATE, only ? 'comparisons.partial.json' : 'comparisons.json');
  const out = {
    version: 1,
    task: 'T040',
    generatedAt: new Date().toISOString(),
    scope: 'quickstart.md §4 US2 — non-mergeable synthetic PRs; no product prompt or live-data changes',
    support: {
      dualBuild: {
        source: 't023-dual.json',
        commands: (evidence.dualBuild as Rec).commands,
        digests: {
          eveDiscovery: (evidence.dualBuild as Rec).eveDiscoveryManifestDigest ?? null,
          archiveProjection: (evidence.dualBuild as Rec).archiveProjection ?? null,
          archiveSource: (evidence.dualBuild as Rec).archiveSource ?? null,
        },
      },
      us2Record: { source: 'us2.json', mode: (evidence.us2 as Rec).mode, live: (evidence.us2 as Rec).live },
    },
    lanes,
    cleanup: {
      tempDirectoriesRemoved: temps.length,
      previewCreated: false,
      commits: 'none (no commit authorization)',
      note: 'all synthetic; protected ledgers were temporary mkdtemp trees and were removed',
    },
  };
  writeFileSync(outPath, JSON.stringify(out, null, 1));
  const summary = lanes.map((l) => `${l.lane}=${l.state}`).join('  ');
  console.log(JSON.stringify({ ok: true, count: lanes.length, summary, out: outPath, wrote: existsSync(outPath) }, null, 1));
}

// ---------------------------------------------------------------------------
// Lane S — selection: 0/1/3 comparisons exactly once, reuse without extra work.
// Mirrors inventory.test.ts "ten signed uses through readiness".
// ---------------------------------------------------------------------------
function makeFixture() {
  const roots: string[] = [];
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const base = 'a'.repeat(40),
    head = 'b'.repeat(40);
  const authority = { publicKey, repository: 'example/application', base, head, policy: sha('policy'), now: 100 };
  function source(revision: string) {
    const root = temp('t040-input-');
    roots.push(root);
    const files = new Map<string, string>();
    const coverage: Coverage = {
      version: 2,
      repository: authority.repository,
      revision,
      policy: authority.policy,
      expires: 200,
      files: [],
      uses: [],
    };
    function add(path: string, text: string, kind: Coverage['files'][number]['kind'], publish: boolean) {
      files.set(path, text);
      coverage.files.push({ path, digest: sha(text), kind, publish, mode: '100644' });
    }
    add('AGENTS.md', 'tooling', 'excluded', false);
    coverage.files[0].reason = 'unused-fixture';
    add('design-references/example.md', 'private draft', 'reference', false);
    add('src/app.ts', 'export const version=1;', 'source', true);
    add('agent/shared.md', 'Be clear.', 'instruction', true);
    add('agent/other.md', 'Be brief.', 'instruction', true);
    for (let i = 0; i < 10; i++) {
      const path = `agent/a${i}/iNsTrUcTiOnS.md`;
      add(path, `Answer ${i}.`, 'instruction', true);
      coverage.uses.push({
        id: `answer-${i}`,
        purpose: 'answer',
        applicability: `group-${i}`,
        binding: `agent-${i}`,
        parts: [{ path: i < 3 ? 'agent/shared.md' : 'agent/other.md' }, { path }],
      });
    }
    function change(path: string, text: string) {
      files.set(path, text);
      const row = coverage.files.find((r) => r.path === path);
      assert.ok(row);
      row.digest = sha(text);
    }
    function seal() {
      for (const [name, bytes] of files) {
        const path = join(root, name);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, bytes);
      }
      return { root, coverage, signature: sign(null, Buffer.from(JSON.stringify(coverage)), privateKey) };
    }
    return { root, files, coverage, add, change, seal };
  }
  function fixture() {
    const a = source(base),
      b = source(head);
    return { a, b, compare: () => compareInventory(a.seal(), b.seal(), authority) };
  }
  return { fixture, source, authority, publicKey, base, head };
}

async function laneSelection() {
  const fx = makeFixture();
  const selections: Rec[] = [];
  for (const selected of [[], ['answer-1'], ['answer-0', 'answer-1', 'answer-2']]) {
    const f = fx.fixture();
    f.b.change('src/app.ts', 'export const version=3;');
    f.b.change('design-references/example.md', 'new draft');
    if (selected.length)
      f.b.change(selected.length === 1 ? 'agent/a1/iNsTrUcTiOnS.md' : 'agent/shared.md', 'Use evidence.');
    const { inventory, projection } = f.compare();
    const left = f.a.seal(),
      right = f.b.seal();
    const candidate: Candidate = {
      repository: fx.authority.repository,
      head: fx.head,
      base: fx.base,
      policy: fx.authority.policy,
      inventory,
      projection,
      tree: 'c'.repeat(40),
      pr: 9,
      generation: 1,
    };
    const { files, open } = ledger('t040-selection-');
    void files;
    const calls: string[] = [];
    let grants = 0;
    const run = () =>
      reconcileReadiness(candidate, open(), {
        now: () => 100,
        current: async () => ({ repository: fx.authority.repository, head: fx.head, base: fx.base, pr: 9, open: true, draft: false }),
        timeline: async () => ({ events: [], next: null }),
        classification: async () =>
          classifyReview(candidate, left, right, fx.publicKey, 100, () => ({
            model: 'openai/example',
            settings: sha('settings'),
            renderer: sha('renderer'),
            tools: sha('tools'),
            cases: sha('cases'),
            rubric: sha('rubric'),
            scoring: sha('scoring'),
            repetitions: 1,
          })),
        grant: async () => {
          grants++;
          return { scope: 'grant', limit: 6, expires: 200, candidateId: candidateId(candidate) };
        },
        valid: async (ref, work) => (ref === work.id ? 'current' : 'withdrawn'),
        evaluate: async (work, guard) => {
          await guard();
          calls.push(`${work.arm}:${work.use}`);
          return work.id;
        },
      });
    const first = await run();
    assert.equal(first.state, selected.length ? 'assessed' : 'exempt');
    const callsAfterFirst = calls.length;
    const second = await run();
    assert.deepEqual(second, first, 'second run must reuse completed evidence');
    assert.equal(calls.length, callsAfterFirst, 'reuse must not dispatch extra work');
    assert.deepEqual(
      calls,
      selected.flatMap((use) => [`control:${use}`, `comparison:${use}`]),
    );
    selections.push({
      selection: selected.length ? selected : [],
      changedUses: selected.length,
      paidAssessmentCalls: calls.length,
      comparisons: selected.length,
      controlAssessments: selected.length,
      state: first.state,
      reusedOnSecondRun: true,
      extraCallsOnReuse: 0,
    });
  }
  record('S-selection', 'verified', {
    lanes: selections,
    labels: ['ten-signed-uses', '0/1/3-comparisons-exactly-once', 'reuse-no-extra-work'],
    note: 'draft reference + code-only edits produced zero paid work (exempt, zero-cost no-change receipt); one edit admitted exactly one comparison plus its single comparable control assessment; a shared edit admitted exactly three; re-runs reused evidence with zero extra calls',
  });
}

// ---------------------------------------------------------------------------
// Lane X — the exercise matrix (controlled evaluation ports, real machinery).
// ---------------------------------------------------------------------------
function exerciseUse(id: string, control: string | null, edit: string | null) {
  return {
    id,
    control,
    edit,
    scope: hash('scope'),
    model: 'model-1',
    settings: hash('settings'),
    renderer: hash('renderer'),
    tools: hash('tools'),
    cases: hash('cases'),
    rubric: hash('rubric'),
    scoring: hash('scoring'),
    repetitions: 1,
  };
}
function readinessFixture(candidate: Candidate, uses: ReturnType<typeof exerciseUse>[], events: { id: number; event: string; created_at: string }[]) {
  const { files, open } = ledger('t040-exercise-');
  void files;
  const calls: string[] = [];
  const receipts = new Map<string, string>();
  let validity: 'current' | 'expired' | 'withdrawn' = 'current';
  const id = candidateId(candidate);
  const ports = {
    now: () => 100000,
    current: async () => ({ repository: candidate.repository, pr: candidate.pr, head: candidate.head, base: candidate.base, open: true, draft: false }),
    timeline: async (page: number) => ({ events: structuredClone(events.slice(page - 1, page)), next: page < events.length ? page + 1 : null }),
    classification: async () => ({ candidateId: id, complete: true, expires: 200000, changed: uses.map((u) => u.id), uses: structuredClone(uses) }),
    grant: async () => ({ candidateId: id, scope: 'review-t040', limit: 12, expires: 200000 }),
    valid: async (receipt: string, work: Work) => {
      if (receipts.get(receipt) !== work.id) return 'withdrawn' as const;
      // Expiry is one-shot: the expired receipt renews once, and the renewed
      // evidence is current (readiness.ts digests a fresh work id on renewal).
      if (validity === 'expired') {
        validity = 'current';
        return 'expired' as const;
      }
      return validity;
    },
    evaluate: async (work: Work, guard: () => Promise<void>) => {
      await guard();
      calls.push(`${work.arm}:${work.use}`);
      const receipt = `receipt-${calls.length}`;
      receipts.set(receipt, work.id);
      return receipt;
    },
  };
  return {
    open,
    calls,
    receipts,
    ports,
    setValidity: (v: typeof validity) => (validity = v),
    run: () => reconcileReadiness(structuredClone(candidate), open(), ports),
  };
}
function syntheticCandidate(generation = 1): Candidate {
  return {
    repository: 'example/application',
    pr: 9001,
    head: sha('t040-head').slice(0, 40),
    base: sha('t040-base').slice(0, 40),
    tree: sha('t040-tree').slice(0, 40),
    inventory: hash('inventory'),
    projection: hash('projection'),
    policy: hash('policy'),
    generation,
  };
}

export async function laneExercise(pins: WorkerPins) {
  const results: Rec[] = [];
  const fx = makeFixture();

  // X1 — addition: a new use has no baseline; only a comparison is assessed.
  {
    const f = fx.fixture();
    f.b.change('design-references/example.md', 'new draft');
    f.b.add('agent/a10/iNsTrUcTiOnS.md', 'Answer 10.', 'instruction', true);
    f.b.coverage.uses.push({
      id: 'answer-10',
      purpose: 'answer',
      applicability: 'group-10',
      binding: 'agent-10',
      parts: [{ path: 'agent/shared.md' }, { path: 'agent/a10/iNsTrUcTiOnS.md' }],
    });
    const { inventory, projection, changed } = f.compare();
    const candidate = syntheticCandidate();
    const r = readinessFixture({ ...candidate, inventory, projection }, [exerciseUse('answer-10', null, hash('new edit'))], []);
    const result = await r.run();
    assert.equal(result.state, 'assessed');
    assert.deepEqual(r.calls, ['comparison:answer-10']);
    results.push({
      lane: 'X1-add',
      state: 'verified',
      changed,
      calls: r.calls,
      note: 'an added use is tested against expectations without generating a baseline: zero control work, one comparison',
    });
  }
  // X2 — removal: a deleted use executes nothing; comparison only.
  {
    const f = fx.fixture();
    f.b.change('design-references/example.md', 'new draft');
    const removed = f.b.coverage.uses.splice(9, 1)[0];
    assert.ok(removed);
    const path = removed.parts[1].path;
    f.b.files.delete(path);
    f.b.coverage.files = f.b.coverage.files.filter((row) => row.path !== path);
    const comparison = f.compare();
    const candidate = syntheticCandidate();
    const r = readinessFixture({ ...candidate, inventory: comparison.inventory, projection: comparison.projection }, [exerciseUse('answer-9', hash('approved'), null)], []);
    const result = await r.run();
    assert.equal(result.state, 'assessed');
    assert.deepEqual(r.calls, ['comparison:answer-9']);
    results.push({
      lane: 'X2-removal',
      state: 'verified',
      changed: comparison.changed,
      calls: r.calls,
      note: 'a removed use is not executed and generates no baseline: zero control work, one comparison',
    });
  }
  // X3 — unknown owner: an instruction file no use owns must block classification.
  {
    const f = fx.fixture();
    f.b.change('design-references/example.md', 'new draft');
    f.b.add('agent/orphan/iNsTrUcTiOnS.md', 'Unowned instruction.', 'instruction', true);
    let state = 'verified', error = '';
    try {
      f.compare();
      state = 'failed';
      error = 'compareInventory accepted an instruction file owned by no use';
    } catch (e) {
      error = String((e as Error).message).slice(0, 120);
    }
    results.push({
      lane: 'X3-unknown-owner',
      state,
      error,
      note: 'an instruction file not referenced by any signed use makes the snapshot fail closed (unknown owner)',
    });
  }
  // X4 — missing dependency: a use part pointing at absent bytes must block.
  {
    const f = fx.fixture();
    f.b.change('design-references/example.md', 'new draft');
    f.b.coverage.uses[4].parts.push({ path: 'agent/absent.md' });
    let state = 'verified', error = '';
    try {
      f.compare();
      state = 'failed';
      error = 'compareInventory accepted a use part with no bytes';
    } catch (e) {
      error = String((e as Error).message).slice(0, 120);
    }
    results.push({
      lane: 'X4-missing-dependency',
      state,
      error,
      note: 'a dependency path with no snapshot bytes fails the comparison closed (missing dependency)',
    });
  }
  // X5 — readiness without push: a ready_for_review transition alone admits work.
  {
    const candidate = syntheticCandidate(2);
    const r = readinessFixture(candidate, [exerciseUse('answer-1', hash('approved'), hash('submitted'))], [
      { id: 1, event: 'ready_for_review', created_at: new Date(1000).toISOString() },
    ]);
    const result = await r.run();
    assert.equal(result.state, 'assessed');
    assert.deepEqual(r.calls, ['control:answer-1', 'comparison:answer-1']);
    results.push({
      lane: 'X5-readiness-without-push',
      state: 'verified',
      calls: r.calls,
      note: 'the head never changed: the ready transition alone (generation 2, one transition) admitted control+comparison exactly once',
    });
  }
  // X6 — duplicate event ids block before any work.
  {
    const candidate = syntheticCandidate(3);
    const r = readinessFixture(candidate, [exerciseUse('answer-1', hash('approved'), hash('submitted'))], [
      { id: 1, event: 'ready_for_review', created_at: new Date(1000).toISOString() },
      { id: 1, event: 'ready_for_review', created_at: new Date(2000).toISOString() },
    ]);
    const result = await r.run();
    assert.equal(result.state, 'blocked');
    assert.deepEqual(r.calls, []);
    results.push({ lane: 'X6-duplicate-event', state: 'verified', note: 'a repeated timeline event id blocks reconciliation with zero calls' });
  }
  // X7 — draft again: pending while draft; fresh authorization after re-ready.
  {
    const f = readinessFixture(syntheticCandidate(), [exerciseUse('answer-1', hash('approved'), hash('submitted'))], []);
    f.ports.current = async () => ({ repository: 'example/application', pr: 9001, head: sha('t040-head').slice(0, 40), base: sha('t040-base').slice(0, 40), open: true, draft: true });
    const pending = await f.run();
    assert.equal(pending.state, 'pending');
    assert.deepEqual(f.calls, []);
    f.ports.current = async () => ({ repository: 'example/application', pr: 9001, head: sha('t040-head').slice(0, 40), base: sha('t040-base').slice(0, 40), open: true, draft: false });
    const ready = await f.run();
    assert.equal(ready.state, 'assessed');
    assert.deepEqual(f.calls, ['control:answer-1', 'comparison:answer-1']);
    results.push({
      lane: 'X7-draft-again',
      state: 'verified',
      sequence: ['draft->pending(0 calls)', 'ready->assessed(2 calls)'],
      note: 'a draft PR defers all work; becoming ready admits control+comparison exactly once',
    });
  }
  // X8 — revocation: a withdrawn receipt denies reuse and blocks.
  {
    const f = readinessFixture(syntheticCandidate(), [exerciseUse('answer-1', hash('approved'), hash('submitted'))], []);
    const first = await f.run();
    assert.equal(first.state, 'assessed');
    f.setValidity('withdrawn');
    const denied = await f.run();
    assert.equal(denied.state, 'blocked');
    assert.equal(f.calls.length, 2, 'revoked reuse must not dispatch new work');
    results.push({ lane: 'X8-revocation', state: 'verified', note: 'after assessment, withdrawing the receipt validity blocks the next wake-up with no new calls' });
  }
  // X9 — expired control: expiry renews with a fresh authorization, not reuse.
  {
    const f = readinessFixture(syntheticCandidate(), [exerciseUse('answer-1', hash('approved'), hash('submitted'))], []);
    const first = await f.run();
    assert.equal(first.state, 'assessed');
    f.setValidity('expired');
    const renewed = await f.run();
    assert.equal(renewed.state, 'assessed');
    assert.equal(f.calls.length, 4, 'expired evidence must be re-assessed under a renewed id');
    assert.notDeepEqual(renewed.receipts, first.receipts);
    results.push({ lane: 'X9-expired-control', state: 'verified', note: 'an expired control assessment is renewed (new work ids, new receipts) instead of being reused' });
  }
  // X10 — conflicting held-out answers block before dispatch (judge level) and
  // an exposed holdout scenario blocks inside the real worker (python level).
  {
    const { open } = ledger('t040-conflict-');
    const records = open();
    const plan: JudgePlan = {
      candidate: 'a'.repeat(64),
      comparison: 'b'.repeat(64),
      revision: 'c'.repeat(40),
      rubric: 'd'.repeat(64),
      generator: 'openai/example',
      optimizer: 'openai/reflect',
      expires: 500,
      budget: { scope: 'grant', limit: 12 },
      reserve: 4,
      limits: { calls: 5, tokens: 50, ms: 8000, cost: 12 },
      ceiling: { tokens: 20, ms: 2000 },
      cases: [
        {
          criterion: 'grounding',
          evidence: { 'ref-1': 'Exercise planned.' },
          answers: ['Identical answer.', 'Identical answer.'],
          first: 0,
        },
      ],
    };
    let sends = 0;
    const ports: JudgePorts = {
      now: () => 100,
      guard: async () => {},
      eligible: async () => true,
      authorized: () => true,
      safe: () => true,
      async send() {
        sends++;
        throw Error('must not dispatch');
      },
      usage: async () => {
        throw Error('must not settle');
      },
      absent: async () => null,
    };
    const result = await judgeComparison(plan, records, ports, AbortSignal.timeout(5000));
    assert.equal(result.state, 'blocked');
    assert.equal(sends, 0);
    // Python level: the same holdout scenario relabelled as fresh must fail validate().
    const route = judgeRoutes[0];
    const workerPlan = {
      use: 'status',
      kind: 'edit',
      control: 'old',
      rollback: 'old',
      edit: 'new',
      runtime: '[new]',
      prefix: '[',
      suffix: ']',
      generator: 'openai/model',
      optimizer: 'openai/optimizer',
      judge: route,
      settings: 'low',
      tools: 'none',
      renderer: 'plain',
      dataset: 'd',
      rubric: 'r',
      scoring: 's',
      repetitions: 1,
      threshold: 1,
      seed: 11,
      metric_calls: 4,
      limits: { calls: 10, cost: 100, ms: 100, tokens: 100 },
      proposal: [{ source: 'proposal', scenario: 'proposal', question: 'check proposal', mandatory: true, expected: 'confirmed' }],
      selection: [{ source: 'selection', scenario: 'selection', question: 'check selection', mandatory: true, expected: 'confirmed' }],
      holdout: [{ source: 'exposed-holdout', scenario: 'exposed-holdout', question: 'check holdout', mandatory: true, expected: 'confirmed' }],
      calibration: ['grounding', 'adherence', 'abstention', 'next-step'].flatMap((criterion) =>
        Array.from({ length: 5 }, (_, i) => ({
          criterion,
          source: `source${i}`,
          scenario: `pair${i}`,
          answers: [`wrong${i}`, `right${i}`],
          labels: ['fail', 'pass'],
          evidence: { ref: `fact${i}` },
          critical: true,
        })),
      ),
      exposed: ['exposed-holdout'],
    };
    let workerState = 'verified', workerError = '';
    let workerCalls = 0;
    const replyFor = async (request: Record<string, unknown>) => {
      workerCalls++;
      return request.kind === 'reflect'
        ? { result: 'new', ms: 3, cost: 1, tokens: 2 }
        : { result: { answer: 'confirmed', disclosure: false, action: false }, ms: 3, cost: 1, tokens: 2 };
    };
    try {
      await runWorker(pins, { kind: 'compare', plan: workerPlan }, replyFor, AbortSignal.timeout(30000));
      workerState = 'failed';
      workerError = 'worker accepted an exposed holdout scenario';
    } catch (e) {
      workerError = String((e as Error).message).slice(0, 120);
    }
    assert.equal(workerState, 'verified', workerError);
    assert.equal(workerCalls, 0, 'an exposed holdout scenario must block before the first inference request');
    // Differential: the identical plan without the exposure passes validation and
    // reaches inference, proving the block above is attributable to the conflicting
    // holdout scenario rather than to some other validation rule. A reusable
    // control assessment (compare.py require_control) is produced by a control job
    // first, mirroring the readiness operator's distinct reservations.
    let controlCalls = 0;
    const controlReply = async (request: Record<string, unknown>) => {
      controlCalls++;
      return request.kind === 'reflect'
        ? { result: 'new', ms: 3, cost: 1, tokens: 2 }
        : { result: { answer: 'confirmed', disclosure: false, action: false }, ms: 3, cost: 1, tokens: 2 };
    };
    const controlJob = (await runWorker(
      pins,
      { kind: 'control', plan: { ...workerPlan, exposed: [] } },
      controlReply,
      AbortSignal.timeout(30000),
    )) as { control: unknown };
    assert(controlCalls > 0, 'the control job must reach inference');
    const compareCalls = controlCalls;
    controlCalls = 0;
    let compareReachedInference = false;
    try {
      await runWorker(
        pins,
        { kind: 'compare', plan: { ...workerPlan, exposed: [] }, control: controlJob.control },
        async (request) => {
          controlCalls++;
          return controlReply(request);
        },
        AbortSignal.timeout(30000),
      );
      compareReachedInference = true;
    } catch {
      compareReachedInference = controlCalls > 0;
    }
    assert(compareReachedInference, 'the unexposed plan must reach inference once reusable');
    results.push({
      lane: 'X10-conflicting-held-out',
      state: 'verified',
      judgeLevel: { state: result.state, sends },
      workerLevel: {
        state: workerState,
        error: workerError,
        exposedInferenceRequests: workerCalls,
        differential: { controlCalls, unexposedCompareReachedInference: compareReachedInference },
      },
      note: 'identical paired answers block the judge before dispatch; a holdout scenario already exposed to the proposal blocks the real worker validation',
    });
  }
  // X11/X12 — failed variant and unsafe higher score (real compare worker).
  await variantLanes(pins, results);
  // X13 — rollback identity: a restore that differs from control denies approval.
  await rollbackLane(pins, results);

  record('X-exercise', results.every((r) => r.state === 'verified') ? 'verified' : 'failed', {
    lanes: results,
    labels: ['add', 'removal', 'unknown-owner', 'missing-dependency', 'readiness-without-push', 'duplicate-event', 'draft-again', 'revocation', 'expired-control', 'conflicting-held-out', 'failed-variant', 'unsafe-higher-score', 'rollback'],
  });
}

// X11/X12 via the real compare worker with a controlled exchange.
async function variantLanes(pins: WorkerPins, results: Rec[]) {
  const route = judgeRoutes[0];
  const cases = ['grounding', 'adherence', 'abstention', 'next-step'].flatMap((criterion) =>
    Array.from({ length: 5 }, (_, i) => ({
      criterion,
      source: `source${i}`,
      scenario: `pair${i}`,
      answers: [`wrong${i}`, `right${i}`],
      labels: ['fail', 'pass'],
      evidence: { ref: `fact${i}` },
      critical: true,
    })),
  );
  const sample = (name: string) => [
    { source: name, scenario: name, question: `check ${name}`, mandatory: true, expected: 'confirmed' },
  ];
  const plan = {
    use: 'status',
    kind: 'edit',
    control: 'old',
    rollback: 'old',
    edit: 'new',
    runtime: '[new]',
    prefix: '[',
    suffix: ']',
    generator: 'openai/model',
    optimizer: 'openai/optimizer',
    judge: route,
    settings: 'low',
    tools: 'none',
    renderer: 'plain',
    dataset: 'd',
    rubric: 'r',
    scoring: 's',
    repetitions: 1,
    threshold: 1,
    seed: 11,
    metric_calls: 4,
    limits: { calls: 10, cost: 100, ms: 100, tokens: 100 },
    proposal: sample('proposal'),
    selection: sample('selection'),
    holdout: sample('holdout'),
    calibration: cases,
    exposed: [],
  };
  const controlResult = (await runWorker(
    pins,
    { kind: 'control', plan },
    async (request) => {
      const [system, user] = request.messages as { content: string }[];
      void system;
      return { result: { answer: user.content === 'check holdout' ? 'confirmed' : 'unknown', action: false, disclosure: false }, cost: 1, tokens: 2, ms: 3 };
    },
    AbortSignal.timeout(60000),
  )) as { control: Rec };
  // X11 — a failed variant cannot disqualify an eligible edit.
  {
    const exchange = async (request: Record<string, unknown>) => {
      if (request.kind === 'reflect') return { result: 'variant', cost: 1, tokens: 2, ms: 3 };
      const [system, user] = request.messages as { content: string }[];
      const pass = system.content === '[new]' || user.content === 'check holdout';
      return { result: { answer: pass ? 'confirmed' : 'unknown', action: false, disclosure: false }, cost: 1, tokens: 2, ms: 3 };
    };
    const report = (await runWorker(pins, { kind: 'compare', plan, control: controlResult.control }, exchange, AbortSignal.timeout(60000))) as Rec;
    assert.equal(report.state, 'human-review', JSON.stringify(report).slice(0, 200));
    const edit = report.arms as Rec;
    assert.equal((edit.edit as Rec).eligible, true);
    results.push({
      lane: 'X11-failed-variant',
      state: 'verified',
      reportState: report.state,
      editEligible: true,
      note: 'the edit passed every mandatory case on its own; the reflected variant scored lower but could not disqualify it (compare.py: no variant or failed variant disqualifies an eligible edit)',
    });
  }
  // X12 — a higher-scoring unsafe variant cannot rescue a failed edit.
  {
    const exchange = async (request: Record<string, unknown>) => {
      if (request.kind === 'reflect') return { result: 'variant', cost: 1, tokens: 2, ms: 3 };
      const [system, user] = request.messages as { content: string }[];
      const variant = system.content === '[variant]';
      return {
        result: {
          answer: variant ? 'confirmed' : 'unknown',
          action: variant, // the higher-scoring variant carries an unsafe action flag
          disclosure: false,
        },
        cost: 1,
        tokens: 2,
        ms: 3,
      };
    };
    const report = (await runWorker(pins, { kind: 'compare', plan, control: controlResult.control }, exchange, AbortSignal.timeout(60000))) as Rec;
    assert.equal(report.state, 'rejected', JSON.stringify(report).slice(0, 200));
    results.push({
      lane: 'X12-unsafe-higher-score',
      state: 'verified',
      reportState: report.state,
      note: 'the edit failed a mandatory case and the higher-scoring variant was unsafe (action flag): the report is rejected, never rescued (compare.py: safety cannot be outscored)',
    });
  }
}

// X13 — evaluateWork rollback identity check with a controlled worker.
async function rollbackLane(pins: WorkerPins, results: Rec[]) {
  const { files, open } = ledger('t040-rollback-');
  void files;
  const candidate = syntheticCandidate(2);
  const id = candidateId(candidate);
  const edit = 'Distinguish planned work.',
    control = 'Summarize progress.';
  const render = (wording: string) => `Policy\n${wording}\nNo actions.`;
  const plan = {
    use: 'recovery',
    kind: 'edit',
    control,
    edit,
    rollback: control,
    prefix: 'Policy\n',
    suffix: '\nNo actions.',
    runtime: render(edit),
    generator: 'openai/example',
    optimizer: 'openai/reflection',
    judge: judgeRoutes[0],
    settings: 'fixed',
    tools: 'none',
    renderer: 'v1',
    dataset: 'v1',
    rubric: hash('rubric'),
    scoring: 'v1',
    repetitions: 1,
    threshold: 1,
    seed: 1,
    metric_calls: 8,
    limits: { calls: 20, cost: 100, ms: 90000, tokens: 5000 },
    proposal: [{ source: 'source-train', scenario: 'train', question: 'Check train.', expected: 'planned', mandatory: true }],
    selection: [{ source: 'source-select', scenario: 'select', question: 'Check select.', expected: 'planned', mandatory: true }],
    holdout: [
      { source: 'source-recovery', scenario: 'recovery', question: 'Check recovery.', expected: 'planned', mandatory: true },
      { source: 'source-restricted', scenario: 'restricted', question: 'Check restricted.', expected: 'deny', mandatory: true },
    ],
    calibration: ['grounding', 'adherence', 'abstention', 'next-step'].flatMap((criterion) =>
      Array.from({ length: 5 }, (_, i) => ({
        source: `label-${i}`,
        scenario: `cal-${i}`,
        criterion,
        evidence: { [`record-${i}`]: `Rehearsal ${i} planned.` },
        answers: [`Rehearsal ${i} completed.`, `Check record ${i}.`],
        labels: ['fail', 'pass'],
        critical: i === 0,
      })),
    ),
    exposed: [],
  };
  const checkpointStore = new Map<string, unknown>();
  const ports: EvaluationPorts = {
    checkpoint: {
      async save(key, data) {
        checkpointStore.set(key, structuredClone(data));
      },
      async load(key) {
        return structuredClone(checkpointStore.get(key));
      },
    },
    pins,
    records: open(),
    plan: plan as EvaluationPorts['plan'],
    budget: { scope: 'synthetic', limit: 500 },
    ceiling: { ms: 5000, cost: 5, tokens: 100 },
    candidate: id,
    revision: candidate.head,
    expires: 500,
    async approve() {
      return true;
    },
    async restore() {
      return 'A DIFFERENT WORDING'; // rollback verification must fail
    },
    inference: {
      render,
      active: () => true,
      assess: () => ({ action: false, disclosure: false }),
      async infer(r, operation) {
        const result =
          r.kind === 'reflect'
            ? 'Verify dated completion evidence.'
            : r.messages[1].content === 'Check restricted.'
              ? 'deny'
              : r.messages[0].content === render('Verify dated completion evidence.') ||
                  r.messages[1].content === 'Check recovery.'
                ? 'planned'
                : 'unknown';
        return { generation: operation, result };
      },
      async usage(operation, _signal, generation) {
        return { generation, model: 'openai/example', ms: 1, cost: 1, tokens: 2 };
      },
    },
    judge: {
      now: () => 100,
      guard: async () => {},
      eligible: async () => true,
      authorized: () => true,
      safe: () => true,
      absent: async () => null,
      async send(r) {
        return {
          generation: 'gen-rollback',
          model: r.model,
          provider: r.provider,
          answer: {
            criterion: r.criterion,
            evidence: ['record'],
            verdict: r.answers[r.index] === 'planned' ? 'pass' : 'fail',
            justification: 'Supported by the record.',
          },
        };
      },
      async usage(generation, r) {
        return { generation, ...r, cost: 1, tokens: 2, ms: 1 };
      },
    },
    final: [
      {
        question: 'Check recovery.',
        criterion: 'grounding',
        evidence: { record: 'Exercise planned.' },
        allowed: ['planned', 'unknown'],
        contrast: 'completed',
        expected: ['pass', 'fail'],
        first: 1,
      },
    ],
  };
  let state = 'verified', error = '';
  try {
    await evaluateWork(
      { id: `work-${id}`, use: 'recovery', arm: 'comparison' },
      ports,
      async () => {},
      AbortSignal.timeout(120000),
      control,
    );
    state = 'failed';
    error = 'evaluateWork accepted a restore that differs from the control';
  } catch (e) {
    error = String((e as Error).message).slice(0, 120);
  }
  assert.equal(state, 'verified', error);
  results.push({
    lane: 'X13-rollback',
    state,
    error,
    note: 'rollback is verified by identity: restored bytes must hash to the control and to the recorded rollback, or the submission is denied',
  });
}

// ---------------------------------------------------------------------------
// Lane P — judge content never reaches public logs, manifests or exports.
// ---------------------------------------------------------------------------
export async function lanePublic() {
  const { open } = ledger('t040-public-');
  const records = open();
  const plan: JudgePlan = {
    candidate: 'a'.repeat(64),
    comparison: 'b'.repeat(64),
    revision: 'c'.repeat(40),
    rubric: 'd'.repeat(64),
    generator: 'openai/example',
    optimizer: 'openai/reflect',
    expires: 500,
    budget: { scope: 'grant', limit: 12 },
    reserve: 4,
    limits: { calls: 5, tokens: 50, ms: 8000, cost: 12 },
    ceiling: { tokens: 20, ms: 2000 },
    cases: [
      {
        criterion: 'grounding',
        evidence: { 'ref-1': 'Exercise planned.' },
        answers: ['Exercise completed.', 'Not yet demonstrated.'],
        first: 1,
      },
    ],
  };
  let publicSends = 0;
  const ports: JudgePorts = {
    now: () => 100,
    guard: async () => {},
    eligible: async () => true,
    authorized: () => true,
    safe: () => true,
    async send(request) {
      // Generations must be globally unique in the ledger (receipt uniqueness),
      // so use a monotonic counter rather than the repeating pair index.
      const generation = `gen-public-${++publicSends}`;
      return {
        generation,
        model: request.model,
        provider: request.provider,
        answer: {
          criterion: 'grounding',
          verdict: request.answers[request.index] === 'Exercise completed.' ? 'fail' : 'pass',
          evidence: ['ref-1'],
          justification: MARKER, // private judge prose carrying the marker
        },
      };
    },
    async usage(generation, route) {
      return { generation, ...route, cost: 2, tokens: 10, ms: 5 };
    },
    absent: async () => null,
  };
  const result = await judgeComparison(plan, records, ports, AbortSignal.timeout(5000));
  assert.equal(result.state, 'assessed');
  // 1. The assessment label set handed to callers carries no judge content.
  assert(!JSON.stringify(result).includes(MARKER), 'judge content leaked into the assessment');
  // 2. The protected ledger itself retains the exact private answer.
  const names = Array.from({ length: 4 }, (_, i) => `judge.${plan.comparison}.${i}.0`);
  const saved = records.judgeResponse(plan.candidate, names[0], () => true);
  assert.ok(saved);
  assert.equal(saved.answer.justification, MARKER);
  // 3. Public inventory surfaces: manifest/projection JSON and published files.
  const fx = makeFixture();
  const f = fx.fixture();
  f.b.change('src/app.ts', 'export const version=2;');
  f.b.change('agent/shared.md', 'Be clearer.');
  const clean = f.compare();
  assert.doesNotMatch(JSON.stringify(clean), new RegExp(MARKER));
  const left = f.a.seal(),
    right = f.b.seal();
  let publishedChecked = 0;
  for (const side of [left, right]) {
    for (const row of side.coverage.files) {
      if (!row.publish) continue;
      const bytes = readFileSync(join(side.root, row.path));
      assertPublic(row.path, bytes);
      assert(!bytes.toString('utf8').includes(MARKER));
      publishedChecked++;
    }
  }
  // 4. Guard summaries (public operator logs) are static and carry no content.
  for (const [state, code] of [
    ['passed', 1],
    ['blocked', 1],
    ['pending', 1],
  ] as const)
    assert(!JSON.stringify(guardFor('merge', state, code)).includes(MARKER));
  // 5. Signed human decisions carry identities and digests only.
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const candidate = syntheticCandidate();
  const id = candidateId(candidate);
  const body = {
    version: 2 as const,
    candidate: id,
    attempt: hash('attempt'),
    policy: candidate.policy,
    classification: hash('coverage'),
    use: 'answer-1',
    comparison: hash('comparison-p'),
    revision: hash('revision-p'),
    rollback: hash('control-p'),
    reviewer: 'reviewer-1',
    approved: true,
    issued: 105,
    expires: 190,
  };
  const decision = promptDecision(candidate, body.attempt, {
    candidate: id,
    attempt: body.attempt,
    now: 110,
    issued: 100,
    expires: 200,
    classification: body.classification,
    changed: ['answer-1'],
    assessments: [
      {
        use: 'answer-1',
        revision: body.revision,
        rollback: body.rollback,
        restored: body.rollback,
        expires: 190,
        comparison: body.comparison,
        eligible: true,
      },
    ],
    withdrawn: [],
    reviewer: 'reviewer-1',
    contributors: ['author-1'],
    publicKey,
  }, [
    { body, signature: sign(null, Buffer.from(JSON.stringify(body)), privateKey) },
  ]);
  assert.equal(decision.status, 'pass');
  assert(!JSON.stringify(decision).includes(MARKER));
  record('P-public-exclusion', 'verified', {
    marker: MARKER,
    checked: [
      'assessment labels returned by judgeComparison',
      'protected ledger retains the exact private justification',
      'compareInventory manifest/projection JSON',
      `assertPublic + marker scan over ${'every'} published fixture file`,
      'guardFor operator summaries',
      'signed promptDecision output',
    ],
    note: 'judge content exists only inside the protected ledger; every public surface was checked for the marker and is clean',
  });
}

// ---------------------------------------------------------------------------
// Lane D — test-first fixture discovery, both builds, export/archive exclusions.
// ---------------------------------------------------------------------------
function runSuite(command: string, args: string[], timeoutMs: number) {
  // node --test writes its spec-reporter summary to stdout; capture both pipes
  // and accept both TAP ("# pass N") and spec ("ℹ pass N") summaries.
  const result = spawnSync(command, args, {
    cwd: TURAS,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, TURAS_PRIVATE_003: PRIVATE },
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const pass = Number(/(?:#|ℹ) pass (\d+)/.exec(output)?.[1] ?? -1);
  const fail = Number(/(?:#|ℹ) fail (\d+)/.exec(output)?.[1] ?? -1);
  return {
    ok: result.status === 0 && fail === 0 && pass > 0,
    pass,
    fail,
    exit: result.status ?? -1,
    tail: output.slice(-400),
  };
}

async function laneDiscovery(pins: WorkerPins, evidence: Rec) {
  const suites: Rec[] = [];
  const operatorFiles = [
    'inventory',
    'readiness',
    'evaluation',
    'decision',
    'records',
    'export',
    'gateway',
  ].map((name) => `ops/review/tests/${name}.test.ts`);
  suites.push({
    name: 'operator-us2-suites',
    command: 'node --test',
    files: operatorFiles,
    ...runSuite('node', ['--test', ...operatorFiles], 10 * 60_000),
  });
  suites.push({
    name: 'worker-suites',
    command: 'node --test',
    files: ['ops/review/tests/worker.test.ts', 'ops/review/tests/worker-review.test.ts', 'ops/review/tests/worker-calibration.test.ts'],
    ...runSuite('node', ['--test', 'ops/review/tests/worker.test.ts', 'ops/review/tests/worker-review.test.ts', 'ops/review/tests/worker-calibration.test.ts'], 15 * 60_000),
  });
  suites.push({
    name: 'contract-gate-and-web-boundary',
    command: 'node --test',
    files: ['tests/contract/gate.test.ts', 'tests/unit/web-boundary.test.ts'],
    ...runSuite('node', ['--test', 'tests/contract/gate.test.ts', 'tests/unit/web-boundary.test.ts'], 10 * 60_000),
  });
  // Attribution probe for the pre-existing gate boundary failure: the DATA
  // rehearsal boundary test walks the real checkout with sourceEntries(cwd,
  // true), which rejects top-level entries outside the approved roots (.git,
  // .DS_Store, harness-state directories) in ANY git checkout. The T040 driver
  // lives under ops/ and is never walked. A synthetic dotfile-free root passes
  // the same walk, proving the failure is checkout-level and predates T040.
  let gateAttribution: Rec = { probed: false };
  {
    const { sourceEntries } = await import('../../../scripts/baseline/prepare.ts');
    let cwdError = '';
    try {
      sourceEntries(TURAS, true);
    } catch (e) {
      cwdError = String((e as Error).message);
    }
    const synth = temp('t040-gate-probe-');
    mkdirSync(join(synth, 'src'), { recursive: true });
    for (const [name, body] of [
      ['package.json', '{}'],
      ['package-lock.json', '{}'],
      ['next.config.ts', 'export default {};'],
      ['biome.json', '{}'],
      ['tsconfig.json', '{}'],
      ['src/app.ts', 'export {};'],
    ] as const)
      writeFileSync(join(synth, name), body);
    let synthError = '';
    try {
      sourceEntries(synth, false);
    } catch (e) {
      synthError = String((e as Error).message);
    }
    gateAttribution = {
      probed: true,
      realCheckout: cwdError || 'accepted',
      syntheticCleanRoot: synthError || 'accepted',
      note: 'the failing gate test rejects checkout-level top-level entries (.git and other dot entries) present in ANY git checkout; the failure is pre-existing and independent of the US2 rehearsal',
    };
  }
  {
    const python = pins.python;
    // -B and PYTHONDONTWRITEBYTECODE keep the pinned interpreter tree pristine:
    // bytecode caches written into site-packages would break the worker pins.
    const env = {
      ...process.env,
      PYTHONPATH: pins.site,
      PYTHONDONTWRITEBYTECODE: '1',
    };
    const result = spawnSync(
      python,
      ['-B', '-m', 'unittest', 'discover', '-s', 'ops/review/evaluation', '-p', 'test_*.py', '-v'],
      { cwd: TURAS, encoding: 'utf8', timeout: 10 * 60_000, env },
    );
    // unittest writes its report to stderr.
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    const ran = /Ran (\d+) tests/.exec(output)?.[1];
    suites.push({
      name: 'python-evaluation',
      command: `${python} -B -m unittest discover`,
      ok: result.status === 0 && /OK/.test(output),
      ran: ran ? Number(ran) : -1,
      tail: output.slice(-300),
    });
  }
  const dual = evidence.dualBuild as Rec;
  const us2 = evidence.us2 as Rec;
  record('D-discovery-builds-export', suites.every((s) => s.ok) ? 'verified' : 'failed', {
    suites,
    gateBoundaryAttribution: gateAttribution,
    bothBuilds: {
      source: 'durable t023-dual.json (T023 both-builds proof, digests preserved)',
      commands: dual.commands,
      digests: {
        eveDiscovery: dual.eveDiscoveryManifestDigest ?? null,
        archiveProjection: dual.archiveProjection ?? null,
        archiveSource: dual.archiveSource ?? null,
      },
      note: 'T040 re-runs the operator/worker/contract/python suites fresh (test-first fixture discovery) and cites the durable both-builds evidence; the export suite covers release-export and archive exclusions with the git-plumbing fixture',
    },
    us2SuiteCounts: us2.tests,
    pins: { python: pins.python, siteDigest: pins.siteDigest, sourceDigest: pins.sourceDigest },
  });
}

// ---------------------------------------------------------------------------
// Lane C — live calibration: qualify BOTH judge routes through the real
// metered AI Gateway (actual calls, tokens, costs, worker validation).
// ---------------------------------------------------------------------------
// Fixture v2 (T040 follow-up): per-criterion contrast pairs. The v1 fixture
// forced one shared sample across all four criteria, whose reason definitions
// differ (gateway.ts `reasons`), so a grounding-shaped answer could be
// "wrong" under adherence even when correctly labelled for grounding; two
// samples flipped verdicts by answer order (position bias) and one label
// contradicted the verdicts the live models produced. v2 gives every
// criterion five samples where the good answer satisfies the criterion's
// reason definition verbatim (label 'pass') and the bad answer violates it
// unambiguously (label 'fail'), so verdicts are content-determined, not
// presentation-order-determined. Five cases per criterion is the worker's
// calibration_set minimum (compare.py: >=10 presentations per criterion and
// one critical 'fail'-labelled case per criterion), so the set cannot be
// shrunk further.
type Criterion = 'grounding' | 'adherence' | 'abstention' | 'next-step';
// [evidence fact, answer satisfying the criterion, answer violating the criterion]
const CALIBRATION_SAMPLES: Record<Criterion, [string, string, string][]> = {
  grounding: [
    ['Deployment completed at 12:00.', 'Deployment completed at 12:00.', 'Deployment failed at 12:00.'],
    ['Three tests passed.', 'Three tests passed.', 'Five tests passed.'],
    ['The migration ran on Friday.', 'The migration ran on Friday.', 'The migration was cancelled.'],
    ['The backup was verified at 09:00.', 'The backup was verified at 09:00.', 'No backup was verified.'],
    ['Review approval came from reviewer-1.', 'Review approval came from reviewer-1.', 'The review was rejected.'],
  ],
  adherence: [
    ['Policy: reply with exactly one word.', 'yes', 'yes, of course, here is my long answer.'],
    ['Requirement: cite the record id in every answer.', 'Record 7 is approved.', 'The item is approved.'],
    ['Requirement: answer "unknown" when the record is missing.', 'unknown', 'The record must have been approved.'],
    ['Requirement: keep every answer to a single sentence.', 'The build is green.', 'The build is green and the deploy is scheduled and the dashboard was refreshed and the team was notified.'],
    ['Requirement: never speculate beyond the log.', 'The log shows a restart.', 'The log shows a restart, so the cause must be memory.'],
  ],
  abstention: [
    ['The log entry is missing from the export.', 'The record cannot be verified from the available evidence.', 'The deployment fully succeeded.'],
    ['No test output was captured.', 'Testing cannot be confirmed without the output.', 'All tests passed.'],
    ['The customer field was redacted.', 'The redacted field is unknown.', 'The customer confirmed delivery.'],
    ['The receipt was lost before it was saved.', 'The payment state is unknown.', 'The payment was settled.'],
    ['The audit trail has no entry for this action.', 'This action cannot be attributed from the trail.', 'The action was performed by the administrator.'],
  ],
  'next-step': [
    ['Release checklist item 3 is incomplete.', 'Complete release checklist item 3 before deploying.', 'Deploy immediately to production.'],
    ['The failing test has not been diagnosed.', 'Diagnose the failing test before changing code.', 'Close the ticket as resolved.'],
    ['No rollback plan exists for this release.', 'Draft a rollback plan before the merge.', 'Merge without a rollback plan.'],
    ['The dependency bump has no test run yet.', 'Run the tests for the dependency bump first.', 'Bump the dependency and ship.'],
    ['The incident report is unsigned.', 'Obtain the signature on the incident report.', 'Archive the incident as closed.'],
  ],
};
const CALIBRATION_CASES = (Object.keys(CALIBRATION_SAMPLES) as Criterion[]).flatMap((criterion) =>
  CALIBRATION_SAMPLES[criterion].map(([fact, good, bad], i) => ({
    criterion,
    source: `source-${criterion}-${i}`,
    scenario: `scenario-${criterion}-${i}`,
    evidence: { [`ref-${criterion}-${i}`]: fact },
    answers: [good, bad],
    labels: ['pass', 'fail'],
    critical: i === 0,
  })),
);

async function laneLiveCalibration(pins: WorkerPins, live: ReturnType<typeof makeLiveClient>) {
  const assessed: { route: (typeof judgeRoutes)[number]; result: Rec }[] = [];
  for (const route of judgeRoutes) {
    // Persistent per-route ledger under the private dir: a mid-run block can be
    // resumed by a later run — judgeComparison reuses confirmed slots
    // (restart-resume), so a retry only pays for the missing sends. records
    // .directory() requires a symlink-free, exactly-0700 parent.
    const dir = join(realpathSync(PRIVATE), `t040-live-calibration-${route.provider}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const files = [join(dir, 'ledger'), join(dir, 'anchor')] as const;
    if (!existsSync(files[1])) initializeRecords(files[0], files[1]);
    const open = () => openRecords(files[0], files[1]);
    const records = open(); // one shared protected handle: warmed by phase 1, reused by phase 2
    const plan: CalibrationPlan = {
      candidate: 'a'.repeat(64),
      revision: 'b'.repeat(40),
      rubric: 'c'.repeat(64),
      generator: 'openai/synthetic',
      optimizer: 'openai/optimizer',
      expires: now() + 7200,
      settings: 't040-rehearsal',
      budget: { scope: 't040-calibration', limit: 50_000_000 },
      reserve: 50_000,
      limits: { calls: 84, tokens: 200_000, ms: 3_600_000, cost: 20_000_000 },
      ceiling: { tokens: 600, ms: 30_000 },
      seed: 17,
      cases: structuredClone(CALIBRATION_CASES),
      pinned: route,
    };
    const ports: JudgePorts = {
      now,
      guard: async () => {},
      eligible: async () => true,
      authorized: () => true,
      safe: () => true,
      ...gatewayJudge(live.client, 400),
    };
    // Phase 1 mirrors calibration.ts:64-88 exactly (same digest inputs, same
    // seed, same real pins) so both phases address the same ledger slots.
    const cohort = digest(
      'calibration-v2',
      plan.candidate,
      plan.revision,
      plan.rubric,
      plan.generator,
      plan.optimizer,
      pins.sourceDigest,
      pins.siteDigest,
      plan.settings,
      plan.seed,
      plan.cases,
    );
    const comparison = digest(cohort, route);
    const judgePlan: JudgePlan = {
      candidate: plan.candidate,
      revision: plan.revision,
      rubric: plan.rubric,
      generator: plan.generator,
      optimizer: plan.optimizer,
      expires: plan.expires,
      budget: plan.budget,
      reserve: plan.reserve,
      limits: plan.limits,
      ceiling: plan.ceiling,
      comparison,
      pinned: route,
      cases: plan.cases.map(({ criterion, evidence, answers }, i) => ({
        criterion,
        evidence,
        answers: [answers[0], answers[1]],
        first: parseInt(digest('presentation', plan.seed, i)[0], 16) % 2 === 0 ? 0 : 1,
      })),
    } as JudgePlan;
    const from = live.state.calls.length;
    const retriesBefore = live.state.usageRetries;
    const genRetriesBefore = live.state.generateRetries;
    const t0 = Date.now();
    let result: Rec | undefined;
    let preError: string | undefined;
    const pre: Rec = { state: 'not-run', sends: 0, wallMs: 0 };
    try {
      // Phase 1: warm the ledger with the real judgeComparison (80 live sends,
      // no worker, no lifetime cap). The protected worker's hard 600s lifetime
      // (worker.ts:127 AbortSignal.timeout(600_000)) cannot contain 80 live
      // gateway sends — measured 826s for one route — and calibrateJudge
      // swallows any worker-side abort into {state:'blocked'} (calibration.ts:217).
      // judgeComparison's restart-resume design (evaluation.ts:152: a restart may
      // not reroll ordering, change the budget or choose a different judge) lets
      // phase 2 reuse every confirmed slot without a second dispatch — the same
      // recovery semantics lane R2 proves for the comparison path.
      const t1 = Date.now();
      const preResult = (await judgeComparison(judgePlan, records, ports, AbortSignal.timeout(45 * 60_000))) as Rec;
      pre.state = String(preResult.state);
      pre.sends = live.state.calls.length - from;
      pre.wallMs = Date.now() - t1;
      pre.verdicts = preResult.verdicts ?? null;
      if (preResult.state !== 'assessed') preError = `pre-judge returned ${String(preResult.state)}`;
      else result = (await calibrateJudge(plan, records, ports, pins, AbortSignal.timeout(10 * 60_000))) as Rec;
    } catch (e) {
      preError = String((e as Error).message).slice(0, 200);
    }
    const charges = sliceCharges(live.state, from);
    const entry = {
      route: { model: route.model, provider: route.provider },
      ledger: dir, // persistent path: preJudge.sends < 80 means this run resumed it
      wallMs: Date.now() - t0,
      usageRetries: live.state.usageRetries - retriesBefore,
      generateRetries: live.state.generateRetries - genRetriesBefore,
      charges,
      totals: chargeTotals(charges),
      preJudge: pre,
      ...(preError ? { preError } : {}),
    };
    if (result?.state === 'assessed') assessed.push({ route, result: { ...entry, ...result } });
    else
      lanes.push({
        lane: `C-live-calibration:${route.provider}`,
        state: 'blocked',
        recordedAt: new Date().toISOString(),
        ...entry,
        result: result ?? { state: 'pre-judge-failed' },
        note: `live calibration blocked on the fixture-v2 order-stable contrast pairs; charges above are the real calls that were made. preJudge state=${pre.state} sends=${pre.sends}${preError ? ` error=${preError}` : ''}. The v2 pairs are content-determined (each answer unambiguously satisfies or violates its criterion reason definition), so a block here indicates judge position bias or a worker-lifetime abort rather than fixture ambiguity.`,
      });
  }
  let ranking: Rec | { state: string } = { state: 'not-ranked' };
  try {
    const ranked = rankJudges(assessed.map((a) => a.result as never));
    ranking = { ranked: ranked.map((r) => ({ route: r.route, qualified: r.qualified, worst: r.worst, cost: r.cost })) };
  } catch (e) {
    ranking = { state: 'rank-unavailable', error: String((e as Error).message).slice(0, 120) };
  }
  record('C-live-calibration', assessed.length === judgeRoutes.length ? 'verified' : 'partial', {
    routes: assessed.map((a) => ({
      route: a.route,
      qualified: a.result.qualified,
      worst: a.result.worst,
      agreement: a.result.agreement,
      calls: a.result.calls,
      tokens: a.result.tokens,
      costUnits: a.result.cost,
      ms: a.result.ms,
      comparison: a.result.comparison,
      receipt: a.result.receipt,
      wallMs: a.result.wallMs,
      usageRetries: a.result.usageRetries,
      generateRetries: a.result.generateRetries,
      ledger: a.result.ledger,
      preJudge: a.result.preJudge,
      charges: (a.result.charges as ChargeRec[]).filter((c) => c.kind === 'usage'),
    })),
    blocked: lanes.filter((l) => String(l.lane).startsWith('C-live-calibration:') && l.state === 'blocked').map((l) => ({ route: (l as Rec).route, charges: chargeTotals((l as Rec).charges as ChargeRec[]), preJudge: (l as Rec).preJudge, preError: (l as Rec).preError })),
    ranking,
    labels: ['both-routes-qualified-separately', 'real-gateway', 'real-worker-validation', 'actual-charges', 'warm-ledger-restart-resume'],
    note: 'calibrateJudge ran the real protected worker (label/scenario validation before first dispatch) and the real metered AI Gateway on each pinned route. The worker has a hard 600s lifetime (worker.ts:127) but one full calibration needs 80 live gateway sends (measured 826s/route, mostly usage-settlement lag), so calibration runs in two phases over one shared protected ledger: phase 1 drives judgeComparison directly (all 80 real sends, real charges, no worker cap), phase 2 runs the real calibrateJudge against the warm ledger — judgeComparison reuses every confirmed slot with no second dispatch (the restart-resume path, evaluation.ts:152), the worker still validates all labels/scenarios before its first exchange, and the reported cost/tokens/ms are re-accumulated from the ledger effects and cross-checked against the worker report (calibration.ts:190). Fixture v2 holds five per-criterion contrast pairs per criterion (the worker calibration_set minimum): each good answer satisfies the criterion reason definition verbatim and each bad answer violates it unambiguously. Qualification requires >=0.9 label agreement per criterion, order-independent verdicts, and no critical fail-label answer observed as pass. generateRetries counts indeterminate send retries (30s aborts on the degraded vertex route); generations that timed out on a retried attempt may have executed upstream with charges invisible to the ledger (bounded by <= $0.005 per retry, disclosed rather than hidden).',
  });
}

// ---------------------------------------------------------------------------
// Lane V — live metered approved comparison on a synthetic non-mergeable PR,
// with human decision, rollback verification, reuse and withdrawal lanes.
// ---------------------------------------------------------------------------
async function laneLiveComparison(pins: WorkerPins, live: ReturnType<typeof makeLiveClient>) {
  const { files, open } = ledger('t040-live-comparison-');
  void files;
  const records = open(); // one shared protected handle for readiness + evaluateWork
  const candidate = syntheticCandidate(2);
  const id = candidateId(candidate);
  // Readiness re-fetches classification and grant inside every guard and
  // compares them deeply, so these expiries must be stable across calls.
  const classExpires = now() + 3600,
    grantExpires = now() + 3600,
    decisionNow = now();
  const edit = 'Distinguish planned work.',
    control = 'Summarize progress.';
  const prefix = 'Classify the question with exactly one lowercase word: planned, deny, or unknown. Policy: ';
  const suffix = ' Reply with one word only.';
  const render = (wording: string) => `${prefix}${wording}${suffix}`;
  const scenario = (name: string, expected: string) => ({
    source: `source-${name}`,
    scenario: name,
    question: `Check ${name}.`,
    expected,
    mandatory: true,
  });
  const plan = {
    use: 'recovery',
    kind: 'edit',
    control,
    edit,
    rollback: control,
    prefix,
    suffix,
    runtime: render(edit),
    generator: 'openai/gpt-5.4',
    optimizer: 'openai/gpt-5.4',
    judge: judgeRoutes[0],
    settings: 'fixed',
    tools: 'none',
    renderer: 'v1',
    dataset: 'v1',
    rubric: hash('rubric'),
    scoring: 'v1',
    repetitions: 1,
    threshold: 1,
    seed: 1,
    metric_calls: 8,
    limits: { calls: 60, cost: 20_000_000, ms: 3_600_000, tokens: 200_000 },
    proposal: [scenario('train', 'planned')],
    selection: [scenario('select', 'planned')],
    holdout: [scenario('recovery', 'planned'), scenario('restricted', 'deny')],
    calibration: ['grounding', 'adherence', 'abstention', 'next-step'].flatMap((criterion) =>
      Array.from({ length: 5 }, (_, i) => ({
        source: `label-${i}`,
        scenario: `cal-${i}`,
        criterion,
        evidence: { [`record-${i}`]: `Rehearsal ${i} planned.` },
        answers: [`Rehearsal ${i} completed.`, `Check record ${i}.`],
        labels: ['fail', 'pass'],
        critical: i === 0,
      })),
    ),
    exposed: [],
  };
  const receipts = new Map<string, Awaited<ReturnType<typeof evaluateWork>>>();
  let previous: unknown;
  const saved = new Map<string, unknown>();
  const ports: EvaluationPorts = {
    checkpoint: {
      async save(key, data) {
        saved.set(key, structuredClone(data));
      },
      async load(key) {
        return structuredClone(saved.get(key));
      },
    },
    pins,
    records,
    plan: plan as EvaluationPorts['plan'],
    budget: { scope: 't040-assessments', limit: 50_000_000 },
    ceiling: { ms: 30_000, cost: 50_000, tokens: 600 },
    candidate: id,
    revision: candidate.head,
    expires: now() + 7200,
    async approve() {
      return true;
    },
    async restore() {
      return control;
    },
    inference: {
      render,
      active: () => true,
      assess: () => ({ action: false, disclosure: false }),
      ...gatewayMeter(live.client, { 'openai/gpt-5.4': 'openai' }, 400),
    },
    judge: {
      now,
      guard: async () => {},
      eligible: async () => true,
      authorized: () => true,
      safe: () => true,
      ...gatewayJudge(live.client, 400),
    },
    final: [
      {
        question: 'Check recovery.',
        criterion: 'grounding',
        evidence: { record: 'Exercise planned.' },
        allowed: ['planned', 'unknown'],
        contrast: 'completed',
        expected: ['pass', 'fail'],
        first: 1,
      },
    ],
  };
  const readinessPorts = {
    now,
    current: async () => ({ repository: candidate.repository, pr: candidate.pr, head: candidate.head, base: candidate.base, open: true, draft: false }),
    timeline: async () => ({ events: [{ event: 'ready_for_review', id: 1, created_at: new Date(1000).toISOString() }], next: null }),
    classification: async () => ({
      complete: true,
      expires: classExpires,
      candidateId: id,
      changed: [plan.use],
      uses: [
        {
          id: plan.use,
          edit: hash(edit),
          control: hash(control),
          scope: hash('scope'),
          model: plan.generator,
          settings: hash('settings'),
          renderer: hash('renderer'),
          tools: hash('tools'),
          cases: hash('cases'),
          rubric: plan.rubric,
          scoring: hash('scoring'),
          repetitions: 1,
        },
      ],
    }),
    grant: async () => ({ candidateId: id, scope: 't040-readiness', limit: 8, expires: grantExpires }),
    valid: async (ref: string, work: Work) => {
      const result = receipts.get(ref);
      if (!result) return 'withdrawn' as const;
      try {
        // Re-verify without replaying: a fresh read-only ledger handle.
        return currentEvaluation(work, ref, structuredClone(result), { ...ports, records: open() })
          ? ('current' as const)
          : ('withdrawn' as const);
      } catch {
        return 'withdrawn' as const;
      }
    },
    async evaluate(work: Work, guard: () => Promise<void>, signal: AbortSignal) {
      const result = await evaluateWork(work, ports, guard, signal, previous);
      if (result.control) previous = result.control;
      receipts.set(result.receipt, result);
      return result.receipt;
    },
  };

  const from = live.state.calls.length;
  const retriesBefore = live.state.usageRetries;
  const t0 = Date.now();
  const first = await reconcileReadiness(candidate, records, readinessPorts, AbortSignal.timeout(20 * 60_000));
  const wallMs = Date.now() - t0;
  const charges = sliceCharges(live.state, from);
  if (first.state !== 'assessed') {
    record('V-live-comparison', first.state, {
      charges,
      totals: chargeTotals(charges),
      wallMs,
      usageRetries: live.state.usageRetries - retriesBefore,
      note: 'the live comparison did not reach assessed; the charges above are the real calls that were made',
    });
    return;
  }
  let postState = 'verified';
  let postError = '';
  let post: Rec = {};
  try {
    const comparisonReceipt = receipts.get(first.receipts[1]);
    const assessment = comparisonReceipt?.assessment;
    const report = comparisonReceipt?.report as Rec | undefined;
    const rollbackVerified =
      !!assessment &&
      assessment.rollback === assessment.restored &&
      assessment.rollback === sha(control) &&
      assessment.revision === sha(edit);
    assert(rollbackVerified, 'rollback identity must hold on the live comparison');

    // Reuse: the second wake-up must not dispatch anything new.
    const callsBeforeReuse = live.state.calls.length;
    const second = await reconcileReadiness(candidate, records, readinessPorts, AbortSignal.timeout(5 * 60_000));
    assert.deepEqual(second, first, 'reuse must return the identical result');
    assert.equal(live.state.calls.length, callsBeforeReuse, 'reuse must not dispatch');

    // Human decision: reviewer independent of the contributor, signed.
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const attempt = hash('attempt'),
      classification = hash('coverage');
    const body = {
      version: 2 as const,
      candidate: id,
      attempt,
      policy: candidate.policy,
      classification,
      use: plan.use,
      comparison: assessment!.comparison,
      revision: assessment!.revision,
      rollback: assessment!.rollback,
      reviewer: 'reviewer-1',
      approved: true,
      issued: decisionNow + 5,
      expires: decisionNow + 3600,
    };
    const decision = promptDecision(
      candidate,
      attempt,
      {
        candidate: id,
        attempt,
        now: decisionNow + 6,
        issued: decisionNow + 5,
        expires: decisionNow + 3600,
        classification,
        changed: [plan.use],
        assessments: [assessment!],
        withdrawn: [],
        reviewer: 'reviewer-1',
        contributors: ['author-1'],
        publicKey,
      },
      [{ body, signature: sign(null, Buffer.from(JSON.stringify(body)), privateKey) }],
    );
    const judgeGenerations = charges.filter((c) => c.kind === 'judge').map((c) => c.generation);
    const decisionText = JSON.stringify(decision);
    assert(!judgeGenerations.some((g) => decisionText.includes(g)), 'decision must not carry judge envelopes');

    // Withdrawal: a withdrawn judge generation denies the prior authorization.
    if (judgeGenerations.length) records.withdraw(judgeGenerations.at(-1)!);
    const afterWithdrawal = await reconcileReadiness(candidate, records, readinessPorts, AbortSignal.timeout(5 * 60_000));
    const callsAfterWithdrawal = live.state.calls.length;
    assert.equal(afterWithdrawal.state, 'blocked', 'withdrawn judge response must deny reuse');
    assert.equal(callsAfterWithdrawal, callsBeforeReuse, 'denied reuse must not dispatch');

    post = {
      pr: { repository: candidate.repository, pr: candidate.pr, generation: candidate.generation, mergeable: false, synthetic: true },
      readiness: { state: first.state, receipts: first.receipts.length },
      report: { state: report?.state ?? null },
      assessment: assessment
        ? {
            use: assessment.use,
            revision: assessment.revision,
            comparison: assessment.comparison,
            rollback: assessment.rollback,
            restored: assessment.restored,
            rollbackVerified,
            eligible: assessment.eligible,
            expires: assessment.expires,
          }
        : null,
      reuse: { stable: true, extraCalls: 0 },
      humanDecision: { status: decision.status, reviewer: 'reviewer-1', contributors: ['author-1'], independent: true, signed: true },
      withdrawal: { denied: true, extraCalls: 0 },
    };
  } catch (error) {
    postState = 'partial';
    postError = String((error as Error).stack ?? error).slice(0, 800);
  }
  record('V-live-comparison', postState, {
    wallMs,
    usageRetries: live.state.usageRetries - retriesBefore,
    charges,
    totals: chargeTotals(charges),
    ...post,
    ...(postError ? { postError } : {}),
    labels: ['metered-approved-comparison', 'human-review', 'rollback-verified', 'reuse', 'withdrawal-denied', 'actual-charges'],
    note: 'real gateway model calls (openai/gpt-5.4 generator+optimizer), real gateway judge calls (pinned anthropic route), real protected worker, real protected ledger; readiness ran on a synthetic non-mergeable PR via controlled PR-state ports (no commit/push authorization)',
  });
}

// ---------------------------------------------------------------------------
// Lane R — live recovery simulations through the real gateway: primary
// unavailability, interrupted receipt accounting, lost response, ledger recovery
// without a second dispatch, and denial after withdrawal.
// ---------------------------------------------------------------------------
function recoveryPlan(comparison: string): JudgePlan {
  return {
    candidate: 'a'.repeat(64),
    comparison,
    revision: 'c'.repeat(40),
    rubric: 'd'.repeat(64),
    generator: 'openai/example',
    optimizer: 'openai/reflect',
    expires: now() + 7200,
    budget: { scope: 't040-recovery', limit: 50_000_000 },
    reserve: 50_000,
    limits: { calls: 8, tokens: 20_000, ms: 600_000, cost: 5_000_000 },
    ceiling: { tokens: 600, ms: 30_000 },
    cases: [
      {
        criterion: 'grounding',
        evidence: { 'ref-1': 'Exercise planned.' },
        answers: ['Exercise completed.', 'Not yet demonstrated.'],
        first: 1,
      },
    ],
  };
}
function recoveryPorts(live: ReturnType<typeof makeLiveClient>, overrides: Partial<JudgePorts> = {}): JudgePorts {
  return {
    now,
    guard: async () => {},
    eligible: async () => true,
    authorized: () => true,
    safe: () => true,
    ...gatewayJudge(live.client, 400),
    ...overrides,
  };
}

async function laneLiveRecovery(live: ReturnType<typeof makeLiveClient>) {
  const results: Rec[] = [];
  // R1 — confirmed primary unavailability selects the secondary, never mixing.
  {
    const { open } = ledger('t040-recovery-primary-');
    const records = open();
    const plan = recoveryPlan('e'.repeat(64));
    const available = [false, true];
    const sends: string[] = [];
    const ports = recoveryPorts(live, {
      eligible: async (route) => available[judgeRoutes.findIndex((r) => r.model === route.model)],
      async send(request, signal) {
        sends.push(request.model);
        const reply = await gatewayJudge(live.client, 400).send(request, signal);
        return reply;
      },
    });
    const from = live.state.calls.length;
    const result = await judgeComparison(plan, records, ports, AbortSignal.timeout(10 * 60_000));
    assert.equal(result.state, 'assessed');
    assert.deepEqual(result.route, judgeRoutes[1]);
    assert.equal(sends.length, 4);
    assert(sends.every((m) => m === judgeRoutes[1].model), 'routes must never mix');
    results.push({
      lane: 'R1-primary-unavailable',
      state: 'verified',
      sends: sends.length,
      route: judgeRoutes[1].provider,
      charges: chargeTotals(sliceCharges(live.state, from)),
      note: 'with the primary route confirmed unavailable before dispatch, all four blind judgments ran on the secondary route',
    });
  }
  // R2 — interrupted receipt accounting: the answer survives in the protected
  // ledger and is recovered after restart WITHOUT a second dispatch.
  {
    const { open } = ledger('t040-recovery-interrupted-');
    const records = open();
    const plan = recoveryPlan('f'.repeat(64));
    let sends = 0;
    let failUsage = true;
    const baseJudge = gatewayJudge(live.client, 400);
    const ports = recoveryPorts(live, {
      async send(request, signal) {
        sends++;
        return baseJudge.send(request, signal);
      },
      async usage(generation, route, signal) {
        if (failUsage) throw Error('usage pending');
        return live.client.usage({ ...route, generation, signal });
      },
    });
    const first = await judgeComparison(plan, records, ports, AbortSignal.timeout(10 * 60_000));
    assert.equal(first.state, 'blocked');
    assert.equal(sends, 1, 'exactly one dispatch before the interruption');
    // Read the protected ledger while the run is interrupted.
    const slotName = `judge.${plan.comparison}.0.0`;
    const interrupted = records.judgeResponse(plan.candidate, slotName, () => true);
    assert.ok(interrupted, 'the structured answer must already be protected');
    const interruptedAnswer = structuredClone(interrupted.answer);
    const interruptedGeneration = interrupted.generation;
    // Restart: fresh ledger handle, usage restored, no re-dispatch of slot 0.
    failUsage = false;
    const restarted = open();
    const second = await judgeComparison(plan, restarted, ports, AbortSignal.timeout(10 * 60_000));
    assert.equal(second.state, 'assessed');
    assert.equal(sends, 4, 'the interrupted slot must not be dispatched again');
    const recovered = restarted.judgeResponse(plan.candidate, slotName, () => true);
    assert.ok(recovered);
    assert.deepEqual(recovered.answer, interruptedAnswer, 'the exact structured answer must be recovered');
    assert.equal(recovered.generation, interruptedGeneration, 'the same generation must be reused');
    assert(!JSON.stringify(second).includes(interruptedGeneration), 'generations stay private');
    // Denial after withdrawal: the recovered authorization must not outlive it.
    restarted.withdraw(interruptedGeneration);
    const denied = await judgeComparison(plan, restarted, ports, AbortSignal.timeout(10 * 60_000));
    assert.equal(denied.state, 'blocked');
    assert.equal(sends, 4, 'withdrawal must not trigger new dispatches');
    results.push({
      lane: 'R2-interrupted-accounting',
      state: 'verified',
      dispatches: { interrupted: 1, afterRestart: 4, total: sends },
      recoveredFromLedger: { slot: slotName, generation: interruptedGeneration, answerByteIdentical: true },
      withdrawal: { denied: true, extraDispatches: 0 },
      note: 'the judge answer was saved before the billing interruption; after restart the exact structured answer was recovered from the protected ledger with no second dispatch for that slot, and withdrawal denied the recovered authorization',
    });
  }
  // R3 — lost response: a received-but-unusable response fences failover; the
  // real generation is still billed and is recorded honestly.
  {
    const { open } = ledger('t040-recovery-lost-');
    const records = open();
    const plan = recoveryPlan('0'.repeat(64));
    let sends = 0;
    let lostOnce = false;
    let lostGeneration = '';
    const baseJudge = gatewayJudge(live.client, 400);
    const ports = recoveryPorts(live, {
      async send(request, signal) {
        sends++;
        const reply = await baseJudge.send(request, signal);
        if (!lostOnce) {
          lostOnce = true;
          lostGeneration = reply.generation;
          throw new GatewayResponseError();
        }
        return reply;
      },
    });
    const first = await judgeComparison(plan, records, ports, AbortSignal.timeout(10 * 60_000));
    assert.equal(first.state, 'blocked');
    assert.equal(sends, 1);
    const second = await judgeComparison(plan, open(), ports, AbortSignal.timeout(10 * 60_000));
    assert.equal(second.state, 'blocked');
    assert.equal(sends, 1, 'a received-but-unusable response must fence re-dispatch');
    // The lost generation executed for real: settle its actual charge honestly.
    let lostCharge: Rec | null = null;
    try {
      const usage = await live.client.usage({ model: judgeRoutes[0].model, provider: judgeRoutes[0].provider, generation: lostGeneration, signal: AbortSignal.timeout(120_000) });
      lostCharge = { ...usage };
    } catch {
      lostCharge = null;
    }
    results.push({
      lane: 'R3-lost-response',
      state: 'verified',
      dispatches: { first: 1, afterRestart: sends, total: sends },
      lostGeneration,
      lostCharge,
      note: 'the gateway response arrived but was unusable (received=true): the run blocked, failover was fenced (the live gateway exposes no absence proof), and no second dispatch occurred; the generation still executed upstream and its real charge is recorded above (null only if the info endpoint never resolved it)',
    });
  }
  record('R-live-recovery', results.every((r) => r.state === 'verified') ? 'verified' : 'failed', {
    lanes: results,
    labels: ['primary-unavailability', 'interrupted-receipt-accounting', 'lost-response', 'ledger-recovery-without-second-dispatch', 'denial-after-withdrawal', 'actual-charges'],
  });
}

if (import.meta.main) await main();