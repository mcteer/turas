import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import {
  type ManagedSummary,
  type NativeSummary,
  verifyFailure,
  verifyManagedFailure,
  verifyManagedSummary,
  verifySummary,
} from '../../scripts/baseline/ci-summary.ts';
import { fingerprint } from '../../scripts/baseline/evidence.ts';
import { type Candidate, candidateId } from './records.ts';

type Current = {
  candidate: Candidate;
  controls: string;
  qualification: string;
  invocationId: string;
  attempt: number;
};
export type CiApproval = Current & {
  teamId: string;
  ref: string;
  issued: number;
  expires: number;
  tools: Record<string, string>;
  suites: Record<string, number>;
};

/** Protected, authenticated reads only. The adapter binds the team and origin,
 * bounds response bytes before parsing, rejects redirects and honors cancellation.
 * current independently resolves the latest authorized PR and invocation. */
export type CiPorts = {
  /** Independently approved Git Preview identity, not inferred from the CI graph. */
  preview: { projectId: string; deploymentId: string | null };
  now(): number;
  current(signal: AbortSignal): Promise<Current | null>;
  boundary(signal: AbortSignal): Promise<unknown>;
  get(path: string, signal: AbortSignal): Promise<unknown>;
};

const jobDefinitionId = 'jobd1_Turborepo';
const taskDefinitionId = 'tskd1_Ly8jY2k6Y2hlY2tz';
const deepsecId = 'tskd1_Ly8jY2k6ZGVlcHNlYw';
const promptId = 'tskd1_Ly8jY2k6cHJvbXB0';
const webkitId = 'tskd1_Ly8jY2k6d2Via2l0';
const deploymentId = 'tskd1_Ly8jZGVwbG95bWVudA';
const origins = new Set([
  'archive.ubuntu.com',
  'security.ubuntu.com',
  'registry.npmjs.org',
  'nodejs.org',
  'cdn.playwright.dev',
  'playwright.download.prss.microsoft.com',
  'cdn.download.prss.microsoft.com',
]);

/** Resolved independently from the adopted qualification, not supplied by CI. */
export type ManagedPlan = {
  reference: string;
  projectId: string;
  image: string;
  allow: string[];
  timeout: number;
  writer: string;
};
export type ManagedPin = Pick<
  CiApproval,
  'teamId' | 'ref' | 'invocationId' | 'attempt' | 'controls' | 'qualification' | 'tools' | 'suites'
> & {
  head: string;
  projection: string;
  challenge: string;
  requestedAt: number;
  resultAt: number;
};
type Command = {
  id: string;
  sessionId: string;
  writer: string;
  name: '/bin/bash';
  args: string[];
  cwd: '/opt/turas';
  sudo: true;
  startedAt: number;
  durationMs: number;
  exitCode: number;
  output: string;
};
type GuestFailure = Pick<
  ManagedSummary,
  'version' | 'projection' | 'controls' | 'tools' | 'cleanup'
> & {
  failure: ReturnType<typeof verifyManagedFailure>;
};
/** Immutable evidence available before the task emits the result. No PR or post-run clock dependency. */
export type ManagedReceipt = Omit<ManagedPin, 'tools' | 'suites' | 'requestedAt' | 'resultAt'> & {
  version: 1;
  jobDefinitionId: typeof jobDefinitionId;
  jobRunAttempt: 1;
  taskDefinitionId: typeof taskDefinitionId;
  taskRunAttempt: 1;
  session: {
    id: string;
    name: string;
    projectId: string;
    image: string;
    architecture: 'amd64';
    persistent: false;
    timeout: number;
    createdAt: number;
    startedAt: number;
    transferredAt: number;
    denyAt: number;
    writer: string;
  };
  commands: [Command, Command];
  retirement: { sessionId: string; stoppedAt: number; removedAt: number };
  summary: ManagedSummary | GuestFailure;
};
/** Independent, complete provider readback preserved before removal. The adapter
 * rejects pagination, unknown policy fields and any missing observations. */
