import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { ciDecision } from '../../scripts/baseline/ci-gate.ts';
import { fingerprint } from '../../scripts/baseline/evidence.ts';
import {
  type ReviewApprovalV2,
  type ReviewBundleV2,
  reviewsV2,
} from '../../scripts/baseline/reviews.ts';
import { type CiApproval, checkDispatch, type inspectCi } from './ci.ts';
import { type Candidate, candidateId } from './records.ts';

type Run = { teamId: string; invocationId: string; attempt: number };
type Execution = Awaited<ReturnType<typeof inspectCi>>;
export type ReviewSnapshot = { run: Run; approval: ReviewApprovalV2; bundle: ReviewBundleV2 };
export type ReviewPorts = {
  now(): number;
  // Authenticated active pins and independent records, never from a candidate checkout.
  review(subject: string, signal: AbortSignal): Promise<ReviewSnapshot>;
  execution(subject: string, signal: AbortSignal): Promise<Execution>;
};

/** Bind the upstream checks task in the one native job, with no nested retries. */
export function attemptId({ teamId, invocationId, attempt }: Run) {
  if (
    !/^team_[\w-]+$/.test(teamId) ||
    !/^[\w-]+$/.test(invocationId) ||
    !Number.isSafeInteger(attempt) ||
    attempt < 1
  )
    throw Error('invalid execution identity');
  return createHash('sha256')
    .update(JSON.stringify([2, teamId, invocationId, attempt, 'Turborepo', 1, '//#ci:checks', 1]))
    .digest('hex');
}

export type Preflight = Omit<CiApproval, 'candidate' | 'invocationId'> & {
  candidate: Omit<Candidate, 'pr'>;
};
/** A first push has no invocation or PR yet. Only a separately authenticated
 * provider receipt can complete that binding, never another dispatch. */
export function dispatchBinding(pin: Preflight | CiApproval, identity: string) {
  checkDispatch(pin);
  const run = 'invocationId' in pin ? attemptId(pin) : null;
  const entries = (map: Record<string, unknown>) =>
    Object.keys(map)
      .sort()
      .map((k) => [k, map[k]]);
  return createHash('sha256')
    .update(
      JSON.stringify([
        'native-v2',
        identity,
        run,
        pin.teamId,
        pin.ref,
        pin.controls,
        pin.qualification,
        pin.attempt,
        entries(pin.tools),
        entries(pin.suites),
      ]),
    )
    .digest('hex');
}

export type Terminal = {
  operation: string;
  execution: string;
  attempt: string | null;
  receipt: string;
  state: 'succeeded' | 'failed' | 'cancelled';
} & ({ cost: number; shutdown?: never } | { cost: null; shutdown: string });

/** Bind an authenticated terminal observation to the original dispatch. Only a
 * counted attempt can substitute an independent shutdown receipt for a price. */
export function terminalReference(
  row: Terminal,
  run: Run | null,
  operation: string,
  execution: string,
  maximum: number | null,
  recoveryAttempt?: string,
) {
  const digest = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
  if (
    !row ||
    row.operation !== operation ||
    row.execution !== execution ||
    (run
      ? row.attempt !== attemptId(run)
      : !execution.startsWith('preflight:') ||
        (row.cost === null ? row.attempt !== recoveryAttempt : row.state === 'succeeded') ||
        (row.attempt !== null && !digest(row.attempt))) ||
    !digest(row.receipt) ||
    !['succeeded', 'failed', 'cancelled'].includes(row.state)
  )
    throw Error('Unconfirmed terminal result');
  const context = [operation, execution, row.attempt, row.state, row.cost, row.receipt];
  if (row.cost === null) {
    if (
      maximum !== null ||
      !digest(row.attempt) ||
      !digest(row.shutdown) ||
      row.shutdown === row.receipt
    )
      throw Error('Unconfirmed attempt shutdown');
    context.push(row.shutdown);
  } else if (
    'shutdown' in row ||
    !Number.isSafeInteger(row.cost) ||
    row.cost < 0 ||
    (maximum !== null && row.cost > maximum)
  )
    throw Error('Unconfirmed terminal charge');
  return createHash('sha256').update(JSON.stringify(context)).digest('hex');
}

const blocked = { state: 'blocked' } as const;
const failed = { state: 'failed' } as const;

/** Project the authenticated task completion into the existing bundle. The
 * attempt already binds the team, invocation and run; no private verdict file. */
