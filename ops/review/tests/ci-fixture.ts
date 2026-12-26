import { createHash } from 'node:crypto';
import {
  inspectCi,
  type ManagedEvidence,
  type ManagedPublication,
  type ManagedReceipt,
} from '../ci.ts';
import { candidateId } from '../records.ts';
import { attemptId } from '../release.ts';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const plan = {
  reference: '2'.repeat(64),
  projectId: 'prj_example',
  image: `vercel/sandbox/node@sha256:${'4'.repeat(64)}`,
  allow: ['registry.npmjs.org'],
  timeout: 660000,
  writer: 'writer_fixture',
};

// Synthetic IDs and counts. The provider attributes log lines to the task, not
// to a process. The independent witness below is deliberately NOT a log field.
export const candidate = {
  repository: 'example/application',
  pr: 9,
  head: 'a'.repeat(40),
  base: 'b'.repeat(40),
  tree: 'c'.repeat(40),
  inventory: 'd'.repeat(64),
  projection: 'e'.repeat(64),
  policy: 'f'.repeat(64),
  generation: 1,
};
const tools = {
  node: '24.24.0',
  npm: '11.21.3',
  turbo: '2.11.17',
  playwright: '1.66.1',
  webkit: '27.2-r2413',
};
const suites = { 'tests/unit/settings.test.ts': 2, 'tests/contract/gate.test.ts': 12 };
export const invocationId = 'inv_fixture';
const jobDefinitionId = 'jobd1_Turborepo';
const taskDefinitionId = 'tskd1_Ly8jY2k6Y2hlY2tz';
export const teamId = 'team_fixture';
const ref = `refs/heads/ci/managed/${'7'.repeat(64)}`;
export const controls = '1'.repeat(64);
export const qualification = hash(JSON.stringify(plan));
const build = '3'.repeat(64);
export const epoch = 1_800_000_000_000;
export const prefix = 'TURAS_CI_V2 ';
const root = `/v1/vercel-ci/invocations/${invocationId}`;

