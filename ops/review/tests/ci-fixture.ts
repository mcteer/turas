import { inspectCi } from '../ci.ts';
import { candidateId } from '../records.ts';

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
const ref = 'refs/heads/ci/example';
export const controls = '1'.repeat(64);
export const qualification = '2'.repeat(64);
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
  const boundary = {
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
    boundary,
    history,
    jobRuns,
    taskRuns,
    now: epoch + 10000,
    requests,
    logs,
    treePath,
    messages: () => ['starting task', prefix + JSON.stringify(summary)],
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
              timestamp: epoch + 6000 + i,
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
