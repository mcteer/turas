import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as ci from '../ci.ts';
import { checkManagedPlan, verifyManaged } from '../ci.ts';
import { candidateId } from '../records.ts';
import {
  candidate,
  controls,
  epoch,
  nativeFixture as fixture,
  invocationId,
  fixture as managedFixture,
  nativePrefix as prefix,
  qualification,
  teamId,
} from './ci-fixture.ts';

type Fixture = ReturnType<typeof fixture>;

test('historical evidence replay does not expose live managed admission', () => {
  assert.equal('activeManagedRequest' in ci, false);
});

test('read the exact terminal tree and unfiltered logs for the approved native rerun', async () => {
  const f = fixture(2);
  const result = await f.inspect();
  assert.equal(result.state, 'passed');
  assert.deepEqual(result.summary, f.summary);
  const expected = { challenge: '5'.repeat(64), digest: '6'.repeat(64) };
  assert.deepEqual(result.browser, expected);
  assert.equal(result.expires, f.boundary.expires);
  assert.equal(result.candidateId, candidateId(candidate));
  assert.equal(result.invocationId, invocationId);
  assert.equal(result.teamId, teamId);
  assert.equal(result.attempt, 2);
  assert.ok(f.requests.includes(f.treePath));
  assert.ok(f.requests.includes(f.logs));
  assert.deepEqual(
    f.requests.filter((p) => p.endsWith('/logs')),
    [f.logs, f.browserLogs, f.logs, f.browserLogs],
  );
  const ports: ci.CiPorts = {
    preview: f.preview,
    now: () => f.now,
    current: async () => f.current,
    boundary: () => f.witness(),
    get: async (path) => f.read(path),
    verifyBrowser(challenge, digest) {
      assert.deepEqual({ challenge, digest }, expected);
    },
  };
  assert.equal((await ci.inspectCi(f.approved, ports)).state, 'passed');
  f.browserLines[1].message = `TURAS_WEBKIT_GATE_V1 ${controls}`;
  assert.equal((await ci.inspectCi(f.approved, ports)).state, 'blocked');
});

function skipWebkit(f: Fixture) {
  Reflect.deleteProperty(f.webkit.run, 'started');
  f.webkit.run.completed.conclusion.result = 'skipped';
}

function awaitingWebkit(f: Fixture) {
  for (const inv of [f.invocation, ...f.history.slice(-1)]) {
    inv.status = 'awaiting_jobs';
    Reflect.deleteProperty(inv, 'completed');
    Reflect.deleteProperty(inv, 'runConclusion');
  }
  Reflect.deleteProperty(f.job.run, 'completed');
  Reflect.deleteProperty(f.webkit.run, 'started');
  Reflect.deleteProperty(f.webkit.run, 'completed');
}

function liveBrowser() {
  const f = fixture(2);
  awaitingWebkit(f);
  f.webkit.run.started = { startedAt: epoch + 7200 };
  const path = f.logs.replace('tskd1_Ly8jY2k6Y2hlY2tz', 'tskd1_Ly8jY2k6d2Via2l0');
  const challenge = '5'.repeat(64);
  const message = `TURAS_WEBKIT_REQUEST_V1 ${challenge} ${candidate.projection}`;
  const line = { timestamp: epoch + 7600, level: 'info', message };
  const logs = { lines: [line] };
  const controller = new AbortController();
  const ports: ci.CiPorts = {
    preview: f.preview,
    now: () => f.now,
    current: async () => structuredClone(f.current),
    boundary: () => f.witness(),
    get: async (url, signal) => {
      signal.throwIfAborted();
      f.requests.push(url);
      return structuredClone(url === path ? logs : f.read(url));
    },
  };
  return {
    f,
    path,
    challenge,
    message,
    line,
    logs,
    ports,
    controller,
    read: () => ci.browserChallenge(f.approved, ports, controller.signal),
  };
}

test('browser admission rereads the running request, checks, scope and exact rerun', async () => {
  for (const tag of ['', 'ci:webkit: ']) {
    const { read, f, path, line, challenge } = liveBrowser();
    if (tag) {
      f.webkit.run.started.startedAt = epoch + 4900;
      line.timestamp = epoch + 5100;
    }
    line.message = tag + line.message;
    assert.equal(await read(), challenge);
    for (const url of [f.logs, path, f.treePath])
      assert.equal(f.requests.filter((request) => request === url).length, 2);
  }
});