export function fixture(attempt = 1) {
  const approved = {
    candidate: structuredClone(candidate),
    teamId,
    ref,
    controls,
    qualification,
    invocationId,
    attempt,
    tools: { ...tools },
    suites: { ...suites },
    issued: epoch - 1,
    expires: epoch + 30000,
  };
  const current = {
    candidate: structuredClone(candidate),
    controls,
    qualification,
    invocationId,
    attempt,
  };
  const repositories = { opaque: { owner: 'example', name: 'application' } };
  const invocation = {
    invocationId,
    attempt,
    teamId,
    repositoryKey: 'opaque',
    source: { type: 'vercel-ci' },
    ref,
    commitSha: candidate.head,
    createdAt: epoch,
    jobDefinitionsCreated: {
      names: ['Turborepo'],
      source: 'turbo-json',
      scheduledAt: epoch + 2005,
    },
    status: 'completed',
    setupConclusion: { result: 'succeeded' },
    runConclusion: { result: 'succeeded' },
    completed: { completedAt: epoch + 9000, conclusion: 'succeeded' },
  };
  const lineage = { invocationId, invocationAttempt: attempt, jobDefinitionId };
  const child = { ...lineage, jobRunAttempt: 1, taskDefinitionId };
  const task = {
    definition: {
      ...child,
      createdAt: epoch + 4000,
      name: '//#ci:checks',
      packageDirectory: '',
      operation: { kind: 'command', command: 'turbo run //#ci:checks' },
      dependencyTaskDefinitionIds: [] as string[],
    },
    run: {
      ...child,
      attempt: 1,
      createdAt: epoch + 4500,
      started: { startedAt: epoch + 5000 },
      completed: { completedAt: epoch + 7000, conclusion: { result: 'succeeded' } },
    },
  };
  const job = {
    definition: {
      ...lineage,
      createdAt: epoch + 2000,
      kind: 'turbo',
      name: 'Turborepo',
      command: '',
    },
    run: {
      ...lineage,
      attempt: 1,
      createdAt: epoch + 2067,
      started: { startedAt: epoch + 3000 },
      completed: { completedAt: epoch + 8000, conclusion: { result: 'succeeded' } },
    },
    tasks: [task],
  };
  const tree = { invocation, repositories, jobs: [job] };
  const summary = {
    version: 2,
    projection: candidate.projection,
    controls,
    tools: { ...tools },
    steps: ['lint', 'typecheck', 'test', 'security', 'build', 'smoke'].map((name) => ({
      name,
      exit: 0,
    })),
    suites: Object.entries(suites).map(([id, passed]) => ({
      id,
      passed,
      failed: 0,
      skipped: 0,
      todo: 0,
      cancelled: 0,
    })),
    build,
    smoke: build,
    cleanup: true,
  };
  const challenge = '5'.repeat(64);
  const session: ManagedReceipt['session'] = {
    id: 'sbx_12345678901234',
    name: 'turas-fixture',
    projectId: plan.projectId,
    image: plan.image,
    architecture: 'amd64',
    persistent: false,
    timeout: plan.timeout,
    createdAt: epoch + 5100,
    startedAt: epoch + 5200,
    transferredAt: epoch + 5300,
    denyAt: epoch + 5900,
    writer: plan.writer,
  };
  const command = (stage: string, i: number): ManagedReceipt['commands'][number] => ({
    id: `cmd_1234567890123${i}`,
    sessionId: session.id,
    writer: plan.writer,
    name: '/bin/bash',
    args: ['scripts/baseline/ci-dependencies.sh', `--${stage}`, candidate.projection, controls],
    cwd: '/opt/turas',
    sudo: true,
    startedAt: epoch + 5400 + i * 600,
    durationMs: 400,
    exitCode: 0,
    output: hash(i ? `${prefix}${JSON.stringify(summary)}\n` : ''),
  });
  const commands: ManagedReceipt['commands'] = [command('prepare', 0), command('verify', 1)];
  const retirement = { sessionId: session.id, stoppedAt: epoch + 6600, removedAt: epoch + 6800 };
  const receipt: ManagedReceipt = {
    version: 1,
    teamId,
    ref,
    head: candidate.head,
    invocationId,
    attempt,
    jobDefinitionId,
    jobRunAttempt: 1,
    taskDefinitionId,
    taskRunAttempt: 1,
    projection: candidate.projection,
    controls,
    qualification,
    challenge,
    session,
    commands,
    retirement,
    summary: summary as ManagedReceipt['summary'],
  };
  const provider = structuredClone<ManagedEvidence['provider']>({
    sessions: [session],
    commands,
    retirement,
    writers: [plan.writer],
    preparation: { mode: 'custom', allowedDomains: plan.allow },
    verification: { mode: 'deny-all' },
    mounts: [],
    ports: [],
    credentials: [],
    snapshots: [],
    remaining: [],
    resumed: false,
    canceled: false,
  });
  const publication: ManagedPublication = {
    attemptId: attemptId(approved),
    challenge,
    digest: hash(JSON.stringify(receipt)),
    statusId: 123,
    state: 'confirmed',
  };
  const boundary = {
    publication,
    plan: structuredClone(plan),
    receipt,
    provider,
    candidateId: candidateId(candidate),
    teamId,
    ref,
    invocationId,
    attempt,
    jobDefinitionId,
    jobRunAttempt: 1,
    taskDefinitionId,
    taskRunAttempt: 1,
    controls,
    qualification,
    platform: 'ubuntu-24.04-x64',
    isolation: true,
    custody: true,
    soleWriter: true,
    complete: true,
    issued: epoch + 9500,
    expires: epoch + 20000,
  };
  const runs = `${root}/attempts/${attempt}/job-definitions/${jobDefinitionId}/runs`;
  const logs = `${runs}/1/task-definitions/${taskDefinitionId}/runs/1/logs`;
  const treePath = `${root}/tree?attempt=${attempt}`;
  const history = Array.from({ length: attempt }, (_, i) => {
    const entry = structuredClone(invocation);
    const offset = (attempt - i - 1) * 10000;
    entry.attempt = i + 1;
    entry.createdAt -= offset;
    entry.jobDefinitionsCreated.scheduledAt -= offset;
    entry.completed.completedAt -= offset;
    return entry;
  });
  const jobRuns = [job.run],
    taskRuns = [task.run];
  const requests: string[] = [];
  const f = {
    approved,
    current,
    invocation,
    tree,
    job,
    task,
    summary,
    receipt,
    provider,
    boundary,
    history,
    jobRuns,
    taskRuns,
    now: epoch + 10000,
    requests,
    logs,
    treePath,
    messages: () => [
      `TURAS_CI_REQUEST_V1 ${challenge} ${candidate.projection}`,
      `TURAS_CI_RESULT_V1 ${hash(JSON.stringify(receipt))}`,
    ],
    witness: async (): Promise<typeof boundary | null> => structuredClone(boundary),
    read(path: string): unknown {
      switch (path) {
        case treePath:
          return tree;
        case `${root}/attempts`:
          return { attempts: history, repositories };
        case runs:
          return { jobRuns };
        case `${runs}/1/task-runs`:
          return { taskRuns };
        case logs:
          return {
            lines: f.messages().map((message, i) => ({
              level: 'info',
              timestamp: epoch + (i ? 6900 : 5001),
              message,
            })),
          };
        default:
          throw new Error('unexpected provider request');
      }
    },
    inspect: () =>
      inspectCi(approved, {
        now: () => f.now,
        current: async () => structuredClone(current),
        boundary: () => f.witness(),
        // The authenticated port supplies team scope; no network or live credentials.
        get: async (path: string) => {
          requests.push(path);
          return structuredClone(f.read(path));
        },
      }),
  };
  return f;
}