export function nativeSecurity(
  binding: Pick<ReviewBundleV2, 'candidate' | 'attempt' | 'projection' | 'policy'>,
  issued: number,
  expires: number,
): NonNullable<ReviewBundleV2['deepsec']> {
  const { candidate, attempt, projection, policy } = binding;
  const reference = createHash('sha256')
    .update(
      JSON.stringify([
        'vercel-ci/v1',
        candidate,
        attempt,
        projection,
        policy,
        '//#ci:deepsec',
        1,
        'succeeded',
        issued,
      ]),
    )
    .digest('hex');
  return {
    version: 2,
    candidate,
    attempt,
    projection,
    policy,
    issued,
    expires,
    issuer: 'vercel-ci',
    status: 'pass',
    reference,
  };
}

/** Do not qualify earlier browser runs using decisions issued afterwards. */
export function orderedChecks(
  execution: Extract<Execution, { state: 'passed' }>,
  bundle: ReviewBundleV2,
) {
  const { prerequisitesEnded, browserStarted } = execution;
  return (
    !!bundle.deepsec &&
    Number.isSafeInteger(execution.deepsecEnded) &&
    same(bundle.deepsec, nativeSecurity(bundle, execution.deepsecEnded, execution.expires)) &&
    !!bundle.prompt &&
    Number.isSafeInteger(prerequisitesEnded) &&
    Number.isSafeInteger(browserStarted) &&
    Math.max(prerequisitesEnded, bundle.deepsec.issued) <= bundle.prompt.issued &&
    bundle.prompt.issued <= browserStarted
  );
}

/** Re-read independent authority around the provider observation. This result
 * is not an action grant and does not require a Preview, task list or status. */
export async function aggregateReview(candidate: Candidate, ports: ReviewPorts) {
  const signal = AbortSignal.timeout(60000);
  try {
    const id = candidateId(candidate);
    const start = ports.now();
    const read = async () => structuredClone(await ports.review(id, signal));
    const before = await read().catch(() => null);
    const execution = await ports.execution(id, signal).catch(() => null);
    if (candidateId(candidate) !== id || signal.aborted) return blocked;
    if (execution?.state === 'failed' && execution.candidateId === id) return failed;
    if (!before || !same(before, await read())) return blocked;
    const now = ports.now();
    if (
      signal.aborted ||
      !Number.isSafeInteger(start) ||
      now < start ||
      candidateId(candidate) !== id
    )
      return blocked;
    const { approval, bundle, run } = before;
    const attempt = attemptId(run);
    if (
      approval.candidate !== id ||
      approval.policy !== candidate.policy ||
      approval.projection !== candidate.projection ||
      approval.attempt !== attempt ||
      typeof approval.changed !== 'boolean'
    )
      return blocked;
    const review = reviewsV2(bundle, approval, now);
    if (review === 1) return failed;
    if (
      !execution ||
      execution.state === 'blocked' ||
      execution.state === 'failed' ||
      execution.candidateId !== id ||
      execution.teamId !== run.teamId ||
      execution.invocationId !== run.invocationId ||
      execution.attempt !== run.attempt
    )
      return blocked;
    if (execution.state === 'pending') return { state: 'pending' } as const;
    if (
      execution.state !== 'passed' ||
      ciDecision(0, review) !== 0 ||
      !same(execution.summary, bundle.summary) ||
      !bundle.deepsec ||
      !bundle.prompt ||
      !orderedChecks(execution, bundle) ||
      !Number.isSafeInteger(execution.expires)
    )
      return blocked;
    const expires = Math.min(
      execution.expires,
      approval.validUntil,
      bundle.deepsec.expires,
      bundle.prompt.expires,
    );
    if (!(now < expires)) return blocked;
    return {
      state: 'passed',
      expires,
      revoked: false,
      decision: {
        version: 2,
        candidate: id,
        attempt,
        revision: candidate.head,
        input: approval.input,
        state: 'passed',
        reference: approval.approvedDigest,
      },
    } as const;
  } catch {
    return blocked;
  }
}

