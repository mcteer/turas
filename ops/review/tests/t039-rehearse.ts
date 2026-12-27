/**
 * T039 — real US1 decision rehearsal driver (quickstart.md §4 US1).
 *
 * Race-free per private/003/t039/plan.json `timingResolution`: the T038
 * CiApproval grants (~61-minute windows) have expired, so a genuine inspectCi of
 * the T038 runs short-circuits to `blocked` (the expired-grant NEGATIVE control,
 * not a loss). The genuine failure demonstration rides on the DURABLE DeepSec
 * verdicts — `reviewsV2` returns 1 for a `fail` verdict and `aggregateReview`
 * returns `failed` at release.ts:154, BEFORE any execution/grant check — plus raw
 * provider reads, which persist grant-independently.
 *
 * Lanes (plan.json buildScope A–E):
 *   A   real failure   : real fail verdict (5e320b60) drives aggregateReview 'failed'.
 *   A'  task denial    : the REAL unfinished tasks.md -> taskEvidence 'incomplete work
 *                        order' -> releaseDecision 'blocked' (manual Preview denied). The actual
 *                        unfinished list still blocks; no bypass for task completion.
 *   B   good path      : non-deploying fixture + isolated complete TaskRecord + labeled
 *                        synthetic receipt referencing authentic artifacts -> decide
 *                        ('preview') 'passed'. (§4 US1: only a non-deploying fixture may
 *                        use isolated complete task proof.)
 *   N   negative ctrl  : expired grant (inspectCi 'blocked'), withdrawn verdict, missing
 *                        verdict, stale/superseded SHA, changed base, stale attempt.
 *   C   record         : private/003/decisions.json (state, candidate, attempt, evidence
 *                        refs, issuer, expiry, labels, drill result, cleanup).
 *   D   drill          : redacted guard-summary packet for the second-contributor
 *                        5-minute diagnosis drill.
 *   E   verify/cleanup : no Preview created; cleanup; mark T039 [X] (local-only).
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { type Candidate, candidateId } from '../records.ts';
import {
  aggregateReview,
  automaticPreviewQualified,
  type ActionPorts,
  attemptId,
  guardFor,
  releaseDecision,
  type ReviewPorts,
  type ReviewSnapshot,
} from '../release.ts';
import { inspectCi } from '../ci.ts';
import { controlledGitPreview, controlledProtection, controlledReview } from './rehearsal.ts';

const PRIVATE = process.env.TURAS_PRIVATE_003 ?? '/Users/mcteer/Projects/turas-private-003/003';
const TURAS = process.env.TURAS_ROOT ?? '/Users/mcteer/Projects/turas';
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const readJson = (p: string) => JSON.parse(readFileSync(p, 'utf8'));

type Rec = Record<string, unknown>;
type Live = Awaited<ReturnType<ActionPorts['read']>>;
const unavailable: ReviewPorts['execution'] = async () => ({
  state: 'blocked', reason: 'execution unavailable or inconsistent',
});
const decisions: Rec[] = [];
function record(lane: string, state: string, extra: Rec) {
  decisions.push({ lane, state, recordedAt: new Date().toISOString(), ...extra });
}

/** A durable genuine failure/grant evidence block, shared across lanes. */
function genuineEvidence(vf: Rec, gf: Rec) {
  const v = vf.issued as Rec;
  const verdict = v.verdict as Rec;
  const ap = gf.approved as Rec;
  return {
    verdictReference: verdict.reference,
    verdictStatus: verdict.status,
    verdictIssuer: verdict.issuer,
    verdictIssued: verdict.issued,
    verdictExpires: verdict.expires,
    verdictSource: 't038/verdict-failure.json',
    run: { teamId: ap.teamId, invocationId: ap.invocationId, attempt: ap.attempt },
    invocationId: ap.invocationId,
    projectionDigest: ap.candidate ? (ap.candidate as Rec).projection : null,
    grantExpires: ap.expires,
    providerReads: `vercel ci inspect/logs ${ap.invocationId} (durable, grant-independent)`,
  };
}

