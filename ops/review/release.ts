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

/** The native graph accepts exactly one job and task, with no nested retries. */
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
type Live = {
  candidate: Candidate;
  openPRs: number[];
  ready: boolean;
  attempt: string;
  input: string;
  reference: string;
  expectedSender: number;
  sender: number;
  operatorAvailable: boolean;
  project: { id: string; deployments: number; automaticPaths: string[]; manifest: string };
  approvedProject: string;
  protection: {
    strictBase: boolean;
    exclusiveUpdate: boolean;
    bypass: boolean;
    autoMerge: boolean;
  };
  mergeTree: string;
  preview: null | {
    deployment: {
      id: string;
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

function actionReady(
  action: Action,
  live: Live,
  candidate: Candidate,
  review: Aggregate,
  now: number,
): State {
  const { project, attempt, input, reference, protection, preview } = live;
  if (
    !same(live.candidate, candidate) ||
    !same(live.openPRs, [candidate.pr]) ||
    live.ready !== true ||
    live.operatorAvailable !== true ||
    !Number.isSafeInteger(live.sender) ||
    live.sender < 1 ||
    live.sender !== live.expectedSender ||
    !/^prj_[\w-]+$/.test(project.id) ||
    project.id !== live.approvedProject ||
    !Number.isSafeInteger(project.deployments) ||
    project.deployments < 1 ||
    !same(project.automaticPaths, []) ||
    project.manifest !== candidate.projection ||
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
  if (action === 'preview') return preview === null ? 'passed' : 'blocked';
  if (
    action !== 'merge' ||
    !preview ||
    live.mergeTree !== candidate.tree ||
    !same(protection, { strictBase: true, exclusiveUpdate: true, bypass: false, autoMerge: false })
  )
    return 'blocked';
  const { deployment, smoke } = preview;
  const url = new URL(deployment.origin);
  if (
    !smoke ||
    url.protocol !== 'https:' ||
    url.origin !== deployment.origin ||
    url.port ||
    !/^dpl_[\w-]+$/.test(deployment.id) ||
    deployment.project !== project.id ||
    deployment.environment !== 'preview' ||
    deployment.projection !== candidate.projection ||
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

/** The merge check remains in progress during Preview eligibility. */
export function guardFor(action: Action, state: State, elapsed: number): Guard {
  if (!Number.isSafeInteger(elapsed) || elapsed < 0) throw Error('invalid elapsed time');
  const pending = state === 'pending' || (action === 'preview' && state === 'passed');
  const next = {
    passed: action === 'preview' ? 'Preview eligible' : 'Merge eligible',
    pending: 'Await checks',
    failed: 'Repair failed check',
    blocked: 'Restore evidence',
  }[state];
  return {
    status: pending ? 'in_progress' : 'completed',
    conclusion: pending ? null : state === 'passed' ? 'success' : 'failure',
    summary: { state, check: 'Turas / release', elapsed, owner: 'operator', next },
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
      subject = candidateId(candidate);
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
        state: actionReady(action, live, candidate, review, now),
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
