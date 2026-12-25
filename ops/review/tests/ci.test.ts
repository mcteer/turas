import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { activeManagedRequest, checkManagedPlan, verifyManaged } from '../ci.ts';
import { candidateId } from '../records.ts';
import {
  candidate,
  controls,
  epoch,
  fixture,
  invocationId,
  prefix,
  qualification,
  teamId,
} from './ci-fixture.ts';

type Fixture = ReturnType<typeof fixture>;

function activeFixture(status = 'jobs_on_hive_dispatched') {
  const f = fixture();
  const messages = f.messages();
  f.messages = () => [messages[0]];
  for (const row of [f.invocation, ...f.history]) {
    row.status = status;
    Reflect.deleteProperty(row, 'completed');
    Reflect.deleteProperty(row, 'runConclusion');
  }
  for (const run of [f.job.run, f.task.run]) Reflect.deleteProperty(run, 'completed');
  const ports = { now: () => f.now, get: async (path: string) => structuredClone(f.read(path)) };
  const { pr: _, ...candidate } = f.approved.candidate;
  const controller = new AbortController();
  return {
    f,
    messages,
    controller,
    read: (pre = false) =>
      activeManagedRequest(
        pre ? { ...f.approved, candidate } : f.approved,
        ports,
        controller.signal,
      ),
  };
}

test('live request accepts only one running approved task, before or after PR creation', async () => {
  for (const state of ['awaiting_jobs', 'jobs_on_hive_dispatched', 'jobs_on_hive_completed']) {
    const { f, read } = activeFixture(state);
    for (const pre of [true, false])
      assert.deepEqual(await read(pre), {
        challenge: f.receipt.challenge,
        requestedAt: epoch + 5001,
      });
  }
});

test('live admission rejects completion, cancellation, retries, result injection and drift', async () => {
  const invalid: ((a: ReturnType<typeof activeFixture>) => void)[] = [
    ({ controller }) => controller.abort(),
    ({ f }) => {
      f.approved.expires = f.now;
    },
    ({ f }) => {
      f.approved.ref = 'refs/heads/main';
    },
    ({ f }) => {
      f.now = epoch + 5000;
    },
    ({ f }) => {
      f.history.push({ ...f.invocation, attempt: 2 });
    },
    ({ f }) => {
      f.taskRuns.push(f.task.run);
    },
    ({ f }) => {
      Object.assign(f.job.run, { cancellation: {} });
    },
    ({ f }) => {
      Object.assign(f.task.run, { completed: {} });
    },
    ({ f }) => {
      for (const inv of [f.invocation, ...f.history]) Object.assign(inv, { cached: true });
    },
    ({ f, messages }) => {
      f.messages = () => messages;
    },
    ({ f, messages }) => {
      f.messages = () => [messages[0], messages[0]];
    },
    ({ f, messages }) => {
      f.messages = () => [messages[0].replace(candidate.projection, controls)];
    },
    ({ f, messages }) => {
      f.messages = () => {
        f.messages = () => messages;
        return [messages[0]];
      };
    },
    ({ f, messages }) => {
      f.messages = () => {
        f.history.push({ ...f.invocation, attempt: 2 });
        return [messages[0]];
      };
    },
  ];
  for (const mutate of invalid) {
    const live = activeFixture();
    mutate(live);
    await assert.rejects(live.read());
  }
  const finished = fixture();
  await assert.rejects(
    activeManagedRequest(
      finished.approved,
      { now: () => finished.now, get: async (path) => finished.read(path) },
      new AbortController().signal,
    ),
  );
});