test('browser admission rejects missing, mixed, foreign, premature and replayed markers', async () => {
  const { message } = liveBrowser();
  for (const lines of [
    [],
    [message, message],
    [message, `TURAS_WEBKIT_GATE_V1 ${controls}`],
    [message, 'TURAS_CI_V3 {}'],
    ['ci:checks: TURAS_CI_V3 {}', `ci:webkit: ${message}`],
    [message, 'child: TURAS_WEBKIT_OTHER'],
    [`ci:checks: ${message}`],
    [`ci:webkit: ci:webkit: ${message}`],
    [`${message}\n`],
    [message.replace(candidate.projection, controls)],
    [message.replace('5', 'Z')],
  ]) {
    const x = liveBrowser();
    x.logs.lines = lines.map((message) => ({ ...x.line, message }));
    await assert.rejects(x.read(), /Inconclusive CI evidence/);
  }
});

test('browser admission requires fresh successful checks, a running task and a live grant', async () => {
  const invalid: ((x: ReturnType<typeof liveBrowser>) => void)[] = [
    ({ f }) => {
      f.messages = () => [];
    },
    ({ f }) => {
      f.summary.steps[0].exit = 1;
    },
    ({ f }) => {
      f.task.run.completed.conclusion.result = 'failed';
    },
    ({ f }) => {
      Reflect.deleteProperty(f.webkit.run, 'started');
    },
    ({ f }) => {
      Object.assign(f.webkit.run, { cancellation: {} });
    },
    ({ f }) => {
      Object.assign(f.webkit.run, {
        completed: { completedAt: epoch + 8000, conclusion: { result: 'succeeded' } },
      });
    },
    ({ f }) => {
      for (const inv of [f.invocation, f.history[1]]) inv.status = 'jobs_on_hive_completed';
    },
    ({ f }) => {
      f.webkit.run.started.startedAt = epoch + 4599;
    },
    ({ f }) => {
      f.webkit.run.attempt++;
    },
    ({ f }) => {
      f.boundary.custody = false;
    },
    ({ f }) => {
      f.current.attempt++;
    },
    ({ line }) => {
      line.timestamp = epoch + 7199;
    },
    ({ line, f }) => {
      line.timestamp = f.now + 1;
    },
    ({ logs }) => {
      Object.assign(logs, { pagination: { next: 'more' } });
    },
    ({ controller }) => controller.abort(),
    ({ ports }) => {
      ports.get = async () => {
        throw Error('private provider diagnostic');
      };
    },
  ];
  for (const mutate of invalid) {
    const x = liveBrowser();
    mutate(x);
    await assert.rejects(x.read(), { message: 'Inconclusive CI evidence' });
  }
});

test('browser admission blocks expiry, revocation and changed observations during replay', async () => {
  for (const fault of [
    'abort',
    'logs',
    'time',
    'grant',
    'current',
    'expiry',
    'attempt',
    'complete',
  ]) {
    const x = liveBrowser();
    const { f, ports, line, path } = x;
    const get = ports.get;
    ports.get = async (url, signal) => {
      const result = await get(url, signal);
      if (url === path) {
        if (fault === 'abort') x.controller.abort();
        if (fault === 'logs') line.message = line.message.replace(x.challenge, controls);
        if (fault === 'time') line.timestamp++;
        if (fault === 'grant') f.witness = async () => null;
        if (fault === 'current') f.current.candidate.base = '9'.repeat(40);
        if (fault === 'expiry') f.now = f.boundary.expires;
        if (fault === 'attempt') f.history.push({ ...f.invocation, attempt: 3 });
        if (fault === 'complete')
          Object.assign(f.webkit.run, {
            completed: { completedAt: epoch + 8000, conclusion: { result: 'succeeded' } },
          });
      }
      return result;
    };
    await assert.rejects(x.read(), /Inconclusive CI evidence/, fault);
  }
});

test('a terminal WebKit failure after successful checks is failed, not a checks pass or outage', async () => {
  const f = fixture();
  for (const inv of [f.invocation, ...f.history])
    inv.completed.conclusion = inv.runConclusion.result = 'failed';
  for (const run of [f.job.run, f.webkit.run]) run.completed.conclusion.result = 'failed';
  assert.equal((await f.inspect()).state, 'failed');
  f.messages = () => [];
  f.witness = async () => null;
  assert.equal((await f.inspect()).state, 'failed');
  // The retired graph dispatched nested checks. It may prove a failure, never a pass.
  f.webkit.definition.dependencyTaskDefinitionIds.unshift(f.task.definition.taskDefinitionId);
  assert.equal((await f.inspect()).state, 'failed');
  f.job.run.completed.conclusion.result = 'succeeded';
  assert.equal((await f.inspect()).state, 'blocked');
});

