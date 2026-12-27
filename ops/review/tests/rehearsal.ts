import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifySummary } from '../../../scripts/baseline/ci-summary.ts';
import type { OperatorPorts, operator } from '../main.ts';
import { candidateId, initializeRecords, openRecords } from '../records.ts';
import {
  type ActionPorts,
  attemptId,
  automaticPreviewQualified,
  type ReviewSnapshot,
} from '../release.ts';
import { baselineFixture } from './baseline-fixture.ts';
import { nativeFixture as fixture } from './ci-fixture.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export function controlledProtection() {
  return {
    strictBase: true,
    exclusiveUpdate: true,
    bypass: false,
    autoMerge: false,
    required_status_checks: {
      strict: true,
      checks: [{ context: 'Vercel CI', app_id: 8329 }],
    },
  };
}

/** Synthetic provider observations only. No project setting or deployment is changed. */
export function controlledGitPreview(live: Awaited<ReturnType<ActionPorts['read']>>, now: number) {
  live.project.automaticPaths = ['git'];
  const route: NonNullable<typeof live.project.gitPreview> = {
    subject: candidateId(live.candidate),
    project: live.project.id,
    deploymentId: live.preview?.deployment.id ?? null,
    source: 'ordinary-approved-push',
    environment: 'preview',
    resources: 'scoped-non-production',
    isolated: true,
    privileged: false,
    qualified: true,
    approved: true,
    issued: now - 1,
    expires: now + 60_000,
    revoked: false,
  };
  live.project.gitPreview = route;
  return route;
}

/** Fixed, non-routable example. No file paths or providers are
 * accepted from the invoking user. Never load production grants in this mode. */
export function controlledReview(f = fixture(2)) {
  const { teamId, invocationId, attempt, controls, suites, tools, expires } = f.approved;
  const candidate = f.current.candidate;
  candidate.generation++;
  const id = candidateId(candidate),
    run = { teamId, invocationId, attempt };
  const binding = {
    version: 2 as const,
    candidate: id,
    attempt: attemptId(run),
    projection: candidate.projection,
    policy: candidate.policy,
  };
  const proof = { ...binding, issued: f.webkit.run.started.startedAt - 1, expires };
  const input = sha('controlled input');
  const summary = verifySummary(f.summary, {
    projection: candidate.projection,
    controls,
    tools,
    suites,
  });
  const bundle: ReviewSnapshot['bundle'] = {
    ...binding,
    input,
    task: 'ci:checks',
    summary,
    deepsec: {
      ...proof,
      issuer: 'vercel-labs-deepsec',
      status: 'pass',
      reference: sha('controlled verdict'),
    },
    prompt: {
      ...proof,
      issuer: 'independent-review',
      status: 'not-applicable',
      reference: sha('controlled classification'),
    },
  };
  const approval = {
    ...binding,
    input,
    controls,
    suites,
    tools,
    approvedDigest: sha(JSON.stringify(bundle)),
    validUntil: expires,
    changed: false,
    withdrawn: [] as string[],
  };
  const path = 'specs/999-controlled/tasks.md',
    definition = 'T001 Check controlled fixture',
    frozen = `- [ ] ${definition}\n`;
  const tasks = {
    path,
    activePath: path,
    inventory: candidate.inventory,
    frozen,
    current: frozen.replace('[ ]', '[X]'),
    proofs: [{ task: 'T001', definition: sha(definition), reference: 'controlled' }],
  };
  let offline = false;
  const ports: OperatorPorts = {
    ci: {
      preview: f.preview,
      now: () => f.now,
      current: async () => structuredClone(f.current),
      boundary: () => f.witness(),
      get: async (p) => {
        if (offline) throw Error('private transport detail');
        return structuredClone(f.read(p));
      },
    },
    review: async () => structuredClone({ run, approval, bundle }),
    read: async () => ({
      candidate,
      openPRs: [candidate.pr],
      ready: true,
      attempt: binding.attempt,
      input,
      reference: approval.approvedDigest,
      nativeStatus: {
        context: 'Vercel CI',
        appId: 8329,
        head: candidate.head,
        invocationId,
        state: 'success',
      },
      operatorAvailable: true,
      project: {
        id: 'prj_example',
        deployments: 1,
        automaticPaths: [],
        manifest: candidate.projection,
      },
      approvedProject: 'prj_example',
      protection: controlledProtection(),
      mergeTree: candidate.tree,
      preview: null,
    }),
    tasks: async () => structuredClone(tasks),
    frozenMember: (inventory, file, digest) =>
      inventory === candidate.inventory && file === path && digest === sha(frozen),
    proof: (subject, task, digest, ref) =>
      subject === id && task === 'T001' && digest === sha(definition) && ref === 'controlled',
    grant: (action, subject) => subject === id && action === 'preview',
    baseline: async (subject) =>
      baselineFixture({
        version: 2,
        candidate: subject,
        attempt: binding.attempt,
        revision: candidate.head,
        input,
        state: 'passed',
        reference: approval.approvedDigest,
      }),
  };
  return {
    f,
    candidate,
    id,
    ports,
    tasks,
    approval,
    bundle,
    expires,
    disconnect: () => {
      offline = true;
    },
  };
}