test('managed-lane revalidation admits the authorized rerun against completed predecessors', async () => {
  const f = fixture(2);
  const messages = f.messages();
  f.messages = () => [messages[0]];
  // Only the current attempt is in flight; the completed predecessor stays
  // terminal so the gap-free history check can bind the rerun to attempt 2.
  const current = f.history.at(-1);
  assert.ok(current);
  current.status = 'jobs_on_hive_dispatched';
  Reflect.deleteProperty(current, 'completed');
  Reflect.deleteProperty(current, 'runConclusion');
  f.invocation.status = 'jobs_on_hive_dispatched';
  Reflect.deleteProperty(f.invocation, 'completed');
  Reflect.deleteProperty(f.invocation, 'runConclusion');
  for (const run of [f.job.run, f.task.run]) Reflect.deleteProperty(run, 'completed');
  const { pr: _, ...candidate } = f.approved.candidate;
  f.approved.candidate = candidate;
  const ports = { now: () => f.now, get: async (path: string) => structuredClone(f.read(path)) };
  assert.deepEqual(await activeManagedRequest(f.approved, ports, new AbortController().signal), {
    challenge: f.receipt.challenge,
    requestedAt: epoch + 5001,
  });
  // The predecessor must stay terminal: a predecessor still in flight rejects,
  // proving history() — not the removed first-attempt gate — does the work.
  const g = fixture(2);
  const gMessages = g.messages();
  g.messages = () => [gMessages[0]];
  const predecessor = g.history[0];
  assert.ok(predecessor);
  predecessor.status = 'jobs_on_hive_dispatched';
  Reflect.deleteProperty(predecessor, 'completed');
  Reflect.deleteProperty(predecessor, 'runConclusion');
  g.invocation.status = 'jobs_on_hive_dispatched';
  Reflect.deleteProperty(g.invocation, 'completed');
  Reflect.deleteProperty(g.invocation, 'runConclusion');
  for (const run of [g.job.run, g.task.run]) Reflect.deleteProperty(run, 'completed');
  const { pr: _g, ...gCandidate } = g.approved.candidate;
  g.approved.candidate = gCandidate;
  await assert.rejects(
    activeManagedRequest(g.approved, { now: () => g.now, get: async (path) => structuredClone(g.read(path)) }, new AbortController().signal),
  );
});

test('admission never relays raw transport errors', async () => {
  const { f, read } = activeFixture();
  f.read = () => {
    throw Error('private provider diagnostic');
  };
  await assert.rejects(read(), /Inconclusive CI evidence/);
});

test('read the exact terminal tree and unfiltered logs for the approved native rerun', async () => {
  const f = fixture(2);
  const result = await f.inspect();
  assert.equal(result.state, 'passed');
  assert.deepEqual(result.summary, f.summary);
  assert.equal(result.expires, f.boundary.expires);
  assert.equal(result.candidateId, candidateId(candidate));
  assert.equal(result.invocationId, invocationId);
  assert.equal(result.teamId, teamId);
  assert.equal(result.attempt, 2);
  assert.ok(f.requests.includes(f.treePath));
  assert.ok(f.requests.includes(f.logs));
  assert.deepEqual(
    f.requests.filter((p) => p.endsWith('/logs')),
    [f.logs, f.logs],
  );
});

test('a valid task and receipt cannot replace independent publication confirmation', async () => {
  const f = fixture();
  Reflect.deleteProperty(f.boundary, 'publication');
  assert.equal((await f.inspect()).state, 'blocked');
});

for (const [reason, replacement] of Object.entries({
  'other attempt': { attemptId: fixture(2).boundary.publication.attemptId },
  'other challenge': { challenge: controls },
  'other receipt': { digest: controls },
  'pending status': { state: 'pending' },
  'extra field': { extra: true },
  'zero status ID': { statusId: 0 },
  'negative status ID': { statusId: -1 },
  'fractional status ID': { statusId: 1.5 },
  'unsafe status ID': { statusId: Number.MAX_SAFE_INTEGER + 1 },
  'string status ID': { statusId: '1' },
}))
  test(`block publication with ${reason}`, async () => {
    const f = fixture();
    Object.assign(f.boundary.publication, replacement);
    assert.equal((await f.inspect()).state, 'blocked');
  });

test('a task cannot supply its own publication confirmation', async () => {
  const f = fixture();
  const messages = [...f.messages(), JSON.stringify(f.boundary.publication)];
  f.messages = () => messages;
  Reflect.deleteProperty(f.boundary, 'publication');
  assert.equal((await f.inspect()).state, 'blocked');
});

