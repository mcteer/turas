import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import {
  type NativeSummary,
  verifyFailure,
  verifySummary,
} from '../../scripts/baseline/ci-summary.ts';
import { fingerprint } from '../../scripts/baseline/evidence.ts';
import { type Candidate, candidateId, preflightId } from './records.ts';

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
  now(): number;
  current(signal: AbortSignal): Promise<Current | null>;
  boundary(signal: AbortSignal): Promise<unknown>;
  get(path: string, signal: AbortSignal): Promise<unknown>;
};

export type ManagedApproval =
  CiApproval | (Omit<CiApproval, 'candidate'> & { candidate: Omit<Candidate, 'pr'> });
const jobDefinitionId = 'jobd1_Turborepo';
const taskDefinitionId = 'tskd1_Ly8jY2k6Y2hlY2tz';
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
  NativeSummary,
  'version' | 'projection' | 'controls' | 'tools' | 'cleanup'
> & {
  failure: ReturnType<typeof verifyFailure>;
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
  summary: NativeSummary | GuestFailure;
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
function scope(inv: Row, repositories: unknown, pin: ManagedApproval) {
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
function history(value: unknown, pin: ManagedApproval, now: number) {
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

function execution(value: unknown, pin: ManagedApproval, latest: Row, now: number) {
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
  const job = page(one(tree.jobs), ['definition', 'run', 'tasks']),
    task = page(one(job.tasks), ['definition', 'run']);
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
  let ended = 0,
    completed = 0;
  if (pending) {
    check(
      !('completed' in inv) &&
        !('runConclusion' in inv) &&
        !('completed' in jr) &&
        !('completed' in tr),
    );
  } else {
    const terminal = row(inv.completed),
      jobEnd = row(jr.completed),
      taskEnd = row(tr.completed);
    const conclusion = terminal.conclusion;
    check(
      inv.status === 'completed' &&
        (conclusion === 'succeeded' || conclusion === 'failed' || conclusion === 'canceled'),
    );
    result = conclusion;
    for (const status of [inv.runConclusion, jobEnd.conclusion, taskEnd.conclusion])
      check(row(status).result === result);
    ended = timestamp(taskEnd.completedAt);
    completed = timestamp(terminal.completedAt);
    events.push(ended, timestamp(jobEnd.completedAt), completed);
  }
  if (result !== 'canceled') for (const item of [inv, jr, tr]) check(!('cancellation' in item));
  events.push(now);
  check(events.every((t, i) => !i || t >= events[i - 1]));
  return { result, jr, tr, started, ended, completed };
}

/** Reject unpinned images, arbitrary egress and unbounded sessions before reservation. */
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

/** Shared by the protected pre-sign controller and the independent terminal verifier.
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
  const status: 0 | 1 | 2 = 'failure' in summary ? verifyFailure(summary, pins).status : 0;
  const checked = status === 0 ? verifySummary(summary, pins) : summary;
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

function launcherRecord(value: unknown, run: ReturnType<typeof execution>, until = run.ended) {
  const { lines } = page(value, ['lines']);
  check(Array.isArray(lines) && lines.length <= 10000);
  let request: { challenge: string; projection: string; requestedAt: number } | undefined;
  let result: { digest: string; resultAt: number } | undefined;
  for (const item of lines) {
    const { level, timestamp: at, message } = page(item, ['level', 'timestamp', 'message']);
    check(typeof level === 'string' && typeof message === 'string');
    const time = timestamp(at);
    if (!message.includes('TURAS_CI_')) continue;
    check(time >= run.started && time <= until && message.length <= 180);
    const line = message.replace(/^ci:checks: /, '');
    const start = /^TURAS_CI_REQUEST_V1 ([a-f0-9]{64}) ([a-f0-9]{64})$/.exec(line);
    if (start) {
      check(!request && !result);
      request = { challenge: start[1], projection: start[2], requestedAt: time };
    } else {
      const end = /^TURAS_CI_RESULT_V1 ([a-f0-9]{64})$/.exec(line);
      check(end && request && !result && time >= request.requestedAt);
      result = { digest: end[1], resultAt: time };
    }
  }
  check(request);
  return { request, result };
}

/** Terminal-only join of protected ledger confirmation and signed status readback. */
export type ManagedPublication = {
  attemptId: string;
  challenge: string;
  digest: string;
  statusId: number;
  state: 'confirmed';
};

function witness(
  value: unknown,
  pin: CiApproval,
  completed: number,
  now: number,
  record: Pick<ManagedPin, 'challenge' | 'projection' | 'requestedAt' | 'resultAt'> & {
    digest: string;
  },
) {
  const { plan, receipt, provider, ...proof } = row(value);
  const issued = timestamp(proof.issued),
    expires = timestamp(proof.expires);
  check(completed <= issued && issued <= now && now < expires);
  const verified = verifyManaged(
    { plan, receipt, provider },
    { ...pin, ...record, head: pin.candidate.head },
  );
  check(verified.digest === record.digest);
  const { teamId, invocationId, attempt } = pin;
  const { statusId } = row(proof.publication);
  check(typeof statusId === 'number' && Number.isSafeInteger(statusId) && statusId > 0);
  // Match release.attemptId without importing the release layer back into CI.
  const publication: ManagedPublication = {
    attemptId: hash(
      JSON.stringify([2, teamId, invocationId, attempt, 'Turborepo', 1, '//#ci:checks', 1]),
    ),
    challenge: record.challenge,
    digest: verified.digest,
    statusId,
    state: 'confirmed',
  };
  check(
    same(proof, {
      publication,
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
  return { expires: Math.min(expires, pin.expires), verified };
}

// Only readiness can advance generation without a new execution. The witness
// stays bound to the original execution; the caller gets a new decision key.
function revalidate(value: Current | null, pin: CiApproval) {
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

type ProviderReads = Pick<CiPorts, 'get' | 'now'>;
function providerReader(pin: ManagedApproval, ports: ProviderReads, signal: AbortSignal) {
  const { invocationId, attempt } = pin;
  let previous = 0;
  function now() {
    signal.throwIfAborted();
    const time = timestamp(ports.now());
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
    const run = execution(tree, pin, attempts[attempt - 1], now());
    const jobs = page(await get(runs), ['jobRuns']);
    const tasks = page(await get(`${runs}/1/task-runs`), ['taskRuns']);
    check(same(one(jobs.jobRuns), run.jr) && same(one(tasks.taskRuns), run.tr));
    return { attempts, tree, run };
  }
  return {
    now,
    snapshot,
    logs: () => get(`${runs}/1/task-definitions/${taskDefinitionId}/runs/1/logs`),
  };
}

/** Read the one live challenge for an independently authorized native attempt.
 * The host must revalidate authority around this read; a challenge is not a grant. */
export async function activeManagedRequest(
  approved: ManagedApproval,
  ports: ProviderReads,
  signal: AbortSignal,
) {
  try {
    const pin = structuredClone(approved);
    if ('pr' in pin.candidate) candidateId(pin.candidate);
    else {
      // Every managed-lane attempt revalidates against the provider's gap-free
      // attempt history; history() binds the grant to its current attempt, so
      // an authorized native rerun is admitted exactly like the first dispatch.
      preflightId(pin.candidate);
    }
    checkDispatch(pin);
    check(/^refs\/heads\/ci\/managed\/[0-9a-f]{64}$/.test(pin.ref));
    check(typeof pin.invocationId === 'string' && /^[\w-]{1,160}$/.test(pin.invocationId));
    const { now, snapshot, logs } = providerReader(
      pin,
      ports,
      AbortSignal.any([signal, AbortSignal.timeout(30000)]),
    );
    const first = await snapshot();
    check(first.run.result === 'pending');
    async function request() {
      const { request, result } = launcherRecord(await logs(), first.run, now());
      check(!result && request.projection === pin.candidate.projection);
      return { challenge: request.challenge, requestedAt: request.requestedAt };
    }
    const observed = await request();
    check(same(observed, await request()) && same(first, await snapshot()));
    check(same(pin, approved));
    now();
    return observed;
  } catch {
    throw new Error('Inconclusive CI evidence');
  }
}

/** Inspect one independently approved execution. No provider diagnostics or
 * untrusted log content leave this boundary. This observation grants no action. */
export async function inspectCi(approved: CiApproval, ports: CiPorts) {
  const signal = AbortSignal.timeout(30000);
  try {
    const pin = structuredClone(approved);
    const { invocationId, attempt, teamId } = pin;
    candidateId(pin.candidate);
    check(typeof invocationId === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(invocationId));
    checkDispatch(pin);
    const { now, snapshot, logs } = providerReader(pin, ports, signal);
    now();
    const id = revalidate(await ports.current(signal), pin);
    const first = await snapshot();
    const { run } = first;
    const identity = { candidateId: id, teamId, invocationId, attempt };
    async function readRecord() {
      const { request, result } = launcherRecord(await logs(), run);
      check(result);
      return { ...request, ...result };
    }
    async function confirm() {
      check(id === revalidate(await ports.current(signal), pin));
      check(same(approved, pin));
      return now();
    }
    async function corroborate() {
      const record = await readRecord();
      check(record.projection === pin.candidate.projection);
      const proof = structuredClone(await ports.boundary(signal));
      const { expires, verified } = witness(proof, pin, run.completed, now(), record);
      // Re-read both channels, including unfiltered logs and revocation-sensitive
      // provider evidence. A late retry or replacement invalidates the observation.
      check(same(first, await snapshot()));
      check(same(record, await readRecord()));
      const latest = await ports.boundary(signal);
      check(same(proof, latest));
      // Object equality ignores insertion order, but these are byte-level commitments.
      const { receipt, plan } = row(latest) as ManagedEvidence;
      check(
        managedReceiptDigest(receipt) === record.digest &&
          managedReceiptDigest(plan) === pin.qualification,
      );
      check(now() < expires);
      return { ...verified, expires };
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
    const { summary: record, expires, status } = await corroborate();
    check(status === 0 && !('failure' in record));
    check((await confirm()) < expires);
    return {
      ...identity,
      state: 'passed',
      reason: 'execution verified',
      summary: record,
      expires,
    } as const;
  } catch {
    return { state: 'blocked', reason: 'execution unavailable or inconsistent' } as const;
  }
}