export async function rehearse(create: typeof operator) {
  const { f, candidate, id, ports, tasks, approval, bundle, expires, disconnect } =
    controlledReview();
  const { frozen } = tasks;
  assert.equal((await create(f.approved, ports).review()).state, 'blocked');
  const service = create(f.approved, ports, candidate.generation);
  const { state: review } = await service.review();
  assert.equal(review, 'passed');
  const result = await service.decide('preview');
  assert.equal(result.state, 'passed');
  assert.equal(result.guard.status, 'in_progress');
  assert.equal(result.guard.conclusion, null);
  assert.equal((await service.decide('merge')).state, 'blocked');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'controlled-review-'));
  try {
    const ledger = join(root, 'effects'),
      pin = join(root, 'pin');
    initializeRecords(ledger, pin);
    const wake = {
      active: true,
      enabled: true,
      candidateId: id,
      lastChecked: f.now - 900000,
      retryAfter: 0,
    };
    let pages = 0;
    let disableDuringRead = false;
    const reconcile = (reason: 'tick' | 'operator' | 'check', signal?: AbortSignal) =>
      service.readiness(
        reason,
        openRecords(ledger, pin),
        {
          wake: async () => ({ ...wake }),
          current: async () => ({
            repository: candidate.repository,
            pr: candidate.pr,
            head: candidate.head,
            base: candidate.base,
            open: true,
            draft: false,
          }),
          timeline: async () => {
            pages++;
            if (disableDuringRead) wake.enabled = false;
            return {
              events: [
                {
                  id: 1,
                  event: 'ready_for_review',
                  created_at: new Date(f.now - 1000).toISOString(),
                },
              ],
              next: null,
            };
          },
          classification: async () => ({
            candidateId: id,
            complete: true,
            changed: [],
            uses: [],
            expires,
          }),
          grant: async () => null,
          valid: async () => {
            throw Error('no model work');
          },
          evaluate: async () => {
            throw Error('no model work');
          },
        },
        signal,
      );
    wake.enabled = false;
    assert.equal((await reconcile('tick')).state, 'idle');
    wake.enabled = true;
    wake.lastChecked++;
    assert.equal((await reconcile('tick')).state, 'idle');
    wake.lastChecked--;
    wake.retryAfter = f.now + 1;
    assert.equal((await reconcile('check')).state, 'idle');
    wake.retryAfter = 0;
    wake.candidateId = sha('earlier');
    assert.equal((await reconcile('operator')).state, 'blocked');
    wake.candidateId = id;
    assert.equal((await reconcile('tick', AbortSignal.abort())).state, 'blocked');
    assert.equal(pages, 0);
    disableDuringRead = true;
    assert.equal((await reconcile('tick')).state, 'blocked');
    assert.equal(openRecords(ledger, pin).effect(id, 'no-change'), undefined);
    disableDuringRead = false;
    wake.enabled = true;
    const zero = await reconcile('tick');
    assert.equal(zero.state, 'exempt');
    assert.equal(openRecords(ledger, pin).effect(id, 'no-change')?.cost, 0);
    wake.lastChecked = f.now;
    for (const reason of ['operator', 'check'] as const)
      assert.deepEqual(await reconcile(reason), zero);
    assert.equal(result.guard.summary.check, 'Merge eligibility');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  assert.ok(!existsSync(root));
  tasks.current = frozen;
  const draft = await ports.read(new AbortController().signal);
  draft.ready = false;
  controlledGitPreview(draft, f.now);
  assert.equal(automaticPreviewQualified(candidate, draft, f.now), true);
  assert.equal((await service.review()).state, 'passed');
  const { state: reopened } = await service.decide('preview');
  assert.equal(reopened, 'blocked');
  tasks.current = frozen.replace('[ ]', '[X]');
  assert.ok(bundle.deepsec);
  approval.withdrawn.push(bundle.deepsec.reference);
  const { state: withdrawn } = await service.review();
  assert.equal(withdrawn, 'blocked');
  approval.withdrawn = [];
  disconnect();
  const { state: outage } = await service.review();
  assert.equal(outage, 'blocked');
  bundle.deepsec.status = 'fail';
  approval.approvedDigest = sha(JSON.stringify(bundle));
  const { state: adverse } = await service.review();
  assert.equal(adverse, 'failed');
  return {
    scope: 'controlled',
    review,
    preview: result.guard.status,
    eligibility: result.guard.summary.check,
    adverse,
    outage,
    withdrawn,
    reopened,
    cleanup: true,
  };
}