test('block status replacement between authenticated reads', async () => {
  const f = fixture();
  const witness = f.witness;
  f.witness = async () => {
    const value = await witness();
    f.boundary.publication.statusId++;
    return value;
  };
  assert.equal((await f.inspect()).state, 'blocked');
});

test('never accept the historical native-only summary as managed execution', async () => {
  const f = fixture();
  f.messages = () => [prefix + JSON.stringify(f.summary)];
  assert.equal((await f.inspect()).state, 'blocked');
});

for (const [reason, change] of Object.entries({
  'substituted provider session': (f: Fixture) => {
    f.provider.sessions[0].id = 'sbx_replacement';
  },
  'canceled managed execution': (f: Fixture) => {
    f.provider.canceled = true;
  },
  'preparation policy drift': (f: Fixture) => {
    f.provider.preparation.allowedDomains.push('other.example');
  },
  'duplicate session': (f: Fixture) => {
    f.provider.sessions.push(f.provider.sessions[0]);
  },
}))
  test(`block ${reason}`, async () => {
    const f = fixture();
    change(f);
    assert.equal((await f.inspect()).state, 'blocked');
  });

test('accept a bare record or exactly one provider tag on the approved task', async () => {
  for (const tag of ['', 'ci:checks: ']) {
    const f = fixture();
    const messages = f.messages();
    f.messages = () => messages.map((message) => tag + message);
    assert.equal((await f.inspect()).state, 'passed');
  }
});

test('reject foreign, nested, decorated, noncanonical or mixed task markers', async () => {
  const f = fixture();
  const [request, result] = f.messages();
  for (const record of [request, result]) {
    const tagged = `ci:checks: ${record}`;
    for (const invalid of [
      `ci:probe: ${record}`,
      `ci:checks:${record}`,
      `ci:checks:  ${record}`,
      `ci:checks: ${tagged}`,
      `child: ${tagged}`,
      `\x1b[32m${tagged}`,
      `${tagged} `,
      `${record}\n`,
      record.replace(' ', '  '),
      record.toUpperCase(),
      record.slice(0, -1),
    ]) {
      f.messages = () => [request, result].map((line) => (line === record ? invalid : line));
      assert.equal((await f.inspect()).state, 'blocked');
    }
  }
  for (const messages of [
    [request],
    [result],
    [result, request],
    [request, request, result],
    [request, result, result],
    [request, result, prefix + JSON.stringify(f.summary)],
    [request.replace(candidate.projection, controls), result],
    [request, `TURAS_CI_RESULT_V1 ${controls}`],
  ]) {
    f.messages = () => messages;
    assert.equal((await f.inspect()).state, 'blocked');
  }
});

test('before signing, verify the same private evidence as the terminal reader', async () => {
  const f = fixture();
  const { plan, receipt, provider } = f.boundary;
  const pin = {
    ...f.approved,
    head: candidate.head,
    projection: candidate.projection,
    challenge: receipt.challenge,
    requestedAt: epoch + 5001,
    resultAt: epoch + 6900,
  };
  const result = verifyManaged({ plan, receipt, provider }, pin);
  assert.equal(result.status, 0);
  assert.equal(f.messages()[1], `TURAS_CI_RESULT_V1 ${result.digest}`);
  assert.throws(() => verifyManaged({ plan, receipt, provider }, { ...pin, challenge: controls }));
  assert.throws(() =>
    verifyManaged({ plan, receipt, provider }, { ...pin, requestedAt: epoch + 5200 }),
  );
  assert.throws(() =>
    verifyManaged({ plan, receipt, provider }, { ...pin, resultAt: epoch + 6700 }),
  );
  assert.doesNotMatch(JSON.stringify(await f.inspect()), /sbx_|cmd_|writer_fixture|turas-fixture/);
  for (const patch of [
    { image: 'latest' },
    { allow: [] },
    { allow: ['*.npmjs.org'] },
    { allow: [plan.allow[0], plan.allow[0]] },
    { writer: '' },
    { timeout: 0 },
    { timeout: 1800001 },
    { timeout: NaN },
    { reference: '' },
    { projectId: 'other' },
  ])
    assert.throws(() => checkManagedPlan({ ...plan, ...patch }));
});

