import { isDeepStrictEqual as same } from 'node:util';
import { verifyFailure, verifySummary } from '../../scripts/baseline/ci-summary.ts';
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
  now(): number;
  current(signal: AbortSignal): Promise<Current | null>;
  boundary(signal: AbortSignal): Promise<unknown>;
  get(path: string, signal: AbortSignal): Promise<unknown>;
};

const jobDefinitionId = 'jobd1_Turborepo';
const taskDefinitionId = 'tskd1_Ly8jY2k6Y2hlY2tz';
const marker = 'TURAS_CI_V2 ';
const taggedMarker = `ci:checks: ${marker}`;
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

function execution(value: unknown, pin: CiApproval, latest: Row, now: number) {
  const tree = page(value, ['invocation', 'jobs', 'repositories']);
  const inv = row(tree.invocation);
  check(same(inv, latest));
  const created = scope(inv, tree.repositories, pin);
  check(created >= pin.issued && created <= now);
  const pending = inv.status === 'awaiting_jobs' || inv.status === 'jobs_on_hive_dispatched';
  check(!('skipped' in inv) && !('bootstrappingFailed' in inv));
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

function launcherRecord(value: unknown, run: ReturnType<typeof execution>) {
  const { lines } = page(value, ['lines']);
  check(Array.isArray(lines) && lines.length <= 10000);
  let payload: string | undefined;
  for (const item of lines) {
    const { level, timestamp: at, message } = page(item, ['level', 'timestamp', 'message']);
    check(typeof level === 'string' && typeof message === 'string');
    const time = timestamp(at);
    if (!message.includes(marker.trimEnd())) continue;
    // Turbo may prepend the approved task name. Never trim or search past other output.
    const prefix = message.startsWith(taggedMarker) ? taggedMarker : marker;
    check(
      payload === undefined && message.startsWith(prefix) && Buffer.byteLength(message) < 65536,
    );
    check(time >= run.started && time <= run.ended);
    payload = message.slice(prefix.length);
  }
  check(payload);
  const parsed: unknown = JSON.parse(payload);
  // The reviewed writer emits compact JSON. A duplicate key must not silently
  // replace an earlier observation when the reader parses it.
  check(JSON.stringify(parsed) === payload);
  return parsed;
}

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

/** Inspect one independently approved execution. No provider diagnostics or
 * untrusted log content leave this boundary. This observation grants no action. */
export async function inspectCi(approved: CiApproval, ports: CiPorts) {
  const signal = AbortSignal.timeout(30000);
  let previous = 0;
  try {
    const pin = structuredClone(approved);
    const { invocationId, attempt, teamId } = pin;
    candidateId(pin.candidate);
    check(typeof invocationId === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(invocationId));
    checkDispatch(pin);
    function now() {
      signal.throwIfAborted();
      const time = timestamp(ports.now());
      check(previous <= time && pin.issued <= time && time < pin.expires);
      previous = time;
      return time;
    }
    now();
    const id = revalidate(await ports.current(signal), pin);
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
    const first = await snapshot();
    const { run } = first;
    const identity = { candidateId: id, teamId, invocationId, attempt };
    async function readRecord() {
      const logs = await get(`${runs}/1/task-definitions/${taskDefinitionId}/runs/1/logs`);
      return launcherRecord(logs, run);
    }
    async function confirm() {
      check(id === revalidate(await ports.current(signal), pin));
      check(same(approved, pin));
      return now();
    }
    async function corroborate() {
      const proof = structuredClone(await ports.boundary(signal));
      const expires = witness(proof, pin, run.completed, now());
      // A tree shows only the latest run. Reconcile the full retry lists too,
      // including races with log retrieval and witness withdrawal.
      check(same(first, await snapshot()));
      check(same(proof, await ports.boundary(signal)));
      check(now() < expires);
      return expires;
    }
    const pins = { projection: pin.candidate.projection, controls: pin.controls, tools: pin.tools };
    if (run.result === 'failed') {
      let until = 0;
      try {
        if (verifyFailure(await readRecord(), pins).status === 2) until = await corroborate();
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
    const record = verifySummary(await readRecord(), {
      ...pins,
      suites: pin.suites,
    });
    const expires = await corroborate();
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