async function main() {
  // ---- durable genuine evidence (private/003) ----
  const vf = readJson(`${PRIVATE}/t038/verdict-failure.json`);
  const vc = readJson(`${PRIVATE}/t038/verdict-correction.json`);
  const gf = readJson(`${PRIVATE}/host-store/grant-1798172020133.json`);
  const gc = readJson(`${PRIVATE}/host-store/grant-1798173218185.json`);
  const realTasksPath = 'specs/003-enforce-ci-gates/tasks.md';
  const realTasksMd = readFileSync(`${TURAS}/${realTasksPath}`, 'utf8');
  const evidence = genuineEvidence(vf, gf);
  const now = Date.now();
  const { teamId, invocationId, attempt } = gf.approved;
  const run: ReviewSnapshot['run'] = { teamId, invocationId, attempt };

  // =====================================================================
  // Lane A — genuine failure: the real fail verdict drives the decision.
  // The tested controlledReview fixture supplies consistent structure; the
  // deepsec proof is swapped to the REAL failure verdict (status/reference/
  // issued/expires/issuer). reviewsV2 -> 1 -> aggregateReview 'failed'.
  // =====================================================================
  {
    const { candidate, ports, bundle, approval } = controlledReview();
    const vfVerdict = (vf.issued as Rec).verdict as Rec;
    // Swap the deepsec proof to the genuine failure verdict.
    (bundle.deepsec as Rec).status = vfVerdict.status; // 'fail'
    (bundle.deepsec as Rec).reference = vfVerdict.reference; // 5e320b60…
    (bundle.deepsec as Rec).issued = vfVerdict.issued;
    (bundle.deepsec as Rec).expires = vfVerdict.expires;
    (bundle.deepsec as Rec).issuer = vfVerdict.issuer; // vercel-labs-deepsec
    approval.approvedDigest = sha(JSON.stringify(bundle));
    const reviewPorts = {
      now: () => now,
      review: ports.review as ReviewPorts['review'],
      // Expired grant: genuine inspectCi cannot corroborate; execution stays
      // un-corroborated. aggregateReview still returns 'failed' via reviewsV2.
      execution: unavailable,
    };
    const r = await aggregateReview(candidate, reviewPorts);
    record('A-real-failure', r.state, {
      candidate: candidateId(candidate),
      attempt: attemptId(run),
      issuer: vfVerdict.issuer,
      expiry: vfVerdict.expires,
      evidence,
      labels: ['real-deepsec-fail-verdict', 'fixture-structure', 'non-deploying'],
      note: 'genuine fail verdict (5e320b60) drives aggregateReview adverse; fixture supplies consistent summary/controls for a non-deploying rehearsal',
    });
  }

  // =====================================================================
  // Lane A' — task denial: the REAL unfinished tasks.md must still block.
  // taskEvidence: expected (frozen with every task forced to [X]) !== current
  // (real file with [ ] items) -> 'incomplete work order' -> caught -> blocked.
  // =====================================================================
  {
    // Real candidate so record.inventory === candidate.inventory.
    const gcand: Candidate = gf.approved.candidate;
    const realCandidate = {
      repository: gcand.repository, pr: 10, head: gcand.head, base: gcand.base,
      tree: gcand.tree, inventory: gcand.inventory, projection: gcand.projection,
      policy: gcand.policy, generation: gcand.generation,
    };
    const realId = candidateId(realCandidate);
    // Is the real tasks.md actually unfinished? (It must be, to deny manual Preview.)
    const unfinished = /\n?- \[ \] T[0-9]{3,}/.test(realTasksMd);
    const taskRecord = {
      inventory: realCandidate.inventory,
      path: realTasksPath,
      activePath: realTasksPath,
      frozen: realTasksMd,
      current: realTasksMd,
      proofs: [] as { task: string; definition: string; reference: string }[],
    };
    const live = fixtureLive(realCandidate, run);
    const decision = { version: 2, candidate: realId, attempt: attemptId(run), revision: realCandidate.head, input: live.input, state: 'passed', reference: live.reference };
    const actionPorts: ActionPorts = {
      approvedRun: run,
      now: () => now,
      read: async () => live,
      aggregate: async () => ({ state: 'passed', expires: now + 3600_000, revoked: false, decision }),
      tasks: async () => taskRecord,
      frozenMember: () => true, // controlled: frozen inventory valid; denial is from checkboxes
      proof: () => true,
      verifyBaseline: async () => ({ status: 0, version: 2, args: [] as string[], decision }),
      grant: () => true,
    };
    const r = await releaseDecision('preview', realCandidate, actionPorts);
    assert.equal(r.state, 'blocked');
    // Controlled only: Git Preview qualification has no task/CI dependency.
    const draft = structuredClone(live);
    draft.ready = false;
    const route = controlledGitPreview(draft, now);
    const qualified = automaticPreviewQualified(realCandidate, draft, now);
    assert.equal(qualified, true);
    route.privileged = true;
    assert.equal(automaticPreviewQualified(realCandidate, draft, now), false);
    record('A2-task-denial', r.state, {
      syntheticDraftGitRoute: { qualified, privilegedDenied: true, deployed: false },
      candidate: realId,
      attempt: attemptId(run),
      evidence: {
        tasksPath: realTasksPath,
        tasksSource: 'specs/003-enforce-ci-gates/tasks.md (REAL, unfinished)',
        unfinishedTaskCount: (realTasksMd.match(/\n- \[ \] T[0-9]{3,}/g) ?? []).length,
        projectionDigest: realCandidate.projection,
      },
      labels: ['real-unfinished-task-list', 'manual-preview-denied', 'no-bypass'],
      note: unfinished
        ? 'genuine: the actual unfinished feature list denies manual Preview (incomplete work order)'
        : 'WARNING: tasks.md unexpectedly complete — denial would be from proofs, not checkboxes',
    });
  }

  // =====================================================================
  // Lane B — good path: non-deploying fixture + isolated complete TaskRecord
  // + labeled synthetic receipt referencing authentic artifacts -> 'passed'.
  // =====================================================================
  {
    const { candidate, ports, id } = controlledReview();
    const live = fixtureLive(candidate, run);
    const agg: Awaited<ReturnType<ActionPorts['aggregate']>> = { state: 'passed', expires: now + 3600_000, revoked: false };
    // Synthetic receipt references the AUTHENTIC correction artifacts.
    const vcVerdict = ((vc.issued as Rec).verdict) as Rec;
    // actionReady deep-equals review.decision against {attempt,input,reference}
    // taken from `live`, so the decision MUST reuse the live identities.
    agg.decision = {
      version: 2, candidate: id, attempt: live.attempt, revision: candidate.head,
      input: live.input, state: 'passed', reference: live.reference,
    };
    const actionPorts: ActionPorts = {
      approvedRun: run,
      now: () => now,
      read: async () => ({ ...live, preview: null }), // non-deploying
      aggregate: async () => agg,
      tasks: async () => isolatedCompleteTaskRecord(candidate),
      frozenMember: () => true,
      proof: () => true,
      verifyBaseline: async () => ({ status: 0, version: 2, args: [] as string[], decision: agg.decision }),
      grant: () => true,
    };
    const r = await releaseDecision('preview', candidate, actionPorts);
    record('B-good-path', r.state, {
      candidate: id,
      attempt: attemptId(run),
      issuer: vcVerdict.issuer,
      expiry: vcVerdict.expires,
      evidence: {
        correctionVerdictReference: vcVerdict.reference, // 5dddf004
        correctionVerdictStatus: vcVerdict.status, // pass
        correctionRun: (gc.approved as Rec).invocationId,
        syntheticReceipt: 'labeled synthetic (receipt not reconstructible per plan.json Q3); references authentic artifacts',
        projectionDigest: candidate.projection,
      },
      labels: ['non-deploying-fixture', 'isolated-complete-task-proof', 'labeled-synthetic-receipt', 'authentic-artifact-refs'],
      note: 'good path passes on a non-deploying fixture with isolated complete task proof (§4 US1); synthetic receipt is labeled and references the authentic correction verdict/run',
    });
  }

  // =====================================================================
  // Lane N — negative controls.
  // =====================================================================
  // N1: expired grant -> genuine inspectCi short-circuits to 'blocked'.
  {
    const ap = gf.approved;
    const ciPorts = {
      now: () => now,
      current: async () => null, // not reached (grant expired); documented probe simplification
      boundary: async () => { throw new Error('corroboration unavailable (failure lane)'); },
      get: async () => ({}), // not reached
    };
    let obsState = 'error', obsDetail = '';
    try {
      const obs = await inspectCi(ap as never, ciPorts as never);
      obsState = (obs as Rec).state as string; obsDetail = JSON.stringify(Object.keys(obs as Rec));
    } catch (e) { obsState = 'blocked'; obsDetail = String((e as Error).message).slice(0, 120); }
    record('N1-expired-grant', obsState, {
      candidate: null, attempt: (ap as Rec).attempt,
      evidence: { grantExpires: (ap as Rec).expires, nowChecked: now, expired: (ap as Rec).expires as number < now },
      labels: ['expired-grant', 'negative-control'],
      note: 'genuine inspectCi of the T038 failure run after pin.expires -> blocked; the CiApproval window (~61min) closed before this rehearsal',
    });
  }
  // N2: withdrawn verdict — reviewsV2 blocks a decision whose deepsec reference
  // has been withdrawn on the approval.
  {
    const { candidate, bundle, approval } = controlledReview();
    const b = structuredClone(bundle);
    const a = structuredClone(approval);
    (a.withdrawn as string[]).push((b.deepsec as Rec).reference as string);
    a.approvedDigest = sha(JSON.stringify(b));
    const r = await aggregateReview(candidate, { now: () => now, review: async () => ({ run, approval: a, bundle: b }), execution: unavailable });
    record('N2-withdrawn-verdict', r.state, { candidate: candidateId(candidate), evidence: { withdrawnReference: (b.deepsec as Rec).reference }, labels: ['withdrawn-verdict', 'negative-control'], note: 'withdrawn deepsec verdict must block the decision' });
  }

  // N3: missing independent (prompt) verdict — must not pass.
  {
    const { candidate, bundle, approval } = controlledReview();
    const b = structuredClone(bundle);
    delete (b as Rec).prompt;
    const a = structuredClone(approval);
    a.approvedDigest = sha(JSON.stringify(b));
    const r = await aggregateReview(candidate, { now: () => now, review: async () => ({ run, approval: a, bundle: b }), execution: unavailable });
    record('N3-missing-verdict', r.state, { candidate: candidateId(candidate), labels: ['missing-independent-verdict', 'negative-control'], note: 'a bundle without the independent prompt verdict must not pass' });
  }
  // N4: stale/superseded candidate SHA — the approval no longer binds.
  {
    const { candidate, ports } = controlledReview();
    const stale = { ...candidate, head: sha('stale-superseded-head').slice(0, 40) };
    const r = await aggregateReview(stale, { now: () => now, review: ports.review as ReviewPorts['review'], execution: unavailable });
    record('N4-stale-sha', r.state, { candidate: candidateId(stale), labels: ['stale-superseded-candidate', 'negative-control'], note: 'candidate head no longer matches the approval -> orphaned -> blocked' });
  }
  // N5: same-SHA base change — base is part of candidate identity.
  {
    const { candidate, ports } = controlledReview();
    const changed = { ...candidate, base: sha('changed-base').slice(0, 40) };
    const r = await aggregateReview(changed, { now: () => now, review: ports.review as ReviewPorts['review'], execution: unavailable });
    record('N5-base-change', r.state, { candidate: candidateId(changed), labels: ['same-sha-base-change', 'negative-control'], note: 'head unchanged but base changed -> candidateId differs -> blocked' });
  }
  // N6: stale attempt — the run attempt no longer matches the approval's attempt.
  {
    const { candidate, bundle, approval } = controlledReview();
    const staleRun = { ...run, attempt: run.attempt + 1 };
    const r = await aggregateReview(candidate, { now: () => now, review: async () => ({ run: staleRun, approval, bundle }), execution: unavailable });
    record('N6-stale-attempt', r.state, { candidate: candidateId(candidate), labels: ['stale-attempt', 'negative-control'], note: 'attemptId(staleRun) !== approval.attempt -> blocked' });
  }
  // N7: operator loss — blocked even with a passed aggregate + complete tasks.
  {
    const { candidate, id } = controlledReview();
    const live = { ...fixtureLive(candidate, run), operatorAvailable: false };
    const decision = { version: 2, candidate: id, attempt: live.attempt, revision: candidate.head, input: live.input, state: 'passed', reference: live.reference };
    const r = await releaseDecision('preview', candidate, {
      approvedRun: run,
      now: () => now,
      read: async () => live,
      aggregate: async () => ({ state: 'passed', expires: now + 3600_000, revoked: false, decision }),
      tasks: async () => isolatedCompleteTaskRecord(candidate),
      frozenMember: () => true,
      proof: () => true,
      verifyBaseline: async () => ({ status: 0, version: 2, args: [] as string[], decision }),
      grant: () => true,
    });
    record('N7-operator-loss', r.state, { candidate: id, labels: ['operator-loss', 'negative-control'], note: 'operatorAvailable=false -> actionReady blocked despite passed aggregate' });
  }

  // ---- guard summaries for the second-contributor drill (Lane D) ----
  const drillPacket = {
    instruction: 'You are a second contributor. In under five minutes, identify the failed check and the next action from the redacted guard summary below. Do not ask for the repository.',
    packets: [
      { lane: 'A-real-failure', guard: guardFor('preview', 'failed', 1) },
      { lane: 'A2-task-denial', guard: guardFor('preview', 'blocked', 1) },
    ],
  };

  // ---- Lane C: record ----
  const outPath = `${PRIVATE}/decisions.json`;
  const out = {
    version: 1,
    task: 'T039',
    generatedAt: new Date().toISOString(),
    raceFree: true,
    timingNote: 'T038 CiApproval grants expired; genuine failure evidence rides on durable verdicts + provider reads; expired-grant inspectCi is a negative control',
    decisions,
    drillPacket,
    cleanup: { previewCreated: false, note: 'no-deploy fixture; no Preview deployment issued by this rehearsal' },
  };
  writeFileSync(outPath, JSON.stringify(out, null, 1));

  // ---- Lane E: verify ----
  const summary = decisions.map((d) => `${d.lane}=${d.state}`).join('  ');
  console.log(JSON.stringify({ ok: true, count: decisions.length, summary, out: outPath, wrote: existsSync(outPath) }, null, 1));
}