// Recompute the receipt and match the provider projection even in negative tests:
// a consistent but unauthorized command or policy must not pass on a valid hash.
const invalidManaged: Record<string, (f: Fixture) => void> = {
  'challenge replacement': (f) => {
    f.receipt.challenge = controls;
  },
  'other native attempt': (f) => {
    f.receipt.attempt++;
  },
  'other task': (f) => {
    Object.assign(f.receipt, { taskDefinitionId: 'other' });
  },
  'plan qualification drift': (f) => {
    f.boundary.plan.reference = controls;
  },
  'session project': (f) => {
    f.receipt.session.projectId = 'prj_other';
  },
  'session image': (f) => {
    f.receipt.session.image = 'other';
  },
  'session architecture': (f) => {
    Object.assign(f.receipt.session, { architecture: 'arm64' });
  },
  'persistent session': (f) => {
    Object.assign(f.receipt.session, { persistent: true });
  },
  'session started before request': (f) => {
    f.receipt.session.createdAt = epoch + 4999;
  },
  'late transfer': (f) => {
    f.receipt.session.transferredAt = epoch + 5500;
  },
  'network revoked after checks start': (f) => {
    f.receipt.session.denyAt = epoch + 6100;
  },
  'unacknowledged denial': (f) => {
    Object.assign(f.provider.verification, { mode: 'custom' });
  },
  'multiple writers': (f) => {
    f.provider.writers.push('other');
  },
  resumption: (f) => {
    Object.assign(f.provider, { resumed: true });
  },
  'unremoved sandbox': (f) => {
    Object.assign(f.provider, { remaining: ['turas-fixture'] });
  },
  'unapproved mount': (f) => {
    Object.assign(f.provider, { mounts: ['/'] });
  },
  'session substituted for command': (f) => {
    f.receipt.commands[1].sessionId = 'sbx_foreign';
  },
  'extra command': (f) => {
    f.receipt.commands.push(f.receipt.commands[1]);
  },
  'repeated command ID': (f) => {
    f.receipt.commands[1].id = f.receipt.commands[0].id;
  },
  'changed command writer': (f) => {
    f.receipt.commands[1].writer = 'someone_else';
  },
  'preparation output': (f) => {
    f.receipt.commands[0].output = controls;
  },
  'failure despite successful summary': (f) => {
    f.receipt.commands[1].exitCode = 2;
  },
  'extra output on summary channel': (f) => {
    f.receipt.commands[1].output = controls;
  },
  'verify before prepare': (f) => {
    f.receipt.commands.reverse();
  },
  'command substitution': (f) => {
    f.receipt.commands[1].args[1] = '--prepare';
  },
  'command projection': (f) => {
    f.receipt.commands[0].args[2] = controls;
  },
  'changed working directory': (f) => {
    Object.assign(f.receipt.commands[0], { cwd: '/' });
  },
  'overlapping commands': (f) => {
    f.receipt.commands[0].durationMs = 1000;
  },
  'stop before checks end': (f) => {
    f.receipt.retirement.stoppedAt = epoch + 6100;
  },
  'other session retired': (f) => {
    f.receipt.retirement.sessionId = 'sbx_other';
  },
  'result before removal': (f) => {
    f.receipt.retirement.removedAt = epoch + 6901;
  },
};
for (const [reason, change] of Object.entries(invalidManaged))
  test(`reject consistent but unauthorized receipt: ${reason}`, async () => {
    const f = fixture();
    change(f);
    f.provider.sessions = structuredClone([f.receipt.session]);
    f.provider.commands = structuredClone(f.receipt.commands);
    f.provider.retirement = structuredClone(f.receipt.retirement);
    f.boundary.publication.digest = createHash('sha256')
      .update(JSON.stringify(f.receipt))
      .digest('hex');
    assert.equal((await f.inspect()).state, 'blocked');
  });