export type ManagedEvidence = {
  plan: ManagedPlan;
  receipt: ManagedReceipt;
  provider: {
    sessions: [ManagedReceipt['session']];
    commands: ManagedReceipt['commands'];
    retirement: ManagedReceipt['retirement'];
    writers: [string];
    preparation: { mode: 'custom'; allowedDomains: string[] };
    verification: { mode: 'deny-all' };
    mounts: [];
    ports: [];
    credentials: [];
    snapshots: [];
    remaining: [];
    resumed: false;
    canceled: boolean;
  };
};
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
/** Hash the exact compact JSON bytes (UTF-8, no newline). Preserve key order on readback. */
export function managedReceiptDigest(value: ManagedReceipt | ManagedPlan) {
  return hash(JSON.stringify(value));
}
type Row = Record<string, unknown>;

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Inconclusive CI evidence');
}
export function checkDispatch(pin: Omit<CiApproval, 'invocationId' | 'candidate'>) {
  const { teamId, ref } = pin;
  check(typeof teamId === 'string' && /^team_[A-Za-z0-9_-]{1,128}$/.test(teamId));
  check(
    typeof ref === 'string' &&
      /^refs\/heads\/[a-zA-Z0-9_./-]{1,240}$/.test(ref) &&
      !ref.includes('..') &&
      !ref.includes('//'),
  );
  check(
    [pin.qualification, pin.controls].every(
      (s) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s),
    ),
  );
  check(timestamp(pin.issued) < timestamp(pin.expires));
  timestamp(pin.attempt);
}
function row(value: unknown): Row {
  check(value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype);
  return value as Row;
}
function one(value: unknown) {
  check(Array.isArray(value) && value.length === 1);
  return row(value[0]);
}
function timestamp(value: unknown) {
  check(typeof value === 'number' && Number.isSafeInteger(value) && value > 0);
  return value;
}
function fields(value: Row, expected: Row) {
  for (const [key, wanted] of Object.entries(expected)) check(same(value[key], wanted));
}
// No cursor following or filtered logs. Unrecognized pagination/truncation
// indicators must not look like a complete response.
function page(value: unknown, keys: string[]) {
  const result = row(value);
  const { pagination, ...body } = result;
  check(pagination === undefined || same(pagination, {}) || same(pagination, { next: null }));
  check(same(Object.keys(body).sort(), keys.sort()));
  return body;
}
function scope(inv: Row, repositories: unknown, pin: CiApproval) {
  const key = inv.repositoryKey;
  check(typeof key === 'string' && /^[!-~]{1,512}$/.test(key));
  const map = row(repositories);
  check(same(Object.keys(map), [key]));
  const [owner, name] = pin.candidate.repository.split('/');
  fields(row(map[key]), { owner, name });
  fields(inv, {
    invocationId: pin.invocationId,
    teamId: pin.teamId,
    source: { type: 'vercel-ci' },
    ref: pin.ref,
    commitSha: pin.candidate.head,
  });
  check(!('deploymentBinding' in inv));
  return timestamp(inv.createdAt);
}

// The attempt endpoint may return newest first. Require a gap-free, unique
// history, not the first successful row or the last completion delivered.
function history(value: unknown, pin: CiApproval, now: number) {
  const { attempts, repositories } = page(value, ['attempts', 'repositories']);
  check(Array.isArray(attempts) && attempts.length === pin.attempt);
  const ordered = attempts.map(row).sort((a, b) => timestamp(a.attempt) - timestamp(b.attempt));
  for (const [i, inv] of ordered.entries()) {
    check(inv.attempt === i + 1);
    const start = scope(inv, repositories, pin);
    check(start <= now);
    if (i + 1 === pin.attempt) continue;
    const completed = row(inv.completed);
    const end = timestamp(completed.completedAt);
    // A native rerun starts only after its predecessor has finished. Compare
    // adjacent attempts in number order, allowing equal millisecond timestamps.
    check(inv.status === 'completed' && start <= end && end <= timestamp(ordered[i + 1].createdAt));
    if ('runConclusion' in inv) check(row(inv.runConclusion).result === completed.conclusion);
    if (completed.conclusion === 'succeeded') {
      check(
        row(inv.setupConclusion).result === 'succeeded' &&
          row(inv.runConclusion).result === 'succeeded',
      );
      check(!('cancellation' in inv) && !('skipped' in inv) && !('bootstrappingFailed' in inv));
    }
    check(
      ['succeeded', 'failed', 'canceled', 'skipped'].some(
        (result) => result === completed.conclusion,
      ),
    );
  }
  return ordered;
}

/** Downstream definitions can exist before Vercel queues their runs. */
function taskGraph(value: unknown) {
  check(Array.isArray(value) && value.length === 5);
  const tasks = value.map(row);
  const node = (id: string) => {
    const task = one(tasks.filter((t) => row(t.definition).taskDefinitionId === id));
    const downstream = [deepsecId, promptId, webkitId, deploymentId].includes(id);
    return page(task, downstream && !('run' in task) ? ['definition'] : ['definition', 'run']);
  };
  return {
    task: node(taskDefinitionId),
    deepsec: node(deepsecId),
    prompt: node(promptId),
    browser: node(webkitId),
    deployment: node(deploymentId),
  };
}

/** Read provider status only. A log marker, local report or nested Turbo replay
 * cannot substitute for the uncached, first run of the actual task. */