test('only browser admission can use core success before terminal WebKit evidence', async () => {
  const f = fixture();
  awaitingWebkit(f);
  Reflect.deleteProperty(f.webkit, 'run');
  f.taskRuns.pop();
  f.job.tasks.reverse();
  f.taskRuns.reverse();
  f.webkit.definition.dependencyTaskDefinitionIds.reverse();
  f.boundary.issued = epoch + 7000;
  assert.equal((await f.inspect()).state, 'pending');
  assert.ok(!f.requests.includes(f.browserLogs));
  const { f: live, ports } = liveBrowser();
  live.webkit.run.started.startedAt = epoch + 4900;
  const queued = liveBrowser();
  Reflect.deleteProperty(queued.f.task.run, 'completed');
  queued.f.webkit.run.started.startedAt = epoch + 4900;
  assert.equal((await queued.f.inspect()).state, 'pending');
  await assert.rejects(queued.read());
  const legacy = liveBrowser();
  legacy.f.webkit.definition.dependencyTaskDefinitionIds.unshift(
    legacy.f.task.definition.taskDefinitionId,
  );
  await assert.rejects(legacy.read());
  const core = () => ci.inspectCore(live.approved, ports);
  ports.verifyBrowser = () => assert.fail('never bind terminal proof during admission');
  const observed = await core();
  assert.equal(observed.state, 'passed');
  assert.ok(!('browser' in observed));
  assert.equal((await ci.inspectCi(live.approved, ports)).state, 'pending');
  live.boundary.issued = epoch + 6999;
  assert.equal((await core()).state, 'blocked');
  live.boundary.issued = epoch + 7000;
  live.webkit.run.completed = { completedAt: epoch + 7800, conclusion: { result: 'succeeded' } };
  assert.equal((await ci.inspectCi(live.approved, ports)).state, 'pending');
  assert.notEqual((await core()).state, 'passed');
});

test('native checks require a complete independent boundary, not a task claim or a managed receipt', async () => {
  const f = fixture();
  const old = managedFixture();
  assert.ok(!('receipt' in f));
  assert.ok(!('build' in f.summary) && !('smoke' in f.summary));
  assert.deepEqual(Object.keys(f.summary.tools), ['node', 'npm', 'turbo']);
  assert.equal((await f.inspect()).state, 'passed');
  for (const field of ['plan', 'receipt', 'publication', 'provider'] as const) {
    const other = fixture();
    Object.assign(other.boundary, { [field]: old.boundary[field] });
    assert.equal((await other.inspect()).state, 'blocked');
  }
  const [line] = f.messages();
  f.messages = () => [line, JSON.stringify(f.boundary)];
  f.witness = async () => null;
  assert.equal((await f.inspect()).state, 'blocked');
});

test('historical managed markers and V2 reports cannot satisfy a native check', async () => {
  const f = fixture();
  const old = managedFixture();
  for (const lines of [
    old.messages(),
    [`TURAS_CI_V2 ${JSON.stringify(old.summary)}`],
    [prefix + JSON.stringify(old.summary)],
    [...f.messages(), ...old.messages()],
  ]) {
    f.messages = () => lines;
    assert.equal((await f.inspect()).state, 'blocked');
  }
});

test('accept a bare record or exactly one provider tag on the approved task', async () => {
  for (const tag of ['', 'ci:checks: ']) {
    const f = fixture();
    const messages = f.messages();
    f.messages = () => messages.map((message) => tag + message);
    for (const line of f.browserLines) line.message = (tag ? 'ci:webkit: ' : '') + line.message;
    assert.equal((await f.inspect()).state, 'passed');
  }
});

