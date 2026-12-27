import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fingerprint } from '../../../scripts/baseline/evidence.ts';
import { type ReviewBundleV2, reviewsV2 } from '../../../scripts/baseline/reviews.ts';
import { inspectCi, inspectCore } from '../ci.ts';
import { type DeepsecInput, type DeepsecScanResult, issueDeepsec } from '../deepsec.ts';
import { candidateId } from '../records.ts';
import { attemptId } from '../release.ts';
import { requireNativeGrant } from './admission.ts';
import { terminalCiPorts } from './boundary.ts';
import { captureEvidence } from './capture.ts';
import { CheckFailed } from './operator.ts';
import { type Stage, verifiedSnapshot } from './stage.ts';
import { readPrivate } from './store.ts';

type Binding = Pick<ReviewBundleV2, 'candidate' | 'attempt' | 'projection' | 'policy'>;

/** Read the private issuer's original output. Never forward its scan contents. */
export function issuedVerdict(report: unknown, binding: Binding, now: number) {
  const { input, scan, outcome } = report as {
    input: DeepsecInput;
    scan: DeepsecScanResult;
    outcome: unknown;
  };
  // issueDeepsec is a deterministic validator over retained bytes, not a scanner.
  const computed = issueDeepsec(input, scan);
  assert.ok(computed.ok);
  assert.deepEqual(computed, outcome);
  const { verdict } = computed.issued;
  for (const key of ['candidate', 'attempt', 'projection', 'policy'] as const)
    assert.equal(verdict[key], binding[key]);
  assert.ok(Number.isSafeInteger(now) && verdict.issued <= now && now < verdict.expires);
  return verdict;
}

type Source = Omit<Parameters<typeof captureEvidence>[0], 'results'> &
  Pick<Stage, 'active' | 'provider'>;

/** Join at use time. Only the provider supplies the execution summary. The
 * protected operator pins the original bytes across every asynchronous read. */
export async function joinChecks(source: Source, phase: 'browser' | 'terminal') {
  const { grant, records, root, now, signal, provider } = source;
  requireNativeGrant(grant, now());
  const { approved } = grant;
  assert.ok('pr' in approved.candidate);
  const pin = { ...approved, candidate: approved.candidate };
  const attempt = attemptId(pin);
  const request = createHash('sha256').update(JSON.stringify(grant)).digest('hex');
  const files = new Map<string, string>();
  function active() {
    signal.throwIfAborted();
    assert.ok(source.active());
    for (const [path, text] of files) assert.ok(readPrivate(path) === text);
    return true;
  }
  function load(name: string) {
    const path = join(root, `${name}-${attempt}.json`);
    const text = readPrivate(path);
    files.set(path, text);
    const value = JSON.parse(text);
    // Accept the issuer's pretty JSON as well as compact machine output.
    assert.ok([JSON.stringify(value), JSON.stringify(value, null, 2)].includes(text.trimEnd()));
    return value;
  }
  active();
  const observation = load('observation');
  assert.equal(observation.request, request);
  const { current, input, withdrawn, audit, browser, pins, issued, expires } = observation;
  const { project, id } = browser.preview.deployment;
  assert.equal(project, grant.plan.projectId);
  const ci = terminalCiPorts(
    pin,
    { records, audit: async () => audit },
    {
      ...provider,
      preview: { projectId: project, deploymentId: id },
      current: async () => current,
    },
  );
  const execution = await (phase === 'browser' ? inspectCore : inspectCi)(pin, ci);
  active();
  if (execution.state === 'failed') throw new CheckFailed();
  assert.equal(execution.state, 'passed');
  assert.ok(fingerprint(input) && Array.isArray(withdrawn) && withdrawn.every(fingerprint));
  const binding = {
    candidate: candidateId(current.candidate),
    attempt,
    projection: pin.candidate.projection,
    policy: pin.candidate.policy,
  };
  const deepsec = issuedVerdict(load('deepsec'), binding, now());
  assert.ok(!withdrawn.includes(deepsec.reference) && records.available(deepsec.reference));
  const { decision: prompt, changed } =
    deepsec.status === 'pass' ? load('prompt') : { decision: undefined, changed: null };
  if (deepsec.status === 'pass') {
    assert.ok(prompt && prompt.issuer === 'independent-review' && prompt.version === 2);
    for (const key of ['candidate', 'attempt', 'projection', 'policy'] as const)
      assert.equal(prompt[key], binding[key]);
    assert.ok(
      fingerprint(prompt.reference) &&
        !withdrawn.includes(prompt.reference) &&
        records.available(prompt.reference),
    );
    assert.ok(prompt.issued <= now() && now() < prompt.expires);
  }
  const bundle: ReviewBundleV2 = {
    version: 2,
    ...binding,
    input,
    task: 'ci:checks',
    summary: execution.summary,
    deepsec,
    prompt,
  };
  const body = {
    purpose: 'turas-ci-checks/v1',
    attempt,
    issued,
    expires: Math.min(expires, execution.expires, deepsec.expires, prompt?.expires ?? expires),
    current,
    bundle,
    input,
    withdrawn,
    audit,
    changed,
    browser,
    pins,
  };
  const raw = JSON.stringify(body);
  const base = { approved: pin, records, active, request, provider };
  const snapshot = verifiedSnapshot({ ...base, read: () => raw });
  const review = await snapshot.host.review(binding.candidate, signal);
  const status = reviewsV2(bundle, review.approval, snapshot.now());
  if (status === 1 && phase === 'terminal') throw new CheckFailed();
  assert.notEqual(status, 2);
  const captured = captureEvidence({
    ...source,
    results: () => {
      active();
      return JSON.stringify({ request, body });
    },
  });
  return { ...base, read: captured.read };
}