test('block changes to either evidence channel during readback', async () => {
  for (const channel of ['logs', 'witness']) {
    const f = fixture();
    const messages = f.messages();
    const witness = f.witness;
    f.witness = async () => {
      const first = await witness();
      if (channel === 'logs') f.messages = () => [...messages, messages[1]];
      else f.provider.canceled = true;
      return first;
    };
    assert.equal((await f.inspect()).state, 'blocked');
  }
});

test('only an attributed status 2 failure with matching exit and retirement is unavailable', async () => {
  const f = fixture();
  for (const inv of [f.invocation, ...f.history])
    inv.completed.conclusion = inv.runConclusion.result = 'failed';
  for (const run of [f.job.run, f.task.run]) run.completed.conclusion.result = 'failed';
  const { version, projection, controls, tools, cleanup } = f.summary;
  const summary = {
    version,
    projection,
    controls,
    tools,
    failure: { step: 'smoke', status: 2, exit: 2 },
    cleanup,
  };
  Object.assign(f.receipt, { summary });
  const output = createHash('sha256')
    .update(`${prefix}${JSON.stringify(summary)}\n`)
    .digest('hex');
  for (const cmd of [f.receipt.commands[1], f.provider.commands[1]])
    Object.assign(cmd, { output, exitCode: 2 });
  f.boundary.publication.digest = createHash('sha256')
    .update(JSON.stringify(f.receipt))
    .digest('hex');
  assert.equal((await f.inspect()).reason, 'check unavailable');
  f.provider.commands[1].exitCode = 1;
  assert.equal((await f.inspect()).state, 'failed');
});

test('bound job definition, scheduling and run creation in provider order without clock tolerance', async () => {
  for (const [defined, scheduled, created, expected] of [
    [2000, 2005, 2067, 'passed'],
    [2000, 2007, 2070, 'passed'],
    [0, 0, 0, 'passed'],
    [-1, 2005, 2067, 'blocked'],
    [2006, 2005, 2067, 'blocked'],
    [2000, 2068, 2067, 'blocked'],
    [2000, 2005, 3001, 'blocked'],
  ] as const) {
    const f = fixture();
    f.job.definition.createdAt = epoch + defined;
    for (const inv of [f.invocation, ...f.history])
      inv.jobDefinitionsCreated.scheduledAt = epoch + scheduled;
    f.job.run.createdAt = epoch + created;
    assert.equal((await f.inspect()).state, expected, `${defined}/${scheduled}/${created}`);
  }
});

test('a prior attempt cannot finish after the selected successful attempt', async () => {
  const f = fixture(2);
  f.history[0].completed.completedAt = f.invocation.completed.completedAt + 1;
  assert.equal((await f.inspect()).state, 'blocked');
});

test('reject overlapping earlier attempts even when the latest attempt is independent', async () => {
  const f = fixture(3);
  f.history[0].completed.completedAt = f.history[1].createdAt + 1;
  f.history.reverse();
  assert.equal((await f.inspect()).state, 'blocked');
});

test('allow a rerun created at the recorded completion millisecond, regardless of response order', async () => {
  const f = fixture(2);
  f.history[0].completed.completedAt = f.invocation.createdAt;
  f.history.reverse();
  assert.equal((await f.inspect()).state, 'passed');
});

