import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { fingerprint, observation, validate } from '../../../scripts/baseline/evidence.ts';
import { inspectCi } from '../ci.ts';
import { type HostPorts, runOperator } from '../main.ts';
import { candidateId } from '../records.ts';
import { aggregateReview, attemptId, guardFor, type ReviewSnapshot } from '../release.ts';
import { terminalCiPorts } from './boundary.ts';
import { admitBrowser, type BrowserGate } from './browser-gate.ts';
import { publishPrivate, readPrivate } from './store.ts';

type FailureJob = Parameters<NonNullable<HostPorts['repair']>>[0];
export type HostedReview = Omit<HostPorts, 'ports'> & {
  ports: Omit<HostPorts['ports'], 'ci'>;
  /** Protected scheduler inbox, never supplied by the PR or review result. */
  repairInbox?: {
    root: string;
    current(job: FailureJob): boolean;
    /** Serialize delivery and readback with assignment and access changes. */
    withAuthority<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T>;
  };
  sources: Omit<Parameters<typeof terminalCiPorts>[1], 'records'>;
  provider: Parameters<typeof terminalCiPorts>[2];
};

/** Protected installation entry point. Return a local review summary; only
 * independently authorized private repair jobs may reach the scheduler inbox. */
export async function runHostedReview(
  ...args:
    | [command: 'browser', host: BrowserGate, signal: AbortSignal]
    | [command: 'review' | 'guard', host: HostedReview, signal?: AbortSignal]
) {
  const [command, host, signal] = args;
  if (command === 'browser') return { state: await admitBrowser(host, signal) };
  const action = command === 'guard' ? 'merge' : 'review';
  try {
    if (command !== 'review' && command !== 'guard') throw Error('Unsupported command');
    const { ports, sources, provider, repairInbox, ...base } = host;
    const { records, approved } = base;
    if (repairInbox !== undefined) {
      assert.ok(isAbsolute(repairInbox.root) && !base.repair && !base.repairReadback);
      // A private notification is not authority to edit or publish. Only the
      // separately authenticated assignment may advance this workflow.
      const deliver = (job: FailureJob, abort: AbortSignal, send: boolean) =>
        repairInbox.withAuthority(abort, async () => {
          abort.throwIfAborted();
          const { subject, attempt, reference } = job;
          assert.ok(
            subject === base.permit.subject &&
              [subject, attempt, reference].every(
                (ref) => fingerprint(ref) && records.available(ref),
              ),
          );
          const raw = JSON.stringify({ subject, attempt, reference });
          const workflow = createHash('sha256').update(raw).digest('hex');
          const path = join(repairInbox.root, `failure-${workflow}.json`);
          assert.ok(records.available(workflow) && repairInbox.current(job) === true);
          if (send) publishPrivate(path, raw);
          assert.equal(readPrivate(path), raw);
          return job;
        });
      base.repair = async (job, abort) => {
        await deliver(job, abort, true);
      };
      base.repairReadback = (job, abort) => deliver(job, abort, false);
    }
    const ci = terminalCiPorts(approved, { ...sources, records }, provider);
    return await runOperator(command, { ...base, ports: { ...ports, ci } }, signal);
  } catch {
    return guardFor(action, 'blocked', 0).summary;
  }
}

export class CheckFailed extends Error {
  override name = 'CheckFailed';
}

type ChangedProof = {
  candidate: string;
  attempt: string;
  prompt: string;
  evaluation: string;
} & ({ human: string } | { policy: string });
type Collection = Pick<
  HostedReview,
  'approved' | 'generation' | 'sources' | 'records' | 'provider'
> & {
  review: HostedReview['ports']['review'];
  // Protected reader verifies the assessment, policy receipt or human signature and rollback,
  // returning only references for the approved prompt decision. Never from argv.
  changed?(subject: string, signal: AbortSignal): Promise<ChangedProof>;
};