function gateRun(
  task: Row,
  name: 'deepsec' | 'prompt',
  child: Row,
  jobStart: number,
  ready: number | null,
) {
  const id = name === 'deepsec' ? deepsecId : promptId;
  const identity = { ...child, taskDefinitionId: id };
  const definition = row(task.definition);
  const defined = timestamp(definition.createdAt);
  const command = `//#ci:${name}`;
  check(
    defined >= jobStart &&
      same(definition, {
        ...identity,
        createdAt: defined,
        name: command,
        packageDirectory: '',
        dependencyTaskDefinitionIds:
          name === 'deepsec' ? [taskDefinitionId] : [taskDefinitionId, deepsecId],
        operation: { kind: 'command', command: `turbo run ${command}` },
      }),
  );
  if (!('run' in task)) return { last: defined, end: null, failed: false };
  const run = row(task.run);
  fields(run, { ...identity, attempt: 1 });
  for (const flag of ['deploymentBinding', 'cached', 'cancellation', 'skipped'])
    check(!(flag in run));
  const queued = timestamp(run.createdAt);
  check(defined <= queued);
  const started = 'started' in run ? timestamp(row(run.started).startedAt) : null;
  if (started !== null) check(ready !== null && ready <= queued && queued <= started);
  if (!('completed' in run)) return { run, last: started ?? queued, end: null, failed: false };
  const completed = row(run.completed);
  const last = timestamp(completed.completedAt);
  check((started ?? queued) <= last);
  const result = row(completed.conclusion).result;
  if (started === null) check(ready === null && (result === 'skipped' || result === 'canceled'));
  else check(result === 'succeeded' || result === 'failed');
  if (result === 'succeeded') check(same(completed.conclusion, { result: 'succeeded' }));
  return { run, last, end: result === 'succeeded' ? last : null, failed: result === 'failed' };
}

function deploymentRun(
  task: Row,
  child: Row,
  preview: CiPorts['preview'],
  created: number,
  jobStart: number,
  jobEnd: number,
  gateFailed: boolean,
) {
  const { projectId, deploymentId: id } = preview;
  check(typeof projectId === 'string' && /^prj_[\w-]{1,128}$/.test(projectId));
  const identity = { ...child, taskDefinitionId: deploymentId };
  const definition = row(task.definition);
  const defined = timestamp(definition.createdAt);
  check(
    same(definition, {
      ...identity,
      createdAt: defined,
      name: '//#deployment',
      packageDirectory: '',
      dependencyTaskDefinitionIds: [],
      operation: { kind: 'deployment', projectId, target: 'preview' },
    }),
  );
  check(jobStart <= defined && defined <= jobEnd);
  // A corroborated gate failure is final even while the parallel Preview is
  // unavailable. This branch cannot grant a successful browser or review.
  if (gateFailed) {
    if (!('run' in task)) return { run: null, ended: defined };
    const run = row(task.run);
    fields(run, { ...identity, attempt: 1 });
    return { run, ended: defined };
  }
  check(typeof id === 'string' && /^dpl_[\w-]{1,160}$/.test(id));
  const run = row(task.run);
  const binding = row(run.deploymentBinding);
  const queued = timestamp(run.createdAt);
  const ended = timestamp(row(run.completed).completedAt);
  const deploymentCreatedAt = timestamp(binding.deploymentCreatedAt);
  const eventAt = timestamp(binding.eventAt);
  check(
    same(run, {
      ...identity,
      attempt: 1,
      createdAt: queued,
      completed: { completedAt: ended, conclusion: { result: 'succeeded' } },
      deploymentBinding: { deploymentId: id, deploymentCreatedAt, eventAt, readyState: 'READY' },
    }),
  );
  // The Git deployment can already be ready when the virtual task is queued.
  check(created <= deploymentCreatedAt && deploymentCreatedAt <= eventAt && eventAt <= ended);
  check(defined <= queued && queued <= ended && ended <= jobEnd);
  return { run, ended };
}