type Action = 'preview' | 'merge';
type State = 'passed' | 'pending' | 'blocked' | 'failed';
export type Guard = {
  status: 'in_progress' | 'completed';
  conclusion: null | 'failure' | 'success';
  summary: { state: State; check: string; elapsed: number; owner: string; next: string };
};
// Supplied only by the protected reader, never by the candidate. The subject
// includes repository, PR, head, base, tree, projection, policy and generation.
type GitPreview = {
  subject: string;
  project: string;
  deploymentId: string | null;
  source: 'ordinary-approved-push';
  environment: 'preview';
  resources: 'scoped-non-production';
  isolated: boolean;
  privileged: boolean;
  qualified: boolean;
  approved: boolean;
  issued: number;
  expires: number;
  revoked: boolean;
};
type Live = {
  candidate: Candidate;
  openPRs: number[];
  ready: boolean;
  attempt: string;
  input: string;
  reference: string;
  // Authenticated latest status for the exact head; only merge requires it.
  nativeStatus?: {
    context: string;
    appId: number;
    head: string;
    invocationId: string;
    state: string;
  } | null;
  operatorAvailable: boolean;
  project: {
    id: string;
    deployments: number;
    automaticPaths: string[];
    manifest: string;
    gitPreview?: GitPreview;
  };
  approvedProject: string;
  protection: {
    strictBase: boolean;
    required_status_checks: {
      strict: boolean;
      checks: { context: string; app_id: number | null }[];
    } | null;
    exclusiveUpdate: boolean;
    bypass: boolean;
    autoMerge: boolean;
  };
  mergeTree: string;
  preview: null | {
    deployment: {
      id: string;
      head: string;
      source: 'manual' | 'git';
      project: string;
      environment: string;
      projection: string;
      origin: string;
      build: string;
    };
    smoke: null | {
      deploymentId: string;
      origin: string;
      build: string;
      browser: string;
      state: string;
      cleanup: boolean;
      redirected: boolean;
    };
  };
};
type TaskRecord = {
  inventory: string;
  path: string;
  activePath: string;
  frozen: string;
  current: string;
  proofs: { task: string; definition: string; reference: string }[];
};
type Aggregate = {
  state: State;
  expires?: number;
  revoked?: boolean;
  decision?: {
    version: number;
    candidate: string;
    attempt: string;
    revision: string;
    input: string;
    state: string;
    reference: string;
  };
};
export type ActionPorts = {
  // Supplied by the private operator from its CI approval, never from the GitHub status.
  approvedRun: Run;
  now(): number;
  read(signal: AbortSignal): Promise<Live>;
  aggregate(signal: AbortSignal): Promise<Aggregate>;
  tasks(signal: AbortSignal): Promise<TaskRecord>;
  // Independent lookup in the approved inventory, not the supplied task record.
  frozenMember(inventory: string, path: string, digest: string): boolean;
  proof(subject: string, task: string, definition: string, reference: string): boolean;
  verifyBaseline(
    subject: string,
    signal: AbortSignal,
  ): Promise<{ status: number; version: number; args: string[]; decision?: Aggregate['decision'] }>;
  grant(action: Action, subject: string): boolean;
};
const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

// Compare the *whole* frozen file; only a canonical completion marker may
// differ. Definitions include the ID and every byte after it on that line.
function taskEvidence(record: TaskRecord, candidate: Candidate, ports: ActionPorts) {
  const { inventory, path, activePath, frozen, current, proofs } = record;
  if (
    inventory !== candidate.inventory ||
    activePath !== path ||
    !/^specs\/[0-9]{3}-[a-z0-9-]+\/tasks\.md$/.test(path) ||
    typeof frozen !== 'string' ||
    typeof current !== 'string' ||
    !frozen.isWellFormed() ||
    !current.isWellFormed() ||
    frozen.includes('\r') ||
    Buffer.byteLength(frozen) > 1048576 ||
    ports.frozenMember(candidate.inventory, path, sha(frozen)) !== true ||
    !Array.isArray(proofs)
  )
    throw Error('invalid work order');
  const definitions = new Map<string, string>();
  const expected = frozen
    .split('\n')
    .map((line) => {
      const match = /^- \[[ X]\] (T[0-9]{3,} \S.*)$/.exec(line);
      if (!match) {
        if (/\[[ xX]\]|^\s*(?:[-+*]|[0-9]+[.)])\s+\[/.test(line)) throw Error('unknown task');
        return line;
      }
      const definition = match[1],
        task = definition.split(' ')[0];
      if (definitions.has(task)) throw Error('duplicate task');
      definitions.set(task, sha(definition));
      return `- [X] ${definition}`;
    })
    .join('\n');
  if (!definitions.size || expected !== current || proofs.length !== definitions.size)
    throw Error('incomplete work order');
  const seen = new Set<string>(),
    id = candidateId(candidate);
  for (const { task, definition, reference } of proofs) {
    if (
      typeof reference !== 'string' ||
      !reference ||
      seen.has(reference) ||
      definitions.get(task) !== definition ||
      !definitions.delete(task) ||
      ports.proof(id, task, definition, reference) !== true
    )
      throw Error('unverified task');
    seen.add(reference);
  }
  return sha(current);
}

