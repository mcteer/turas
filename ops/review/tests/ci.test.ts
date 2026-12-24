import assert from 'node:assert/strict';
import { test } from 'node:test';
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
    [f.logs],
  );
});

test('accept a bare record or exactly one provider tag on the approved task', async () => {
  for (const tag of ['', 'ci:checks: ']) {
    const f = fixture();
    f.messages = () => [`${tag}${prefix}${JSON.stringify(f.summary)}`];
    assert.equal((await f.inspect()).state, 'passed');
  }
});

test('reject foreign, nested, decorated, noncanonical or mixed task markers', async () => {
  const f = fixture();
  const record = `${prefix}${JSON.stringify(f.summary)}`;
  const tagged = `ci:checks: ${record}`;
  for (const messages of [
    [`ci:probe: ${record}`],
    [`ci:checks:${record}`],
    [`ci:checks:  ${record}`],
    [`ci:checks: ${tagged}`],
    [`child: ${tagged}`],
    [`\x1b[32m${tagged}`],
    [`${tagged} `],
    [record, tagged],
    [tagged, `ci:probe: ${record}`],
  ]) {
    f.messages = () => messages;
    assert.equal((await f.inspect()).state, 'blocked');
  }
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