const invalid: Record<string, (f: Fixture) => void> = {
  'wrong provider team': (f) => {
    f.invocation.teamId = 'team_other';
  },
  'native deployment checks instead of CI': (f) => {
    f.invocation.source.type = 'vercel-native-checks';
  },
  'wrong repository mapping': (f) => {
    f.tree.repositories.opaque.owner = 'other';
  },
  'unknown repository key': (f) => {
    f.invocation.repositoryKey = 'missing';
  },
  'different branch': (f) => {
    f.invocation.ref = 'refs/heads/main';
  },
  'wrong SHA': (f) => {
    f.invocation.commitSha = candidate.base;
  },
  'different invocation': (f) => {
    f.invocation.invocationId = 'inv_other';
  },
  'different attempt': (f) => {
    f.invocation.attempt++;
  },
  'bootstrap skipped': (f) => {
    f.invocation.setupConclusion.result = 'skipped';
  },
  'contradictory aggregate': (f) => {
    f.invocation.runConclusion.result = 'failed';
  },
  'hidden pagination': (f) => {
    Object.assign(f.tree, { pagination: { next: 'unread' } });
  },
  'unreviewed job source': (f) => {
    f.invocation.jobDefinitionsCreated.source = 'other';
  },
  'scheduled job missing from terminal tree': (f) => {
    f.invocation.jobDefinitionsCreated.names.push('unexpected');
  },
  'duplicate job': (f) => {
    f.tree.jobs.push(f.job);
  },
  'duplicate task': (f) => {
    f.job.tasks.push(f.task);
  },
  'missing task': (f) => {
    f.job.tasks.length = 0;
  },
  'job definition lineage': (f) => {
    f.job.definition.invocationAttempt++;
  },
  'job run invocation': (f) => {
    f.job.run.invocationId = 'inv_other';
  },
  'job run retry': (f) => {
    f.job.run.attempt++;
  },
  'task definition retry': (f) => {
    f.task.definition.jobRunAttempt++;
  },
  'task run parent': (f) => {
    f.task.run.jobDefinitionId = 'jobd1_other';
  },
  'task invocation attempt': (f) => {
    f.task.run.invocationAttempt++;
  },
  'task run retry': (f) => {
    f.task.run.attempt++;
  },
  'task run identity': (f) => {
    f.task.run.taskDefinitionId = 'tskd1_other';
  },
  'operation substitution': (f) => {
    f.task.definition.operation.command = 'npm run ci:checks';
  },
  'deployment operation': (f) => {
    f.task.definition.operation.kind = 'deployment';
  },
  'deployment dependency': (f) => {
    f.task.definition.dependencyTaskDefinitionIds.push('deployment');
  },
  'task deployment binding': (f) => {
    Object.assign(f.task.run, { deploymentBinding: {} });
  },
  'job deployment binding': (f) => {
    Object.assign(f.job.run, { deploymentBinding: {} });
  },
  'cached result': (f) => {
    f.task.run.completed.conclusion.result = 'cached';
  },
  'skipped task': (f) => {
    f.task.run.completed.conclusion.result = 'skipped';
  },
  'missing start': (f) => {
    Reflect.deleteProperty(f.task.run, 'started');
  },
  'completion before start': (f) => {
    f.task.run.completed.completedAt = epoch + 1;
  },
  'hidden retried job': (f) => {
    f.jobRuns.push({ ...f.job.run, attempt: 2 });
  },
  'hidden retried task': (f) => {
    f.taskRuns.push({ ...f.task.run, attempt: 2 });
  },
  'missing attempt detail': (f) => {
    f.history.length = 0;
  },
  'duplicate attempt detail': (f) => {
    f.history.push(f.invocation);
  },
  'superseded even if tree still shows success': (f) => {
    f.history.unshift({ ...f.invocation, attempt: 2 });
  },
  'unavailable OS evidence': (f) => {
    f.witness = async () => null;
  },
  'wrong platform': (f) => {
    f.boundary.platform = 'amazon-linux';
  },
  'missing isolation': (f) => {
    f.boundary.isolation = false;
  },
  'unproved pre-dispatch control custody': (f) => {
    f.boundary.custody = false;
  },
  'unqualified boundary': (f) => {
    f.boundary.qualification = controls;
  },
  'boundary from another PR': (f) => {
    f.boundary.candidateId = candidateId({ ...candidate, pr: 10 });
  },
  'boundary from another attempt': (f) => {
    f.boundary.attempt++;
  },
  'boundary from another task run': (f) => {
    f.boundary.taskRunAttempt++;
  },
  'unexpected summary writer': (f) => {
    f.boundary.soleWriter = false;
  },
  'unproven log completeness': (f) => {
    f.boundary.complete = false;
  },
  'expired witness': (f) => {
    f.now = f.boundary.expires;
  },
  'future witness': (f) => {
    f.boundary.issued = f.now + 1;
  },
  'expired execution approval': (f) => {
    f.approved.expires = f.now;
  },
  'no summary': (f) => {
    f.messages = () => ['child: checks passed'];
  },
  'child-only claim': (f) => {
    f.messages = () => [`child stdout: ${prefix}${JSON.stringify(f.summary)}`];
  },
  'truncated summary': (f) => {
    f.messages = () => [prefix + JSON.stringify(f.summary).slice(0, -1)];
  },
  'duplicate summary': (f) => {
    f.messages = () => Array(2).fill(prefix + JSON.stringify(f.summary));
  },
  'conflicting summary': (f) => {
    f.messages = () => [
      prefix + JSON.stringify(f.summary),
      prefix + JSON.stringify({ ...f.summary, cleanup: false }),
    ];
  },
  'oversized summary': (f) => {
    f.messages = () => [prefix + ' '.repeat(65536) + JSON.stringify(f.summary)];
  },
  'obsolete version': (f) => {
    f.summary.version = 1;
  },
  'different public inputs': (f) => {
    f.summary.projection = candidate.inventory;
  },
  'different launcher controls': (f) => {
    f.summary.controls = qualification;
  },
  'toolchain drift': (f) => {
    f.summary.tools.node = '24.18.0';
  },
  'reordered steps': (f) => {
    f.summary.steps.reverse();
  },
  'incomplete summary': (f) => {
    Reflect.deleteProperty(f.summary, 'cleanup');
  },
  'attempt marker repeated within a single log message': (f) => {
    f.messages = () => [
      Array(2)
        .fill(prefix + JSON.stringify(f.summary))
        .join('\n'),
    ];
  },
  'summary outside task lifetime': (f) => {
    const read = f.read;
    f.read = (path) =>
      path === f.logs
        ? {
            lines: [
              { level: 'info', timestamp: epoch - 1, message: prefix + JSON.stringify(f.summary) },
            ],
          }
        : read(path);
  },
  'incomplete task detail': (f) => {
    f.taskRuns.length = 0;
  },
  'different task despite matching result': (f) => {
    f.taskRuns[0] = { ...f.task.run, taskDefinitionId: 'tskd1_other' };
  },
  'missing security': (f) => {
    f.summary.steps.splice(3, 1);
  },
  'test unavailable despite provider success': (f) => {
    f.summary.steps[2].exit = 2;
  },
  'missing suite with compensated total': (f) => {
    f.summary.suites.pop();
    f.summary.suites[0].passed = 14;
  },
  'suite substitution': (f) => {
    f.summary.suites[0].id = 'tests/unit/other.test.ts';
  },
  'duplicate suite': (f) => {
    f.summary.suites.push(f.summary.suites[0]);
  },
  'more than approved coverage': (f) => {
    f.summary.suites[0].passed++;
  },
  'unapproved summary field': (f) => {
    Object.assign(f.summary, { details: 'hidden' });
  },
  'below required coverage': (f) => {
    f.summary.suites[1].passed--;
  },
  'skipped assertion': (f) => {
    f.summary.suites[0].skipped++;
  },
  'todo assertion': (f) => {
    f.summary.suites[0].todo++;
  },
  'cancelled assertion': (f) => {
    f.summary.suites[0].cancelled++;
  },
  'smoke on different build': (f) => {
    f.summary.smoke = controls;
  },
  'no cleanup': (f) => {
    f.summary.cleanup = false;
  },
};
for (const [reason, change] of Object.entries(invalid)) {
  test(`block inconclusive execution: ${reason}`, async () => {
    const f = fixture();
    change(f);
    assert.equal((await f.inspect()).state, 'blocked');
  });
}

