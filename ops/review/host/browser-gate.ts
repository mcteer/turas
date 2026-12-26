import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fingerprint } from '../../../scripts/baseline/evidence.ts';
import { securityDecision } from '../../../scripts/baseline/reviews.ts';
import { browserChallenge, inspectCore } from '../ci.ts';
import { candidateId } from '../records.ts';
import { aggregateReview, attemptId, automaticPreviewQualified } from '../release.ts';
import { terminalCiPorts } from './boundary.ts';
import { type BrowserStatusPorts, publishBrowserStatus } from './browser-status.ts';
import type { HostedReview } from './operator.ts';

export type BrowserGate = Pick<
  HostedReview,
  'approved' | 'generation' | 'sources' | 'provider' | 'records'
> &
  Pick<HostedReview['ports'], 'read' | 'review'> & {
    // The scheduler starts security review alongside the native job. This is a
    // read of its detached verdict, not a trigger to run it again.
    early: HostedReview['ports']['review'];
    // The existing evaluator owns idempotency for this candidate and attempt.
    prompts(subject: string, attempt: string, signal: AbortSignal): Promise<void>;
    active(): boolean;
    status: Omit<BrowserStatusPorts, 'authorize' | 'records'>;
  };

/** Called by the protected scheduler while ci:webkit waits. Never wait for the
 * enclosing invocation to complete, nor grant merge authority from this step. */
export async function admitBrowser(host: BrowserGate, signal: AbortSignal) {
  try {
    const pin = structuredClone(host.approved);
    const candidate = { ...pin.candidate, generation: host.generation };
    const subject = candidateId(candidate),
      attempt = attemptId(pin);
    const { records } = host;
    const ci = terminalCiPorts(pin, { ...host.sources, records }, host.provider);
    function current() {
      signal.throwIfAborted();
      assert.ok(host.active() && records.available(subject) && records.available(attempt));
    }
    current();
    const early = structuredClone(await host.early(subject, signal));
    const { approval, bundle, run } = early;
    assert.ok(
      approval.candidate === subject &&
        approval.attempt === attempt &&
        attemptId(run) === attempt &&
        approval.controls === pin.controls &&
        approval.projection === candidate.projection &&
        approval.policy === candidate.policy,
    );
    const scan = securityDecision(bundle, approval, ci.now());
    assert.ok(bundle.deepsec && records.available(bundle.deepsec.reference));
    const challenge = await browserChallenge(pin, ci, signal);
    async function deployment() {
      current();
      const live = structuredClone(await host.read(signal));
      assert.ok(
        live.operatorAvailable &&
          live.attempt === attempt &&
          live.input === approval.input &&
          live.preview &&
          automaticPreviewQualified(candidate, live, ci.now()),
      );
      const { deployment } = live.preview;
      assert.ok(
        deployment.project === ci.preview.projectId &&
          deployment.id === ci.preview.deploymentId &&
          fingerprint(deployment.build) &&
          /^https:\/\/[a-z0-9-]+\.vercel\.app$/.test(deployment.origin),
      );
      return deployment;
    }
    const preview = await deployment();
    const scope = {
      ref: pin.ref,
      head: candidate.head,
      projection: candidate.projection,
      challenge,
      origin: preview.origin,
    };
    if (scan === 0 && approval.changed && !bundle.prompt) {
      // Preview lookup and provider reads can outlive the detached approval.
      // Recheck before starting model work, not just before admitting WebKit.
      assert.deepEqual(await host.early(subject, signal), early);
      current();
      assert.ok(records.available(bundle.deepsec.reference));
      assert.equal(securityDecision(bundle, approval, ci.now()), 0);
      await host.prompts(subject, attempt, signal);
    }
    async function decision() {
      current();
      assert.deepEqual(await deployment(), preview);
      const snapshot = structuredClone(await host.review(subject, signal));
      assert.deepEqual(snapshot.bundle.deepsec, bundle.deepsec);
      assert.equal(snapshot.approval.changed, approval.changed);
      assert.equal(snapshot.approval.input, approval.input);
      assert.equal(snapshot.approval.controls, pin.controls);
      const verdict = await aggregateReview(candidate, {
        now: ci.now,
        execution: () => inspectCore(pin, ci),
        review: host.review,
      });
      assert.deepEqual(await host.review(subject, signal), snapshot);
      const exit =
        verdict.state === 'failed' ? 1 : verdict.state === 'passed' && scan === 0 ? 0 : 2;
      if (exit === 0) {
        assert.ok(snapshot.bundle.prompt && records.available(snapshot.bundle.prompt.reference));
        assert.ok(
          verdict.state === 'passed' &&
            verdict.decision.attempt === attempt &&
            verdict.decision.reference === snapshot.approval.approvedDigest,
        );
      }
      assert.ok(bundle.deepsec && records.available(bundle.deepsec.reference));
      current();
      const digest = createHash('sha256')
        .update(JSON.stringify([subject, attempt, preview, snapshot.approval.approvedDigest, exit]))
        .digest('hex');
      return { scope, exit, digest, active: true } as const;
    }
    const result = await decision();
    await publishBrowserStatus(
      scope,
      result.exit,
      result.digest,
      {
        ...host.status,
        records,
        async authorize() {
          assert.equal(await browserChallenge(pin, ci, signal), challenge);
          return decision();
        },
      },
      signal,
      attempt,
    );
    return result.exit === 0 ? 'passed' : result.exit === 1 ? 'failed' : 'blocked';
  } catch {
    return 'blocked';
  }
}