function execution(
  value: unknown,
  pin: CiApproval,
  latest: Row,
  now: number,
  preview: CiPorts['preview'],
) {
  const tree = page(value, ['invocation', 'jobs', 'repositories']);
  const inv = row(tree.invocation);
  check(same(inv, latest));
  const created = scope(inv, tree.repositories, pin);
  check(created >= pin.issued && created <= now);
  const pending =
    inv.status === 'awaiting_jobs' ||
    inv.status === 'jobs_on_hive_dispatched' ||
    inv.status === 'jobs_on_hive_completed';
  check(!('skipped' in inv) && !('bootstrappingFailed' in inv) && !('cached' in inv));
  check(row(inv.setupConclusion).result === 'succeeded');
  const scheduled = row(inv.jobDefinitionsCreated);
  fields(scheduled, { names: ['Turborepo'], source: 'turbo-json' });
  const job = page(one(tree.jobs), ['definition', 'run', 'tasks']);
  const { task, deepsec, prompt, browser, deployment } = taskGraph(job.tasks);
  const jd = row(job.definition),
    td = row(task.definition),
    jr = row(job.run),
    tr = row(task.run);
  const lineage = {
    invocationId: pin.invocationId,
    invocationAttempt: pin.attempt,
    jobDefinitionId,
  };
  const child = { ...lineage, jobRunAttempt: 1, taskDefinitionId };
  check(
    same(jd, {
      ...lineage,
      createdAt: jd.createdAt,
      kind: 'turbo',
      name: 'Turborepo',
      command: '',
    }),
  );
  check(
    same(td, {
      ...child,
      createdAt: td.createdAt,
      name: '//#ci:checks',
      packageDirectory: '',
      dependencyTaskDefinitionIds: [],
      operation: { kind: 'command', command: 'turbo run //#ci:checks' },
    }),
  );
  fields(jr, { ...lineage, attempt: 1 });
  fields(tr, { ...child, attempt: 1 });
  for (const item of [job, task, jr, tr])
    check(!('deploymentBinding' in item) && !('skipped' in item) && !('cached' in item));
  const started = timestamp(row(tr.started).startedAt);
  const events = [
    created,
    jd.createdAt,
    scheduled.scheduledAt,
    jr.createdAt,
    row(jr.started).startedAt,
    td.createdAt,
    tr.createdAt,
    started,
  ].map(timestamp);
  let result: 'pending' | 'failed' | 'canceled' | 'succeeded' = 'pending';
  let ended = 0;
  if ('completed' in tr) {
    const terminal = row(tr.completed);
    const conclusion = row(terminal.conclusion).result;
    check(conclusion === 'succeeded' || conclusion === 'failed' || conclusion === 'canceled');
    result = conclusion;
    ended = timestamp(terminal.completedAt);
    events.push(ended);
  }
  const jobStart = timestamp(row(jr.started).startedAt);
  const security = gateRun(
    deepsec,
    'deepsec',
    child,
    jobStart,
    result === 'succeeded' ? ended : null,
  );
  const classification = gateRun(prompt, 'prompt', child, jobStart, security.end);
  const gateFailed = security.failed || classification.failed;
  const run = 'run' in browser ? row(browser.run) : null;
  const browserFailed =
    result === 'succeeded' &&
    run !== null &&
    'completed' in run &&
    row(row(run.completed).conclusion).result === 'failed';
  // An interrupted command is reported as failed by the job and task, but
  // as canceled by the invocation. Never reinterpret an ordinary failure.
  const stopped = !pending && browserFailed && 'cancellation' in inv;
  const overall = browserFailed || gateFailed ? 'failed' : result;
  let jobEnd = now;
  if (pending) {
    check(!('completed' in inv) && !('runConclusion' in inv) && !('completed' in jr));
  } else {
    const terminal = row(inv.completed);
    const jobTerminal = row(jr.completed);
    check(inv.status === 'completed' && result !== 'pending');
    const conclusion = stopped ? 'canceled' : overall;
    check(terminal.conclusion === conclusion && row(inv.runConclusion).result === conclusion);
    if (stopped) {
      const interrupted = { result: 'failed', reason: 'canceled' };
      check(same(jobTerminal.conclusion, interrupted));
      check(run && same(row(run.completed).conclusion, interrupted));
    }
    check(row(jobTerminal.conclusion).result === overall);
    jobEnd = timestamp(jobTerminal.completedAt);
    events.push(jobEnd, timestamp(terminal.completedAt));
  }
  // Vercel can acknowledge cancellation before any job or task has stopped.
  // Corroborate the graph without inferring terminal shutdown.
  const canceling = pending && 'cancellation' in inv;
  if (canceling || stopped) {
    const cancellation = row(inv.cancellation);
    const keys = ['mode', 'requestedAt', 'requestedBy'];
    const requested = timestamp(cancellation.requestedAt);
    const { userId } = page(cancellation.requestedBy, ['userId']);
    check(typeof userId === 'string' && /^[\w-]{1,160}$/.test(userId));
    check(cancellation.mode === 'stop' || (!stopped && cancellation.mode === 'cancel'));
    const until = stopped && run ? timestamp(row(run.completed).completedAt) : now;
    check(created <= requested && requested <= until);
    if ('raisedToStop' in cancellation) {
      keys.push('raisedToStop');
      const raised = page(cancellation.raisedToStop, ['raisedAt', 'raisedBy']);
      const at = timestamp(raised.raisedAt);
      const by = page(raised.raisedBy, ['userId']).userId;
      check(cancellation.mode === 'stop' && requested <= at && at <= until);
      check(typeof by === 'string' && /^[\w-]{1,160}$/.test(by));
    }
    page(cancellation, keys);
  }
  if (result !== 'canceled') {
    check(canceling || stopped || !('cancellation' in inv));
    check(!('cancellation' in jr) && !('cancellation' in tr));
  }
  events.push(now);
  check(events.every((t, i) => !i || t >= events[i - 1]));

  check(security.last <= jobEnd && classification.last <= jobEnd);
  if (!pending && overall === 'succeeded') check(classification.end !== null);
  const deployed = deploymentRun(deployment, child, preview, created, jobStart, jobEnd, gateFailed);
  const definition = row(browser.definition);
  const identity = { ...child, taskDefinitionId: webkitId };
  const defined = timestamp(definition.createdAt);
  check(jobStart <= defined && defined <= jobEnd);
  check(
    same(definition, {
      ...identity,
      createdAt: defined,
      name: '//#ci:webkit',
      packageDirectory: '',
      dependencyTaskDefinitionIds: [taskDefinitionId, deepsecId, promptId, deploymentId],
      operation: { kind: 'command', command: 'turbo run //#ci:webkit' },
    }),
  );
  const taskRuns = [tr];
  if (deployed.run) taskRuns.push(deployed.run);
  if (security.run) taskRuns.push(security.run);
  if (classification.run) taskRuns.push(classification.run);
  let browserStarted: number | null = null;
  let browserEnded: number | null = null;
  if (!run) {
    check(pending || gateFailed || result === 'failed' || result === 'canceled');
  } else {
    taskRuns.push(run);
    fields(run, { ...identity, attempt: 1 });
    check(!('deploymentBinding' in run) && !('cached' in run));
    const queued = timestamp(run.createdAt);
    // A skipped dependent can have a run record, but never a start event.
    check(
      result !== 'pending' &&
        Math.max(defined, deployed.ended, ended) <= queued &&
        queued <= jobEnd,
    );
    if ('started' in run) {
      browserStarted = timestamp(row(run.started).startedAt);
      check(queued <= browserStarted && browserStarted <= jobEnd);
      check(classification.end !== null && classification.end <= queued);
    }
    if ('completed' in run) {
      const terminal = row(run.completed);
      browserEnded = timestamp(terminal.completedAt);
      check((browserStarted ?? queued) <= browserEnded && browserEnded <= jobEnd);
      const outcome = row(terminal.conclusion).result;
      if (classification.end !== null) {
        check(browserStarted !== null && outcome === overall);
        if (outcome === 'succeeded') check(same(terminal.conclusion, { result: 'succeeded' }));
      } else check(outcome === 'skipped' || outcome === 'canceled');
    } else check(pending);
    if (result === 'succeeded') check(!('skipped' in run) && !('cancellation' in run));
  }
  return {
    result,
    jr,
    taskRuns,
    started,
    ended,
    browserFailed,
    gateFailed,
    deepsecEnded: security.end,
    stopped,
    canceling,
    prerequisitesEnded: Math.max(ended, deployed.ended),
    browserStarted,
    browserEnded,
    terminal: !pending,
  };
}