type PreviewObservation = Pick<
  Live,
  'candidate' | 'openPRs' | 'project' | 'approvedProject' | 'preview'
>;

function currentProject(candidate: Candidate, live: PreviewObservation) {
  const { project } = live;
  return (
    same(live.candidate, candidate) &&
    same(live.openPRs, [candidate.pr]) &&
    typeof project.id === 'string' &&
    /^prj_[\w-]+$/.test(project.id) &&
    project.id === live.approvedProject &&
    Number.isSafeInteger(project.deployments) &&
    project.deployments > 0 &&
    project.manifest === candidate.projection
  );
}

function currentDeployment(
  candidate: Candidate,
  live: PreviewObservation,
  source: 'manual' | 'git',
) {
  const deployment = live.preview?.deployment;
  return (
    deployment?.source === source &&
    deployment.head === candidate.head &&
    deployment.project === live.project.id &&
    deployment.environment === 'preview' &&
    deployment.projection === candidate.projection &&
    typeof deployment.id === 'string' &&
    /^dpl_[\w-]+$/.test(deployment.id)
  );
}

/** Recognize only an independently qualified automatic route, before or after
 * Git creates the Preview. This is not a deployment grant or a release result.
 * No CI, readiness, task, WebKit or manual-action prerequisite belongs here. */
export function automaticPreviewQualified(
  candidate: Candidate,
  live: PreviewObservation,
  now: number,
) {
  try {
    const { project, preview } = live;
    const route = project.gitPreview;
    if (!route || !same(project.automaticPaths, ['git']) || !currentProject(candidate, live))
      return false;
    const { issued, expires } = route;
    if (
      ![issued, expires, now].every((n) => Number.isSafeInteger(n) && n >= 0) ||
      issued > now ||
      now >= expires ||
      (preview !== null && !currentDeployment(candidate, live, 'git'))
    )
      return false;
    return same(route, {
      subject: candidateId(candidate),
      project: project.id,
      deploymentId: preview === null ? null : preview.deployment.id,
      source: 'ordinary-approved-push',
      environment: 'preview',
      resources: 'scoped-non-production',
      isolated: true,
      privileged: false,
      qualified: true,
      approved: true,
      issued,
      expires,
      revoked: false,
    });
  } catch {
    return false;
  }
}

const nativeContext = 'Vercel CI';
const vercelAppId = 8329;

/** The legacy contexts list may corroborate the single required check but
 * cannot establish its issuer. Do not accept additional or duplicate gates. */
export function strictReleaseChecks(policy: unknown): boolean {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return false;
  const { strict, checks, contexts } = policy as Record<string, unknown>;
  return (
    strict === true &&
    same(checks, [{ context: nativeContext, app_id: vercelAppId }]) &&
    (!('contexts' in policy) || same(contexts, [nativeContext]))
  );
}

/** GitHub identifies the invocation, not its retry. The private attempt digest
 * must therefore independently match the approved team, invocation and attempt. */
export function nativeMergeStatus(
  live: Pick<Live, 'attempt' | 'nativeStatus'>,
  candidate: Candidate,
  approvedRun: Run,
) {
  const { invocationId } = approvedRun;
  return (
    typeof invocationId === 'string' &&
    /^[A-Za-z0-9_-]{1,160}$/.test(invocationId) &&
    live.attempt === attemptId(approvedRun) &&
    same(live.nativeStatus, {
      context: nativeContext,
      appId: vercelAppId,
      head: candidate.head,
      invocationId,
      state: 'success',
    })
  );
}