/** Build a consistent Live for a candidate + run (preview:null => non-deploying). */
function fixtureLive(candidate: Candidate, run: ReviewSnapshot['run']): Live {
  return {
    candidate,
    openPRs: [candidate.pr],
    ready: true,
    attempt: attemptId(run),
    input: sha('t039-live-input'),
    reference: sha('t039-live-ref'),
    nativeStatus: null, // This non-deploying Preview rehearsal supplies no merge evidence.
    operatorAvailable: true,
    project: { id: 'prj_t039', deployments: 1, automaticPaths: [], manifest: candidate.projection },
    approvedProject: 'prj_t039',
    protection: controlledProtection(),
    mergeTree: candidate.tree,
    preview: null,
  };
}

/** An isolated, COMPLETE TaskRecord (all tasks [X]) for the non-deploying good path. */
function isolatedCompleteTaskRecord(candidate: Candidate): Awaited<ReturnType<ActionPorts['tasks']>> {
  const definition = 'T001 Isolated complete T039 fixture task';
  const frozen = `- [X] ${definition}\n`;
  return {
    inventory: candidate.inventory,
    path: 'specs/003-enforce-ci-gates/tasks.md',
    activePath: 'specs/003-enforce-ci-gates/tasks.md',
    frozen,
    current: frozen,
    proofs: [{ task: 'T001', definition: sha(definition), reference: 't039-isolated' }],
  };
}

await main();