/** Validate the image, egress and timeout in a historical managed plan. */
export function checkManagedPlan(plan: ManagedPlan): void {
  const { reference, projectId, image, allow, timeout, writer } = plan;
  check(same(plan, { reference, projectId, image, allow, timeout, writer }));
  check(
    fingerprint(reference) && typeof projectId === 'string' && /^prj_[\w-]{1,128}$/.test(projectId),
  );
  check(typeof image === 'string' && /^vercel\/sandbox\/node@sha256:[0-9a-f]{64}$/.test(image));
  check(
    typeof writer === 'string' && /^[\w-]{1,128}$/.test(writer) && timestamp(timeout) <= 1800000,
  );
  check(
    Array.isArray(allow) &&
      allow.length > 0 &&
      allow.length === new Set(allow).size &&
      allow.every((domain) => origins.has(domain)),
  );
}

/** Historical V2 evidence replay only. Never used by live CI review.
 * The receipt alone is never authority: compare the separately observed provider
 * inventory, approved plan, exact command bytes and native request time window. */
export function verifyManaged(value: unknown, pin: ManagedPin) {
  const {
    teamId,
    ref,
    head,
    invocationId,
    attempt,
    projection,
    controls,
    qualification,
    challenge,
  } = pin;
  check([projection, controls, qualification, challenge].every(fingerprint));
  check(
    typeof teamId === 'string' &&
      /^team_[\w-]{1,128}$/.test(teamId) &&
      typeof ref === 'string' &&
      /^refs\/heads\/ci\/managed\/[0-9a-f]{64}$/.test(ref),
  );
  check(
    typeof head === 'string' &&
      /^[a-f0-9]{40}$/.test(head) &&
      typeof invocationId === 'string' &&
      /^[\w-]{1,160}$/.test(invocationId),
  );
  timestamp(attempt);
  const { plan, receipt, provider } = row(value) as ManagedEvidence;
  check(same(value, { plan, receipt, provider }));
  checkManagedPlan(plan);
  check(managedReceiptDigest(plan) === qualification);
  const { projectId, image, allow, timeout, writer } = plan;
  const { session, commands, retirement, summary } = receipt;
  check(
    same(receipt, {
      version: 1,
      teamId,
      ref,
      head,
      invocationId,
      attempt,
      jobDefinitionId,
      jobRunAttempt: 1,
      taskDefinitionId,
      taskRunAttempt: 1,
      projection,
      controls,
      qualification,
      challenge,
      session,
      commands,
      retirement,
      summary,
    }),
  );
  const { id, name, createdAt, startedAt, transferredAt, denyAt } = session;
  check(
    typeof id === 'string' &&
      /^sbx_[a-zA-Z0-9]{12,64}$/.test(id) &&
      typeof name === 'string' &&
      /^[a-z0-9][a-z0-9-]{0,62}$/.test(name),
  );
  check(
    same(session, {
      id,
      name,
      projectId,
      image,
      architecture: 'amd64',
      persistent: false,
      timeout,
      createdAt,
      startedAt,
      transferredAt,
      denyAt,
      writer,
    }),
  );
  const { stoppedAt, removedAt } = retirement;
  check(same(retirement, { sessionId: id, stoppedAt, removedAt }));
  check(
    same(provider, {
      sessions: [session],
      commands,
      retirement,
      writers: [writer],
      preparation: { mode: 'custom', allowedDomains: allow },
      verification: { mode: 'deny-all' },
      mounts: [],
      ports: [],
      credentials: [],
      snapshots: [],
      remaining: [],
      resumed: false,
      canceled: false,
    }),
  );
  const pins = { projection, controls, tools: pin.tools, suites: pin.suites };
  const status: 0 | 1 | 2 = 'failure' in summary ? verifyManagedFailure(summary, pins).status : 0;
  const checked = status === 0 ? verifyManagedSummary(summary, pins) : summary;
  const line = `TURAS_CI_V2 ${JSON.stringify(summary)}\n`;
  check(
    Buffer.byteLength(line) <= 65536 &&
      Array.isArray(commands) &&
      commands.length === 2 &&
      commands[0].id !== commands[1].id,
  );
  const events = [pin.requestedAt, createdAt, startedAt, transferredAt];
  for (const [index, command] of commands.entries()) {
    const { id: commandId, startedAt: start, durationMs } = command;
    check(typeof commandId === 'string' && /^cmd_[a-zA-Z0-9]{12,64}$/.test(commandId));
    check(Number.isSafeInteger(durationMs) && durationMs >= 0);
    if (index) events.push(denyAt);
    events.push(start, start + durationMs);
    check(
      same(command, {
        id: commandId,
        sessionId: id,
        writer,
        name: '/bin/bash',
        args: [
          'scripts/baseline/ci-dependencies.sh',
          index ? '--verify' : '--prepare',
          projection,
          controls,
        ],
        cwd: '/opt/turas',
        sudo: true,
        startedAt: start,
        durationMs,
        exitCode: index ? status : 0,
        output: hash(index ? line : ''),
      }),
    );
  }
  events.push(stoppedAt, removedAt, pin.resultAt);
  check(
    events.map(timestamp).every((t, i) => !i || t >= events[i - 1]) &&
      stoppedAt - startedAt <= timeout,
  );
  return { digest: managedReceiptDigest(receipt), summary: checked, status };
}