test('reject foreign, nested, decorated, noncanonical or mixed task markers', async () => {
  type BrowserLines = Fixture['browserLines'];
  const faults: ((lines: BrowserLines) => void)[] = [
    (lines) => {
      lines.length = 0;
    },
    (lines) => {
      lines.shift();
    },
    (lines) => {
      lines.splice(1, 1);
    },
    (lines) => {
      lines.pop();
    },
    (lines) => {
      lines.reverse();
    },
    (lines) => {
      lines.push(lines[2]);
    },
    (lines) => {
      lines[0].message = lines[0].message.replace(candidate.projection, controls);
    },
    (lines) => {
      lines[1].message = `TURAS_WEBKIT_GATE_V1 ${'A'.repeat(64)}`;
    },
    (lines) => {
      lines[1].message = lines[1].message.slice(0, -1);
    },
    (lines) => {
      lines[2].message = 'ci:checks: TURAS_WEBKIT_V1 passed';
    },
    (lines) => {
      lines[2].message += '\n';
    },
    (lines) => {
      lines.push({ ...lines[2], message: 'TURAS_CI_V3 {}' });
    },
    (lines) => {
      lines[0].timestamp = epoch + 7199;
    },
    (lines) => {
      lines[1].timestamp = lines[0].timestamp - 1;
    },
    (lines) => {
      lines[2].timestamp = epoch + 7801;
    },
  ];
  for (const mutate of faults) {
    const other = fixture();
    mutate(other.browserLines);
    assert.equal((await other.inspect()).state, 'blocked', String(mutate));
  }
  const f = fixture();
  const [record] = f.messages();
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
    record.replace('{', '{"version":3,'),
  ]) {
    f.messages = () => [invalid];
    assert.equal((await f.inspect()).state, 'blocked');
  }
});

function verifyHistorical(f: ReturnType<typeof managedFixture>) {
  return verifyManaged(
    { plan: f.boundary.plan, receipt: f.receipt, provider: f.provider },
    {
      ...f.approved,
      head: candidate.head,
      projection: candidate.projection,
      challenge: '5'.repeat(64),
      requestedAt: epoch + 5001,
      resultAt: epoch + 6900,
    },
  );
}

for (const [reason, change] of Object.entries({
  'substituted provider session': (f: ReturnType<typeof managedFixture>) => {
    f.provider.sessions[0].id = 'sbx_replacement';
  },
  'canceled managed execution': (f: ReturnType<typeof managedFixture>) => {
    f.provider.canceled = true;
  },
  'preparation policy drift': (f: ReturnType<typeof managedFixture>) => {
    f.provider.preparation.allowedDomains.push('other.example');
  },
  'duplicate session': (f: ReturnType<typeof managedFixture>) => {
    f.provider.sessions.push(f.provider.sessions[0]);
  },
}))
  test(`historical verifier rejects ${reason}`, () => {
    const f = managedFixture();
    change(f);
    assert.throws(() => verifyHistorical(f));
  });

