import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { CiPorts } from '../ci.ts';
import { candidateId } from '../records.ts';
import { attemptId, type ReviewSnapshot } from '../release.ts';
import { stageBaseline } from './assembly.ts';
import type { ManagedPull } from './bootstrap.ts';
import type { BrowserGate } from './browser-gate.ts';
import { CheckFailed, promptSteps, runHostedReview } from './operator.ts';

type Collection = Parameters<typeof stageBaseline>[0];
export type Stage = Pick<Collection, 'approved' | 'records'> & {
  root: string;
  request: string;
  /** Protected check output reader, never a CLI input. */
  read(): string;
  active(): boolean;
  provider: Pick<CiPorts, 'now' | 'get'> & {
    pulls(signal: AbortSignal): Promise<(ManagedPull & { draft: boolean })[]>;
  };
};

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
    sources: {
      audit: async () => {
        now();
        return audit;
      },
    },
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
    browser: body.browser,
    now,
  };
}

/** Terminal collection and pre-terminal admission use the same protected source but never
 * substitute a running browser task for a completed one. */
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

type Preview = NonNullable<Awaited<ReturnType<BrowserGate['read']>>['preview']>;
/** A separate writer role consumes current automated results, never the review
 * process's authority. Changed uses need a completed independent evaluation. */
export async function admitInstalledBrowser(
  source: Omit<Stage, 'root'>,
  writer: {
    projectId: string;
    verify(deployment: Preview['deployment']): Promise<void>;
    status(): Promise<BrowserGate['status']>;
  },
  signal: AbortSignal,
) {
  try {
    signal.throwIfAborted();
    const { host, browser, now } = verifiedSnapshot(source);
    const live: Awaited<ReturnType<BrowserGate['read']>> = browser;
    assert.ok(live.ready === true && live.preview && live.preview.smoke === null);
    assert.equal(live.project.id, writer.projectId);
    const { deployment } = live.preview;
    const read = async () => {
      signal.throwIfAborted();
      now();
      await writer.verify(structuredClone(deployment));
      now();
      return structuredClone(live);
    };
    await read();
    const pulls = await host.provider.pulls(signal);
    assert.ok(
      pulls.some(
        (p) =>
          p.number === host.approved.candidate.pr &&
          p.head === host.approved.candidate.head &&
          p.base === host.approved.candidate.base &&
          `refs/heads/${p.branch}` === host.approved.ref,
      ),
    );
    const status = await writer.status();
    const result = await runHostedReview(
      'browser',
      {
        ...host,
        read,
        status,
        early: host.review,
        active: () => {
          now();
          return !signal.aborted;
        },
        prompts: async () => {
          throw Error('Independent evaluation pending');
        },
      },
      signal,
    );
    return result.state;
  } catch {
    return 'blocked' as const;
  }
}