/** Historical join of protected ledger confirmation and signed status readback. */
export type ManagedPublication = {
  attemptId: string;
  challenge: string;
  digest: string;
  statusId: number;
  state: 'confirmed';
};

function summaryLine(line: string) {
  const prefix = 'TURAS_CI_V3 ';
  check(line.startsWith(prefix) && Buffer.byteLength(line) < 65536);
  const raw = line.slice(prefix.length);
  const record = row(JSON.parse(raw));
  check(JSON.stringify(record) === raw);
  return record;
}

/** One compact native summary, attributed only to the approved task. Complete
 * log replay below also catches edits outside the recognized summary line. */
function nativeRecord(value: unknown, run: ReturnType<typeof execution>, pin: CiApproval) {
  const { lines } = page(value, ['lines']);
  check(Array.isArray(lines) && lines.length <= 10000);
  let record: Row | undefined;
  for (const item of lines) {
    const { level, timestamp: at, message } = page(item, ['level', 'timestamp', 'message']);
    check(typeof level === 'string' && typeof message === 'string');
    const time = timestamp(at);
    if (!message.includes('TURAS_')) continue;
    check(!record && time >= run.started && time <= run.ended);
    record = summaryLine(message.replace(/^ci:checks: /, ''));
  }
  check(record);
  const pins = { ...pin, projection: pin.candidate.projection };
  if (run.result === 'failed') return { status: verifyFailure(record, pins).status };
  return { status: 0 as const, summary: verifySummary(record, pins) };
}