test('historical managed evidence retains the original signature and timing contract', () => {
  const f = managedFixture();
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

// Match the provider projection even in negative tests:
// a consistent but unauthorized command or policy must not pass on a valid hash.
const invalidManaged: Record<string, (f: ReturnType<typeof managedFixture>) => void> = {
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
  test(`reject consistent but unauthorized receipt: ${reason}`, () => {
    const f = managedFixture();
    change(f);
    f.provider.sessions = structuredClone([f.receipt.session]);
    f.provider.commands = structuredClone(f.receipt.commands);
    f.provider.retirement = structuredClone(f.receipt.retirement);
    assert.throws(() => verifyHistorical(f));
  });

test('block changes to any authenticated evidence channel during readback', async () => {
  const changed = fixture();
  const read = changed.read;
  let reads = 0;
  changed.read = (path) => {
    if (path === changed.browserLogs && ++reads === 2) {
      changed.browserLines[1].message = `TURAS_WEBKIT_GATE_V1 ${controls}`;
    }
    return read(path);
  };
  assert.equal((await changed.inspect()).state, 'blocked');
  assert.equal(reads, 2);
  for (const channel of ['logs', 'tag', 'timestamp', 'witness', 'snapshot', 'withdrawn']) {
    const f = fixture();
    const messages = f.messages();
    const witness = f.witness;
    f.witness = async () => {
      const first = await witness();
      if (channel === 'logs') f.messages = () => ['unrelated change', ...messages];
      if (channel === 'tag') f.messages = () => [`ci:checks: ${messages[0]}`];
      if (channel === 'timestamp') {
        const read = f.read;
        f.read = (path) =>
          path === f.logs
            ? { lines: [{ level: 'info', timestamp: epoch + 6001, message: messages[0] }] }
            : read(path);
      }
      if (channel === 'witness') f.boundary.expires++;
      if (channel === 'snapshot') f.history.push({ ...f.invocation, attempt: 2 });
      if (channel === 'withdrawn') f.witness = async () => null;
      return first;
    };
    assert.equal((await f.inspect()).state, 'blocked', channel);
  }
});

test('only a corroborated unavailable V3 failure distinguishes a prerequisite outage', async () => {
  const f = fixture();
  for (const inv of [f.invocation, ...f.history])
    inv.completed.conclusion = inv.runConclusion.result = 'failed';
  for (const run of [f.job.run, f.task.run]) run.completed.conclusion.result = 'failed';
  skipWebkit(f);
  const { version, projection, controls, tools } = f.summary;
  const failure = { step: 'input', status: 2, exit: null };
  f.messages = () => [prefix + JSON.stringify({ version, projection, controls, tools, failure })];
  assert.equal((await f.inspect()).reason, 'check unavailable');
  Object.assign(failure, { step: 'test', exit: 1 });
  assert.equal((await f.inspect()).state, 'failed');
  f.messages = () => [];
  assert.equal((await f.inspect()).state, 'failed');
});

test('bound job definition, scheduling and run creation in provider order without clock tolerance', async () => {
  const concurrent = fixture();
  concurrent.webkit.run.started.startedAt = epoch + 4900;
  concurrent.browserLines[0].timestamp = epoch + 5100;
  assert.equal((await concurrent.inspect()).state, 'passed');
  concurrent.browserLines[1].timestamp = epoch + 6999;
  assert.equal((await concurrent.inspect()).state, 'blocked');
  const invalidPreview: ((f: Fixture) => void)[] = [
    (f) => {
      f.job.tasks.splice(1, 1);
      f.taskRuns.splice(1, 1);
    },
    (f) => {
      f.taskRuns.splice(1, 1);
    },
    (f) => {
      f.deployment.definition.operation.projectId = 'prj_foreign';
    },
    (f) => {
      f.deployment.definition.operation.target = 'production';
    },
    (f) => {
      f.deployment.definition.operation.kind = 'command';
    },
    (f) => {
      f.deployment.definition.name = '//#other';
    },
    (f) => {
      f.deployment.definition.dependencyTaskDefinitionIds.push(f.task.definition.taskDefinitionId);
    },
    (f) => {
      f.deployment.definition.invocationAttempt++;
    },
    (f) => {
      f.deployment.run.invocationId = 'inv_other';
    },
    (f) => {
      f.deployment.run.attempt++;
    },
    (f) => {
      f.deployment.run.deploymentBinding.deploymentId = 'dpl_other';
    },
    (f) => {
      f.deployment.run.deploymentBinding.readyState = 'ERROR';
    },
    (f) => {
      f.deployment.run.deploymentBinding.eventAt = epoch + 4601;
    },
    (f) => {
      f.deployment.run.deploymentBinding.deploymentCreatedAt = epoch - 1;
    },
    (f) => {
      f.deployment.run.deploymentBinding.deploymentCreatedAt = epoch + 1701;
    },
    (f) => {
      f.deployment.run.completed.completedAt = epoch + 4399;
    },
    (f) => {
      f.deployment.run.completed.completedAt = epoch + 4701;
    },
    (f) => {
      f.deployment.run.completed.conclusion.result = 'failed';
    },
    (f) => {
      f.deployment.definition.createdAt = epoch + 2900;
    },
    (f) => {
      Reflect.deleteProperty(f.deployment.run, 'deploymentBinding');
    },
    (f) => {
      Object.assign(f.deployment.run, { cached: true });
    },
    (f) => {
      Object.assign(f.deployment.run.deploymentBinding, { extra: true });
    },
    (f) => {
      Object.assign(f.webkit.run, { deploymentBinding: f.deployment.run.deploymentBinding });
    },
    (f) => {
      Reflect.deleteProperty(f.webkit, 'run');
      f.taskRuns.pop();
    },
    (f) => {
      awaitingWebkit(f);
      Reflect.deleteProperty(f.webkit, 'run');
    },
    (f) => {
      f.preview.deploymentId = f.deployment.run.deploymentBinding.deploymentId = 'other';
    },
    (f) => {
      f.preview.projectId = f.deployment.definition.operation.projectId = 'other';
    },
    (f) => {
      const read = f.read;
      f.read = (p) => {
        if (p === f.logs) f.preview.projectId = 'prj_other';
        return read(p);
      };
    },
  ];
  for (const mutate of invalidPreview) {
    const f = fixture();
    mutate(f);
    assert.equal((await f.inspect()).state, 'blocked', String(mutate));
  }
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
  'missing browser definition': (f) => {
    f.job.tasks.pop();
  },
  'foreign downstream command': (f) => {
    f.webkit.definition.operation.command = 'other';
  },
  'missing Preview dependency': (f) => {
    f.webkit.definition.dependencyTaskDefinitionIds.pop();
  },
  'legacy nested checks dependency cannot qualify': (f) => {
    f.webkit.definition.dependencyTaskDefinitionIds.unshift(f.task.definition.taskDefinitionId);
  },
  'extra task dependency': (f) => {
    f.webkit.definition.dependencyTaskDefinitionIds.push('other');
  },
  'missing browser task-run readback': (f) => {
    f.taskRuns.pop();
  },
  'browser run retry': (f) => {
    f.webkit.run.attempt++;
  },
  'browser started before deployment': (f) => {
    f.webkit.run.started.startedAt = epoch + 4599;
  },
  'browser completed out of order': (f) => {
    f.webkit.run.completed.completedAt = epoch + 7100;
  },
  'browser substituted for exact checks': (f) => {
    f.taskRuns[0] = f.webkit.run;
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
    Reflect.deleteProperty(f.summary, 'suites');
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
  'unexpected build or smoke fields': (f) => {
    Object.assign(f.summary, { build: controls, smoke: controls });
  },
  'unexpected browser tool': (f) => {
    Object.assign(f.summary.tools, { playwright: '1.66.1' });
  },
  'unexpected build step': (f) => {
    f.summary.steps.push({ name: 'build', exit: 0 });
  },
  'unexpected guest cleanup': (f) => {
    Object.assign(f.summary, { cleanup: true });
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
  skipWebkit(f);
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
  const canceling = liveBrowser();
  const { f } = canceling;
  const cancellation = {
    mode: 'cancel',
    requestedAt: epoch + 7900,
    requestedBy: { userId: 'user_fixture' },
  };
  for (const inv of [f.invocation, f.history[1]]) Object.assign(inv, { cancellation });
  const pendingCancel = await f.inspect();
  assert.equal(pendingCancel.state, 'blocked');
  assert.equal(pendingCancel.reason, 'cancellation requested');
  assert.equal(f.requests.filter((path) => path.endsWith('/task-runs')).length, 2);
  await assert.rejects(canceling.read());
  cancellation.requestedAt = f.now + 1;
  assert.equal((await f.inspect()).reason, 'execution unavailable or inconsistent');
  cancellation.requestedAt = epoch + 7900;
  f.preview.projectId = 'prj_other';
  assert.equal((await f.inspect()).reason, 'execution unavailable or inconsistent');
  const interrupted = fixture();
  for (const row of [interrupted.invocation, interrupted.history[0]]) {
    row.completed.conclusion = 'canceled';
    row.runConclusion.result = 'canceled';
    Object.assign(row, {
      cancellation: {
        ...cancellation,
        mode: 'stop',
        requestedAt: epoch + 7500,
        raisedToStop: { raisedAt: epoch + 7600, raisedBy: cancellation.requestedBy },
      },
    });
  }
  for (const { run } of [interrupted.webkit, interrupted.job])
    Object.assign(run.completed.conclusion, { result: 'failed', reason: 'canceled' });
  assert.equal((await interrupted.inspect()).reason, 'execution canceled');
  Object.assign(interrupted.webkit.run.completed.conclusion, { reason: 'other' });
  assert.equal((await interrupted.inspect()).reason, 'execution unavailable or inconsistent');
  const cancelled = fixture();
  for (const row of [cancelled.invocation, ...cancelled.history]) {
    row.completed.conclusion = 'canceled';
    row.runConclusion.result = 'canceled';
    Object.assign(row, { cancellation: { requestedAt: epoch + 6500 } });
  }
  for (const { run } of [cancelled.task, cancelled.job])
    run.completed.conclusion.result = 'canceled';
  skipWebkit(cancelled);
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
  awaitingWebkit(running);
  Reflect.deleteProperty(running.task.run, 'completed');
  assert.equal((await running.inspect()).state, 'pending');
  assert.ok(!running.requests.includes(running.logs));
});

test('an unfiltered task log with hidden pagination is not complete even when it contains a valid marker', async () => {
  for (const field of ['logs', 'browserLogs'] as const) {
    const f = fixture();
    const read = f.read;
    f.read = (path) =>
      path === f[field]
        ? Object.assign({}, read(path), { pagination: { next: 'unread' } })
        : read(path);
    assert.equal((await f.inspect()).state, 'blocked');
  }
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
