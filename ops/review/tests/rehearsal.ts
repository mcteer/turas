import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifySummary } from '../../../scripts/baseline/ci-summary.ts';
import type { GuardPorts } from '../github.ts';
import type { OperatorPorts, operator } from '../main.ts';
import { candidateId, initializeRecords, openRecords } from '../records.ts';
import { attemptId, type ReviewSnapshot } from '../release.ts';
import { baselineFixture } from './baseline-fixture.ts';
import { fixture } from './ci-fixture.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** Fixed, non-routable example. No file paths, providers, or check IDs are
 * accepted from the invoking user. Never load production grants in this mode. */
export function controlledReview() {
  const f = fixture(2);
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
  const proof = { ...binding, issued: f.now - 1, expires };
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
  const target = {
    repository: candidate.repository,
    pr: candidate.pr,
    head: candidate.head,
    generation: candidate.generation,
    checkId: 1,
    sender: 101,
    name: 'Turas / release',
  };
  let offline = false;
  const ports: OperatorPorts = {
    ci: {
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
      expectedSender: 101,
      sender: 101,
      operatorAvailable: true,
      project: {
        id: 'prj_example',
        deployments: 1,
        automaticPaths: [],
        manifest: candidate.projection,
      },
      approvedProject: 'prj_example',
      protection: { strictBase: true, exclusiveUpdate: true, bypass: false, autoMerge: false },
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
    target,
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
  const { f, candidate, id, ports, target, tasks, approval, bundle, expires, disconnect } =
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
  let writes = 0;
  let publication: string;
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
    let observed: Awaited<ReturnType<GuardPorts['readback']>> = null;
    const writer = (): Omit<GuardPorts, 'decision'> => ({
      records: openRecords(ledger, pin),
      target,
      sequence: 1,
      current: async () => ({ ...target, sequence: 1, available: true }),
      readback: async () => structuredClone(observed),
      write: async (check) => {
        writes++;
        observed = structuredClone(check);
        throw Error('lost acknowledgement');
      },
    });
    const wrong = writer();
    wrong.target = { ...target, sender: 102 };
    wrong.current = async () => ({ ...wrong.target, sequence: 1, available: true });
    assert.equal(await service.publish('preview', wrong), 'blocked');
    assert.equal(writes, 0);
    assert.equal(await service.publish('preview', writer()), 'blocked');
    publication = await create(f.approved, ports, candidate.generation).publish(
      'preview',
      writer(),
    );
    assert.equal(publication, 'confirmed');
    assert.equal(writes, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  assert.ok(!existsSync(root));
  tasks.current = frozen;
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
    publication,
    writes,
    adverse,
    outage,
    withdrawn,
    reopened,
    cleanup: true,
  };
}