/** Independent authorization and provider guarantees, not claims from task logs. */
function witness(value: unknown, pin: CiApproval, completed: number, now: number) {
  const proof = row(value);
  const issued = timestamp(proof.issued),
    expires = timestamp(proof.expires);
  check(completed <= issued && issued <= now && now < expires);
  check(
    same(proof, {
      candidateId: candidateId(pin.candidate),
      teamId: pin.teamId,
      ref: pin.ref,
      invocationId: pin.invocationId,
      attempt: pin.attempt,
      jobDefinitionId,
      jobRunAttempt: 1,
      taskDefinitionId,
      taskRunAttempt: 1,
      controls: pin.controls,
      qualification: pin.qualification,
      platform: 'ubuntu-24.04-x64',
      isolation: true,
      custody: true,
      soleWriter: true,
      complete: true,
      issued,
      expires,
    }),
  );
  return Math.min(expires, pin.expires);
}

// Only readiness can advance generation without a new execution. The witness
// stays bound to the original execution; the caller gets a new decision key.
export function revalidateExecution(value: Current | null, pin: CiApproval) {
  check(value && value.candidate.generation >= pin.candidate.generation);
  const { controls, qualification, invocationId, attempt } = pin;
  check(
    same(value, {
      controls,
      qualification,
      invocationId,
      attempt,
      candidate: { ...pin.candidate, generation: value.candidate.generation },
    }),
  );
  return candidateId(value.candidate);
}

function providerReader(pin: CiApproval, ports: CiPorts, signal: AbortSignal) {
  const { invocationId, attempt } = pin;
  const preview = structuredClone(ports.preview);
  let previous = 0;
  function now() {
    signal.throwIfAborted();
    const time = timestamp(ports.now());
    check(same(preview, ports.preview));
    check(previous <= time && pin.issued <= time && time < pin.expires);
    previous = time;
    return time;
  }
  const base = `/v1/vercel-ci/invocations/${invocationId}`;
  const runs = `${base}/attempts/${attempt}/job-definitions/${jobDefinitionId}/runs`;
  async function get(path: string) {
    now();
    const result = await ports.get(path, signal);
    now();
    return structuredClone(result);
  }
  async function snapshot() {
    const attempts = history(await get(`${base}/attempts`), pin, now());
    const tree = await get(`${base}/tree?attempt=${attempt}`);
    const run = execution(tree, pin, attempts[attempt - 1], now(), preview);
    const jobs = page(await get(runs), ['jobRuns']);
    const tasks = page(await get(`${runs}/1/task-runs`), ['taskRuns']);
    check(same(one(jobs.jobRuns), run.jr));
    const runsRead = tasks.taskRuns;
    check(Array.isArray(runsRead) && runsRead.length === run.taskRuns.length);
    for (const expected of run.taskRuns) {
      const found = one(
        runsRead.filter((r) => row(r).taskDefinitionId === expected.taskDefinitionId),
      );
      check(same(found, expected));
    }
    return { attempts, tree, run };
  }
  return {
    now,
    snapshot,
    logs: (task = taskDefinitionId) => get(`${runs}/1/task-definitions/${task}/runs/1/logs`),
  };
}

/** Only one native WebKit pass on the exact projection, during this task.
 * Turbo can echo the checked dependency before the pass. Its output must
 * match the independently verified original and cannot establish success. */
