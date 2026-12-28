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
const fixedEpoch = 1_800_000_000_000;
export const epoch = fixedEpoch;
export const prefix = 'TURAS_CI_V2 ';
const root = `/v1/vercel-ci/invocations/${invocationId}`;

export const nativePrefix = 'TURAS_CI_V3 ';
const nativeTools = { node: tools.node, npm: tools.npm, turbo: tools.turbo };

function providerFixture<T extends Record<string, string>>(
  attempt: number,
  ref: string,
  qualification: string,
  tools: T,
  messages: () => string[],
  epoch = fixedEpoch,
) {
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
  const proof = {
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
    proof,
    history,
    jobRuns,
    taskRuns,
    now: epoch + 10000,
    requests,
    logs,
    treePath,
    messages,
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
  };
  return f;
}

/** Native CI has no managed request, Sandbox receipt or signed handoff. */
export function nativeFixture(attempt = 1, branch = 'refs/heads/ci/native', epoch = fixedEpoch) {
  const summary = {
    version: 3,
    projection: candidate.projection,
    controls,
    tools: { ...nativeTools },
    steps: ['lint', 'typecheck', 'test', 'security'].map((name) => ({ name, exit: 0 })),
    suites: Object.entries(suites).map(([id, passed]) => ({
      id,
      passed,
      failed: 0,
      skipped: 0,
      todo: 0,
      cancelled: 0,
    })),
  };
  const base = providerFixture(
    attempt,
    branch,
    hash('native qualification'),
    nativeTools,
    () => [nativePrefix + JSON.stringify(summary)],
    epoch,
  );
  const { approved, current, requests, proof: boundary } = base;
  const webkit = structuredClone(base.task);
  const webkitId = 'tskd1_Ly8jY2k6d2Via2l0';
  const deploymentId = 'tskd1_Ly8jZGVwbG95bWVudA';
  const preview = { projectId: 'prj_example', deploymentId: 'dpl_fixture' };
  // Vercel materializes the virtual dependency without a command or start event.
  // The Preview can be READY before Turborepo schedules its task graph.
  const deployment = {
    definition: {
      ...base.task.definition,
      taskDefinitionId: deploymentId,
      name: '//#deployment',
      dependencyTaskDefinitionIds: [] as string[],
      operation: { kind: 'deployment', projectId: preview.projectId, target: 'preview' },
    },
    run: {
      invocationId,
      invocationAttempt: attempt,
      jobDefinitionId,
      jobRunAttempt: 1,
      taskDefinitionId: deploymentId,
      attempt: 1,
      createdAt: epoch + 4400,
      completed: { completedAt: epoch + 4600, conclusion: { result: 'succeeded' } },
      deploymentBinding: {
        deploymentId: preview.deploymentId,
        deploymentCreatedAt: epoch + 200,
        eventAt: epoch + 1700,
        readyState: 'READY',
      },
    },
  };
  function gate(name: string, id: string, dependencies: string[], offset: number) {
    const node = structuredClone(base.task);
    Object.assign(node.definition, {
      name,
      taskDefinitionId: id,
      dependencyTaskDefinitionIds: dependencies,
      operation: { kind: 'command', command: `turbo run ${name}` },
    });
    node.run.taskDefinitionId = id;
    node.run.createdAt = epoch + offset;
    node.run.started.startedAt = epoch + offset + 10;
    node.run.completed.completedAt = epoch + offset + 40;
    return node;
  }
  const deepsec = gate('//#ci:deepsec', 'tskd1_Ly8jY2k6ZGVlcHNlYw', [taskDefinitionId], 7000);
  const prompt = gate(
    '//#ci:prompt',
    'tskd1_Ly8jY2k6cHJvbXB0',
    [taskDefinitionId, deepsec.definition.taskDefinitionId],
    7050,
  );
  Object.assign(webkit.definition, {
    taskDefinitionId: webkitId,
    name: '//#ci:webkit',
    operation: { kind: 'command', command: 'turbo run //#ci:webkit' },
    dependencyTaskDefinitionIds: [
      taskDefinitionId,
      deepsec.definition.taskDefinitionId,
      prompt.definition.taskDefinitionId,
      deploymentId,
    ],
  });
  webkit.run.taskDefinitionId = webkitId;
  webkit.run.createdAt = epoch + 7100;
  webkit.run.started.startedAt = epoch + 7200;
  webkit.run.completed.completedAt = epoch + 7800;
  const job = { ...base.job, tasks: [base.task, deployment, deepsec, prompt, webkit] };
  const tree = { ...base.tree, jobs: [job] };
  const taskRuns = [base.task.run, deployment.run, deepsec.run, prompt.run, webkit.run];
  const browserLogs = base.logs.replace(taskDefinitionId, webkitId);
  const browserLines = [
    {
      level: 'info',
      timestamp: epoch + 7700,
      message: `TURAS_WEBKIT_V1 passed ${candidate.projection}`,
    },
  ];
  const read = base.read;
  const f = Object.assign(base, {
    browserLogs,
    browserLines,
    job,
    tree,
    taskRuns,
    deployment,
    preview,
    read: (path: string): unknown => {
      if (path === base.treePath) return tree;
      if (path === `${base.logs.split('/task-definitions/')[0]}/task-runs`) return { taskRuns };
      return path === browserLogs ? { lines: browserLines } : read(path);
    },
    webkit,
    deepsec,
    prompt,
    summary,
    boundary,
    witness: async (): Promise<typeof boundary | null> => structuredClone(boundary),
    inspect: () =>
      inspectCi(approved, {
        preview,
        now: () => f.now,
        current: async () => structuredClone(current),
        boundary: () => f.witness(),
        // The authenticated port supplies team scope; no network or live credentials.
        get: async (path: string) => {
          requests.push(path);
          return structuredClone(f.read(path));
        },
      }),
  });
  return f;
}

/** Historical V2 fixtures for the managed controller and receipt verifier only. */
export function fixture(attempt = 1) {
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
    attemptId: attemptId({ teamId, invocationId, attempt }),
    challenge,
    digest: hash(JSON.stringify(receipt)),
    statusId: 123,
    state: 'confirmed',
  };
  const base = providerFixture(attempt, ref, qualification, tools, () => [
    `TURAS_CI_REQUEST_V1 ${challenge} ${candidate.projection}`,
    `TURAS_CI_RESULT_V1 ${hash(JSON.stringify(receipt))}`,
  ]);
  const boundary = {
    ...base.proof,
    publication,
    plan: structuredClone(plan),
    receipt,
    provider,
  };
  return Object.assign(base, { summary, receipt, provider, boundary });
}
