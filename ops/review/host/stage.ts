import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fingerprint, validate } from '../../../scripts/baseline/evidence.ts';
import type { CiPorts } from '../ci.ts';
import { candidateId } from '../records.ts';
import { attemptId, type ReviewSnapshot } from '../release.ts';
import { stageBaseline } from './assembly.ts';
import type { ManagedPull } from './bootstrap.ts';
import { CheckFailed, collectHostedEvidence, promptSteps } from './operator.ts';
import { publishPrivate, readPrivate } from './store.ts';
import type { verifyGitPreview } from './vercel-get.ts';

type Collection = Parameters<typeof stageBaseline>[0];
export type Stage = Pick<Collection, 'approved' | 'records'> & {
  root: string;
  request: string;
  /** Protected check output reader, never a CLI input. */
  read(): string;
  active(): boolean;
  provider: Pick<CiPorts, 'now' | 'get'> & {
    verifyPreview(
      deployment: Parameters<typeof verifyGitPreview>[2],
      signal: AbortSignal,
    ): Promise<void>;
    pulls(signal: AbortSignal): Promise<(ManagedPull & { draft: boolean })[]>;
  };
};

/** Each CI audit rechecks the Git deployment from the provider, never only the task log. */
export function previewAudit(
  provider: Stage['provider'],
  deployment: Parameters<typeof verifyGitPreview>[2],
  audit: unknown,
  active: () => void,
) {
  assert.ok(fingerprint(deployment.build));
  return async (signal: AbortSignal) => {
    active();
    await provider.verifyPreview(structuredClone(deployment), signal);
    active();
    return audit;
  };
}

/** Resolve automated results from the protected store. The provider ports
 * still authenticate the exact CI graph, task logs and PR on every decision. */
export function verifiedSnapshot(source: Omit<Stage, 'root'>) {
  const { records, provider } = source;
  const approved = structuredClone(source.approved);
  const raw = source.read();
  const body = JSON.parse(raw);
  assert.equal(raw, JSON.stringify(body));
  assert.equal(body.purpose, 'turas-ci-checks/v1');
  const attempt = attemptId(approved);
  assert.equal(body.attempt, attempt);
  const { issued, expires, current, bundle, input, withdrawn, audit, changed, pins } = body;
  const subject = candidateId(current.candidate);
  const { teamId, invocationId, controls, tools, suites } = approved;
  assert.ok(!('baseline' in body) && !('review' in body));
  assert.ok(changed === null || (changed && typeof changed === 'object'));
  // Bind the check outputs to the active grant, never to caller-supplied authority.
  const review: ReviewSnapshot = {
    bundle,
    run: { teamId, invocationId, attempt: approved.attempt },
    approval: {
      version: 2,
      candidate: subject,
      attempt,
      projection: approved.candidate.projection,
      policy: approved.candidate.policy,
      input,
      controls,
      tools,
      suites,
      withdrawn,
      validUntil: expires,
      changed: changed !== null,
      approvedDigest: createHash('sha256').update(JSON.stringify(bundle)).digest('hex'),
    },
  };
  assert.ok(
    Number.isSafeInteger(issued) &&
      Number.isSafeInteger(expires) &&
      issued >= approved.issued &&
      expires <= approved.expires &&
      expires - issued <= 300000,
  );
  const reference = createHash('sha256').update(raw).digest('hex');
  const refs = [attempt, subject, reference, source.request];
  if (bundle.deepsec?.status === 'pass' && bundle.prompt?.status === 'pass') {
    for (const [, ref] of promptSteps(review, changed, records)) refs.push(ref);
  }
  function now() {
    const time = provider.now();
    assert.ok(
      issued <= time &&
        time < expires &&
        source.active() &&
        source.read() === raw &&
        refs.every((ref) => records.available(ref)),
    );
    return time;
  }
  now();
  // Pin the provider's virtual deployment independently of the task logs.
  const deployment = body.browser.preview.deployment;
  const host: Collection = {
    approved,
    records,
    generation: current.candidate.generation,
    sources: { audit: previewAudit(provider, deployment, audit, now) },
    provider: {
      preview: { projectId: deployment.project, deploymentId: deployment.id },
      get: provider.get,
      now,
      current: async () => {
        now();
        return current;
      },
      pulls: async (signal) => {
        const pulls = await provider.pulls(signal);
        now();
        assert.equal(pulls.find((p) => p.number === approved.candidate.pr)?.draft, false);
        return pulls;
      },
    },
    review: async (id) => {
      now();
      assert.equal(id, subject);
      return review;
    },
    changed: async (id) => {
      now();
      assert.equal(id, subject);
      return changed;
    },
  };
  return {
    host,
    pins,
    attestation: { reference, expires, request: source.request, issued },
    now,
  };
}

/** Stage terminal evidence from authenticated sources without running a launcher. */
export async function stageInstalled(source: Stage, signal = AbortSignal.timeout(30000)) {
  try {
    signal.throwIfAborted();
    const { host, pins, attestation } = verifiedSnapshot(source);
    return await stageBaseline(host, source.root, pins, attestation, signal);
  } catch (error) {
    if (error instanceof CheckFailed) throw error;
    return null;
  }
}

/** Archive a complete CI observation set independently of local storage evidence.
 * A receipt is audit evidence only: retries must authenticate the live checks again. */
export async function recordHosted(source: Stage) {
  const { host, attestation, now } = verifiedSnapshot(source);
  const result = await collectHostedEvidence(host);
  assert.ok(result);
  const { aggregate, observations } = result;
  const { reference } = aggregate.decision;
  const path = join(source.root, `hosted-${attestation.reference}.json`);
  const receipt = { version: 1, attestation, decision: aggregate.decision, observations };
  assert.ok(now() < aggregate.expires);
  try {
    publishPrivate(path, JSON.stringify(receipt));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const raw = readPrivate(path);
  const saved = JSON.parse(raw);
  // Keep the first observation IDs and timing; all substantive fields must match.
  for (const [i, row] of observations.entries()) {
    const { id, timestamp, elapsed } = saved.observations[i];
    Object.assign(row, { id, timestamp, elapsed });
    validate(row);
    assert.ok(Date.parse(timestamp) >= attestation.issued && Date.parse(timestamp) <= now());
  }
  assert.equal(raw, JSON.stringify(receipt));
  assert.ok(now() < aggregate.expires);
  return { reference, attestation: attestation.reference };
}