function browserRecord(value: unknown, run: ReturnType<typeof execution>, summary: NativeSummary) {
  const { lines } = page(value, ['lines']);
  const { browserStarted, browserEnded } = run;
  check(run.terminal && browserStarted !== null && browserEnded !== null);
  check(Array.isArray(lines) && lines.length <= 10000);
  const expected = `TURAS_WEBKIT_V1 passed ${summary.projection}`;
  const tag = 'ci:checks: ';
  let replayAt: number | undefined;
  let found = false;
  for (const item of lines) {
    const { level, timestamp: at, message } = page(item, ['level', 'timestamp', 'message']);
    check(typeof level === 'string' && typeof message === 'string');
    const time = timestamp(at);
    if (!message.includes('TURAS_')) continue;
    check(!found && (replayAt ?? browserStarted) <= time && time <= browserEnded);
    if (message.startsWith(tag)) {
      check(replayAt === undefined && same(summaryLine(message.slice(tag.length)), summary));
      replayAt = time;
      continue;
    }
    check(message === expected || message === `ci:webkit: ${expected}`);
    found = true;
  }
  check(found);
}

async function approvedRead(approved: CiApproval, ports: CiPorts, signal: AbortSignal) {
  const pin = structuredClone(approved);
  const { invocationId, attempt, teamId } = pin;
  candidateId(pin.candidate);
  check(typeof invocationId === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(invocationId));
  checkDispatch(pin);
  const { now, snapshot, logs } = providerReader(pin, ports, signal);
  now();
  const id = revalidateExecution(await ports.current(signal), pin);
  const first = await snapshot();
  const { run } = first;
  const identity = { candidateId: id, teamId, invocationId, attempt };
  async function confirm() {
    check(id === revalidateExecution(await ports.current(signal), pin));
    check(same(approved, pin));
    return now();
  }
  async function corroborate() {
    const log = await logs();
    const verified = nativeRecord(log, run, pin);
    const proof = structuredClone(await ports.boundary(signal));
    const expires = witness(proof, pin, run.ended, now());
    const terminalPass = run.terminal && run.result === 'succeeded' && !run.browserFailed;
    const browserLog = terminalPass ? await logs(webkitId) : undefined;
    if (terminalPass) {
      check(verified.status === 0);
      browserRecord(browserLog, run, verified.summary);
    }
    // A retry, replacement, partial log or revocation invalidates this observation.
    check(same(log, await logs()));
    if (terminalPass) check(same(browserLog, await logs(webkitId)));
    check(same(first, await snapshot()));
    check(same(proof, await ports.boundary(signal)));
    check(now() < expires);
    return { ...verified, expires };
  }
  return {
    identity,
    run,
    confirm,
    corroborate,
    replay: async () => check(same(first, await snapshot())),
  };
}

/** Inspect one independently approved execution. No provider diagnostics or
 * untrusted log content leave this boundary. This observation grants no action. */
export async function inspectCi(approved: CiApproval, ports: CiPorts) {
  const signal = AbortSignal.timeout(30000);
  try {
    const { identity, run, confirm, corroborate, replay } = await approvedRead(
      approved,
      ports,
      signal,
    );
    if (run.canceling) {
      await replay();
      await confirm();
      return { ...identity, state: 'blocked', reason: 'cancellation requested' } as const;
    }
    if (run.stopped) {
      await replay();
      await confirm();
      return { ...identity, state: 'blocked', reason: 'execution canceled' } as const;
    }
    if (run.browserFailed || run.gateFailed) {
      // A corroborated downstream failure is not a checks prerequisite outage.
      await replay();
      await confirm();
      return { ...identity, state: 'failed', reason: 'execution failed' } as const;
    }
    if (run.result === 'failed') {
      let until = 0;
      try {
        const verified = await corroborate();
        if (verified.status === 2) until = verified.expires;
      } catch {
        // Missing or untrusted diagnostics cannot erase a known task failure.
      }
      const time = await confirm();
      if (time < until)
        return { ...identity, state: 'blocked', reason: 'check unavailable' } as const;
      return { ...identity, state: 'failed', reason: 'execution failed' } as const;
    }
    if (run.result !== 'succeeded') {
      await confirm();
      if (run.result === 'pending')
        return { ...identity, state: 'pending', reason: 'execution running' } as const;
      return { ...identity, state: 'blocked', reason: 'execution canceled' } as const;
    }
    const verified = await corroborate();
    check(verified.status === 0);
    const { summary: record, expires } = verified;
    check((await confirm()) < expires);
    if (!run.terminal)
      return { ...identity, state: 'pending', reason: 'execution running' } as const;
    check(run.browserStarted !== null && run.deepsecEnded !== null);
    return {
      ...identity,
      deepsecEnded: run.deepsecEnded,
      prerequisitesEnded: run.prerequisitesEnded,
      browserStarted: run.browserStarted,
      state: 'passed',
      reason: 'execution verified',
      summary: record,
      expires,
    } as const;
  } catch {
    return { state: 'blocked', reason: 'execution unavailable or inconsistent' } as const;
  }
}