/** Use the same prompt evidence before WebKit and during terminal collection. */
export function promptSteps(
  { approval, bundle }: ReviewSnapshot,
  extra: ChangedProof | undefined,
  records: Collection['records'],
) {
  const steps: [string, string][] = [];
  if (approval.changed) {
    assert.ok(
      bundle.prompt &&
        extra &&
        extra.candidate === approval.candidate &&
        extra.attempt === approval.attempt &&
        extra.prompt === bundle.prompt.reference,
    );
    steps.push(['dspy-gepa', extra.evaluation]);
    if (bundle.prompt.routine) {
      assert.ok('policy' in extra && !('human' in extra));
      assert.deepEqual(bundle.prompt.routine, {
        policy: extra.policy,
        evaluation: extra.evaluation,
      });
      steps.push(['policy-approval', extra.policy]);
    } else {
      assert.ok('human' in extra && !('policy' in extra));
      steps.push(['human-approval', extra.human]);
    }
  }
  const refs = new Set([
    approval.approvedDigest,
    bundle.deepsec?.reference,
    bundle.prompt?.reference,
  ]);
  for (const [, ref] of steps) {
    assert.ok(
      fingerprint(ref) &&
        !refs.has(ref) &&
        records.available(ref) &&
        !approval.withdrawn.includes(ref),
    );
    refs.add(ref);
  }
  return steps;
}

/** Collect BASE04 before baseline assembly. No Preview or task
 * approval is needed to observe a CI decision. Never persist a partial set. */
export async function collectHostedEvidence(host: Collection) {
  try {
    const { records, generation, sources, provider } = host;
    const approved = structuredClone(host.approved);
    const candidate = { ...approved.candidate, generation };
    const unchanged = records.fence();
    const ci = terminalCiPorts(approved, { ...sources, records }, provider);
    const start = performance.now();
    const snapshots: { review: ReviewSnapshot; extra?: ChangedProof }[] = [];
    let hosted: string | undefined;
    let providerFailed = false;
    const aggregate = await aggregateReview(candidate, {
      now: ci.now,
      async review(subject, signal) {
        const review = structuredClone(await host.review(subject, signal));
        const extra = review.approval.changed
          ? structuredClone(await host.changed?.(subject, signal))
          : undefined;
        snapshots.push({ review, extra });
        return review;
      },
      async execution() {
        const verified = await inspectCi(approved, ci);
        providerFailed = verified.state === 'failed';
        // Commit only the exact summary authenticated by both provider reads,
        // scoped to this execution even when readiness advances the generation.
        if (verified.state === 'passed') {
          hosted = createHash('sha256')
            .update(
              JSON.stringify([
                'turas-native-ci/v3',
                candidateId(approved.candidate),
                attemptId(approved),
                approved.controls,
                approved.qualification,
                verified.summary,
              ]),
            )
            .digest('hex');
        }
        return verified;
      },
    });
    if (providerFailed && aggregate.state === 'failed') throw new CheckFailed();
    if (aggregate.state !== 'passed') return null;
    const { decision } = aggregate;
    assert.equal(snapshots.length, 2);
    assert.deepEqual(snapshots[0], snapshots[1]);
    const {
      review: { approval, bundle },
      extra,
    } = snapshots[0];
    assert.ok(bundle.deepsec && bundle.prompt);
    assert.ok(hosted);
    const steps: [string, string][] = [
      ['ci:gate', decision.reference],
      ['deepsec', bundle.deepsec.reference],
      ['prompt-diff', bundle.prompt.reference],
      ['hosted', hosted],
    ];
    steps.push(...promptSteps(snapshots[0].review, extra, records));
    assert.equal(new Set(steps.map(([, ref]) => ref)).size, steps.length);
    const now = ci.now();
    assert.ok(Number.isSafeInteger(now) && now < aggregate.expires);
    const elapsed = Math.round(performance.now() - start);
    const observations = steps.map(([command, ref]) => {
      assert.ok(fingerprint(ref) && records.available(ref) && !approval.withdrawn.includes(ref));
      const row = {
        ...observation('BASE04', command, 'pass'),
        revision: decision.revision,
        input: decision.input,
        run: decision.attempt,
        contributor: 'ci-runner',
        environment: 'CI',
        timestamp: new Date(now).toISOString(),
        elapsed,
        artifacts: [ref],
        observed: command === 'prompt-diff' ? (approval.changed ? 'changed' : 'unchanged') : 'pass',
      };
      validate(row);
      return row;
    });
    assert.ok(unchanged());
    return { aggregate, observations };
  } catch (error) {
    if (error instanceof CheckFailed) throw error;
    return null;
  }
}