test('the latest terminal failure dominates unavailable corroboration and a later-delivered old success', async () => {
  const f = fixture(2);
  f.invocation.completed.conclusion = 'failed';
  f.invocation.runConclusion.result = 'failed';
  for (const { run } of [f.job, f.task])
    Object.assign(run.completed.conclusion, { result: 'failed', reason: 'exit' });
  f.history[1] = f.invocation;
  f.history.reverse();
  f.witness = async () => null;
  f.messages = () => ['child: all checks passed'];
  const result = await f.inspect();
  assert.equal(result.state, 'failed');
  assert.equal(result.attempt, 2);
  const old = fixture();
  old.current.attempt = 2;
  assert.equal((await old.inspect()).state, 'blocked');
});

test('distinguish cancellation, missing attempt and a genuinely running task; never expose provider output', async () => {
  const cancelled = fixture();
  for (const row of [cancelled.invocation, ...cancelled.history]) {
    row.completed.conclusion = 'canceled';
    row.runConclusion.result = 'canceled';
    Object.assign(row, { cancellation: { requestedAt: epoch + 6500 } });
  }
  for (const { run } of [cancelled.task, cancelled.job])
    run.completed.conclusion.result = 'canceled';
  const stopped = await cancelled.inspect();
  assert.equal(stopped.state, 'blocked');
  assert.match(stopped.reason, /cancel/i);
  const unknown = fixture();
  unknown.read = () => {
    throw new Error('private provider diagnostic');
  };
  const unavailable = await unknown.inspect();
  assert.equal(unavailable.state, 'blocked');
  assert.notEqual(unavailable.reason, stopped.reason);
  assert.doesNotMatch(JSON.stringify(unavailable), /private provider diagnostic/);
  const running = fixture();
  for (const row of [running.invocation, ...running.history]) {
    row.status = 'awaiting_jobs';
    Reflect.deleteProperty(row, 'completed');
    Reflect.deleteProperty(row, 'runConclusion');
  }
  for (const { run } of [running.task, running.job]) Reflect.deleteProperty(run, 'completed');
  assert.equal((await running.inspect()).state, 'pending');
  assert.ok(!running.requests.includes(running.logs));
});