/** A CI observation can feed the baseline, never authorize a deployment or merge. */
export function actionReady(
  action: Action | 'review',
  live: Live,
  candidate: Candidate,
  review: Aggregate,
  approvedRun: Run,
  now: number,
): State {
  const { project, attempt, input, reference, protection, preview } = live;
  if (
    !currentProject(candidate, live) ||
    live.ready !== true ||
    live.operatorAvailable !== true ||
    ![attempt, input, reference].every(fingerprint) ||
    review.revoked !== false ||
    !Number.isSafeInteger(review.expires) ||
    !(now < (review.expires ?? 0)) ||
    !same(review.decision, {
      version: 2,
      candidate: candidateId(candidate),
      attempt,
      revision: candidate.head,
      input,
      state: 'passed',
      reference,
    })
  )
    return 'blocked';
  const manual = same(project.automaticPaths, []) && project.gitPreview === undefined;
  if (action === 'review' && manual && preview === null) return 'passed';
  if (action === 'preview') return manual && preview === null ? 'passed' : 'blocked';
  if (!preview) return 'blocked';
  if (action === 'merge') {
    const { required_status_checks, ...controls } = protection;
    if (
      live.mergeTree !== candidate.tree ||
      !strictReleaseChecks(required_status_checks) ||
      !nativeMergeStatus(live, candidate, approvedRun) ||
      !same(controls, { strictBase: true, exclusiveUpdate: true, bypass: false, autoMerge: false })
    )
      return 'blocked';
  } else if (action !== 'review') return 'blocked';
  const { deployment, smoke } = preview;
  const url = new URL(deployment.origin);
  if (
    !smoke ||
    !(manual
      ? currentDeployment(candidate, live, 'manual')
      : automaticPreviewQualified(candidate, live, now)) ||
    url.protocol !== 'https:' ||
    url.origin !== deployment.origin ||
    url.port ||
    !fingerprint(deployment.build) ||
    deployment.id !== smoke.deploymentId ||
    deployment.origin !== smoke.origin ||
    deployment.build !== smoke.build ||
    smoke.browser !== 'webkit' ||
    smoke.cleanup !== true ||
    smoke.redirected !== false
  )
    return 'blocked';
  return smoke.state === 'passed' ? 'passed' : smoke.state === 'failed' ? 'failed' : 'blocked';
}

/** Local decision summary only. Preview eligibility never constitutes merge success. */
export function guardFor(action: Action | 'review', state: State, elapsed: number): Guard {
  if (!Number.isSafeInteger(elapsed) || elapsed < 0) throw Error('invalid elapsed time');
  const pending = state === 'pending' || (action !== 'merge' && state === 'passed');
  const next = {
    passed:
      action === 'review'
        ? 'Collect baseline evidence'
        : action === 'preview'
          ? 'Preview eligible'
          : 'Merge eligible',
    pending: 'Await checks',
    failed: 'Repair failed check',
    blocked: 'Restore evidence',
  }[state];
  return {
    status: pending ? 'in_progress' : 'completed',
    conclusion: pending ? null : state === 'passed' ? 'success' : 'failure',
    summary: {
      state,
      check: action === 'review' ? 'CI review' : 'Merge eligibility',
      elapsed,
      owner: 'operator',
      next,
    },
  };
}

/** Observe eligibility only. The separate release operator must revalidate
 * before acting; no token or port here can create a deployment or merge. */
export async function releaseDecision(action: Action, candidate: Candidate, ports: ActionPorts) {
  const signal = AbortSignal.timeout(120000);
  let elapsed = 0;
  const result = (state: State, taskDigest?: string) => ({
    state,
    guard: guardFor(action, state, elapsed),
    taskDigest,
  });
  try {
    const start = ports.now(),
      subject = candidateId(candidate),
      approvedRun = structuredClone(ports.approvedRun);
    if (!Number.isSafeInteger(start) || start < 0 || !['preview', 'merge'].includes(action))
      return result('blocked');
    async function inspect() {
      const review = structuredClone(await ports.aggregate(signal));
      if (review.state !== 'passed')
        return {
          state:
            review.state === 'failed' || review.state === 'pending'
              ? review.state
              : ('blocked' as const),
        };
      const live = structuredClone(await ports.read(signal));
      const tasks = structuredClone(await ports.tasks(signal));
      const digest = taskEvidence(tasks, candidate, ports);
      const now = ports.now();
      if (
        signal.aborted ||
        !Number.isSafeInteger(now) ||
        now < start + elapsed ||
        candidateId(candidate) !== subject ||
        ports.grant(action, subject) !== true
      )
        return { state: 'blocked' as const };
      elapsed = now - start;
      return {
        state: actionReady(action, live, candidate, review, approvedRun, now),
        live,
        review,
        tasks,
        digest,
      };
    }
    const first = await inspect();
    if (first.state !== 'passed') return result(first.state);
    const baseline = await ports.verifyBaseline(subject, signal);
    if (
      baseline.version !== 2 ||
      !same(baseline.args, []) ||
      !first.review?.decision ||
      !same(baseline.decision, first.review.decision)
    )
      return result('blocked');
    if (baseline.status !== 0) return result(baseline.status === 1 ? 'failed' : 'blocked');
    const final = await inspect();
    if (final.state !== 'passed') return result(final.state);
    if (!same(first, final)) return result('blocked');
    return result('passed', final.digest);
  } catch {
    return result('blocked');
  }
}