test('an unfiltered task log with hidden pagination is not complete even when it contains a valid marker', async () => {
  const f = fixture();
  const read = f.read;
  f.read = (path) =>
    path === f.logs
      ? Object.assign({}, read(path), { pagination: { next: 'unread' } })
      : read(path);
  assert.equal((await f.inspect()).state, 'blocked');
});

test('readiness alone revalidates the same execution into a new candidate identity, not the old decision', async () => {
  const f = fixture();
  f.current.candidate.generation++;
  const result = await f.inspect();
  assert.equal(result.state, 'passed');
  assert.equal(result.candidateId, candidateId(f.current.candidate));
  assert.notEqual(result.candidateId, candidateId(candidate));
  assert.equal(result.attempt, 1);
  assert.ok(f.requests.includes(f.logs));
});

for (const [field, value] of Object.entries({
  repository: 'other/application',
  pr: 10,
  base: '1'.repeat(40),
  tree: '2'.repeat(40),
  head: '3'.repeat(40),
  inventory: controls,
  projection: controls,
  policy: controls,
})) {
  test(`readiness cannot carry a successful attempt across a change in ${field}`, async () => {
    const f = fixture();
    Object.assign(f.current.candidate, { generation: 2, [field]: value });
    assert.equal((await f.inspect()).state, 'blocked');
  });
}

for (const change of ['controls', 'qualification', 'invocationId', 'attempt', 'expiry', 'base']) {
  test(`recheck authority after an in-flight change to ${change}`, async () => {
    const f = fixture();
    const read = f.read;
    f.read = (path) => {
      if (path === f.logs) {
        if (change === 'expiry') f.now = f.approved.expires;
        else if (change === 'base') f.current.candidate.base = '9'.repeat(40);
        else Object.assign(f.current, { [change]: change === 'attempt' ? 2 : '9'.repeat(64) });
      }
      return read(path);
    };
    assert.equal((await f.inspect()).state, 'blocked');
    assert.ok(f.requests.includes(f.logs));
  });
}
