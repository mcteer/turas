import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { recoverManaged, runManaged } from '../managed.ts';
import { candidateId } from '../records.ts';
import { attemptId, dispatchBinding } from '../release.ts';
import { managedFixture as setup } from './managed-fixture.ts';

const hash = (b: string | Uint8Array) => createHash('sha256').update(b).digest('hex');
test('one session and one acknowledged result consume no additional native attempt', async (t) => {
  const s = setup(t);
  const result = await s.run();
  assert.equal(result.state, 'published');
  assert.deepEqual(s.events, [
    'create',
    'upload',
    'prepare',
    'deny',
    'verify',
    'retire',
    'readback',
    'publish',
  ]);
  const db = s.reopen();
  assert.equal(db.remaining(s.budget.scope), 0);
  assert.equal(db.effect(s.operation, 'native')?.state, 'uncertain');
  assert.equal(db.effect(attemptId(s.request.approved), 'managed')?.state, 'confirmed');
  s.ports.records = db;
  assert.notEqual((await s.run()).state, 'published');
  assert.equal(s.events.length, 8);
});

test('a first push has no invented PR and requires the original preflight binding', async (t) => {
  const s = setup(t);
  const { pr: _, ...candidate } = s.request.approved.candidate;
  const pin = { ...s.request, approved: { ...s.request.approved, candidate } };
  s.ports.admission = async () => pin;
  assert.equal((await runManaged(pin, s.ports)).state, 'published');
});
test('the managed lane answers an authorized rerun under its own attempt binding', async (t) => {
  // The quickstart §3.2 repeat re-dispatches the same frozen candidate under a
  // later attempt number: the lane must bind the preflight identity for every
  // attempt, exactly like the first push, and settle nothing extra.
  const s = setup(t, undefined, undefined, 2);
  const { pr: _, ...candidate } = s.request.approved.candidate;
  s.request.approved.candidate = candidate;
  assert.equal((await s.run()).state, 'published');
  const db = s.reopen();
  assert.equal(db.effect(attemptId(s.request.approved), 'managed')?.state, 'confirmed');
  assert.equal(db.effect(s.operation, 'native')?.state, 'uncertain');
});
test('deny withdrawn, mismatched, cancelled or expired dispatch before creation', async (t) => {
  for (const change of [
    'withdraw',
    'head',
    'attempt',
    'operation',
    'cancel',
    'expired',
    'ref',
    'challenge',
    'allow',
    'image',
  ]) {
    const s = setup(t),
      p = s.request;
    switch (change) {
      case 'withdraw':
        s.ports.records.withdraw(p.operation);
        break;
      case 'head':
        p.approved.candidate.head = '0'.repeat(40);
        break;
      case 'attempt':
        p.approved.attempt++;
        break;
      case 'operation':
        p.operation = '1'.repeat(64);
        break;
      case 'cancel':
        s.ports.records.reserve(s.operation, 'cancel', 0);
        break;
      case 'expired':
        s.ports.now = () => p.approved.expires;
        break;
      case 'ref':
        p.approved.ref = 'refs/heads/ci/example';
        break;
      case 'challenge':
        p.challenge = 'bad';
        break;
      case 'allow':
        p.plan.allow.push('bad.invalid');
        break;
      case 'image':
        p.plan.image = 'latest';
        break;
    }
    assert.equal((await s.run()).state, 'blocked', change);
    assert.deepEqual(s.events, []);
  }
});
test('no upload or session on unexpected paths, duplicate or different approved bytes', async (t) => {
  for (const path of [
    '.git/config',
    '.tools/x',
    '.cache-npm/package',
    '.turbo/x',
    'node_modules/foo',
    'scripts/../bad.ts',
    'src/example.ts',
    'src/token.ts',
  ]) {
    const s = setup(t);
    s.files.push({ path, content: Buffer.alloc(0) });
    assert.equal((await s.run()).state, 'blocked');
    assert.deepEqual(s.events, []);
  }
  const s = setup(t);
  s.files[1].content.fill(1);
  assert.equal((await s.run()).state, 'blocked');
  assert.deepEqual(s.events, []);
});
test('release the session on admission drift at every stage, even after a clean verify', async (t) => {
  for (const stage of ['create', 'upload', 'prepare', 'deny', 'verify', 'retire', 'readback']) {
    const s = setup(t);
    s.ports.admission = async () =>
      s.events.includes(stage) ? { ...s.request, challenge: hash('other') } : s.request;
    assert.equal((await s.run()).state, 'blocked', stage);
    assert.equal(s.events.filter((x) => x === 'retire').length, 1);
    assert.deepEqual(
      s.events.slice(s.events.indexOf(stage) + 1),
      ['retire', 'readback'].includes(stage) ? [] : ['retire'],
    );
  }
});
test('live identity, sole writer, clean environment and deny-all are checked before the next command', async (t) => {
  for (const change of [
    { id: 'sbx_234567890123456' },
    { writers: ['unknown'] },
    { environment: { BAD: 'value' } },
    { commands: ['unknown'] },
    { policy: { mode: 'custom', allowedDomains: ['registry.npmjs.org'] } },
  ]) {
    const s = setup(t);
    const read = s.ports.inspect;
    s.ports.inspect = async (...args) => {
      const live = await read(...args);
      if (s.events.includes('deny')) Object.assign(live, change);
      return live;
    };
    assert.equal((await s.run()).state, 'blocked');
    assert.deepEqual(s.events.slice(-2), ['deny', 'retire']);
  }
});
test('cancelled guest still gets an independent cleanup signal and cannot sign', async (t) => {
  const s = setup(t);
  const controller = new AbortController();
  const run = s.ports.command;
  s.ports.command = async (...args) => {
    const result = await run(...args);
    controller.abort();
    return result;
  };
  assert.equal((await s.run(controller.signal)).state, 'blocked');
  assert.deepEqual(s.events.slice(-2), ['prepare', 'retire']);
});
test('reject preparation noise, substituted command output, exit and contradictory provider evidence', async (t) => {
  for (const change of ['prepare', 'exit', 'stdout', 'stderr', 'command', 'receipt', 'provider']) {
    const s = setup(t);
    const run = s.ports.command;
    s.ports.command = async (...args) => {
      const result = await run(...args);
      if (change === 'prepare') result.stdout = 'noisy';
      if (s.events.includes('verify')) {
        if (change === 'exit') result.exitCode = 1;
        if (change === 'stdout') result.stdout += 'x';
        if (change === 'stderr') result.stderr = 'noisy';
        if (change === 'command')
          s.f.receipt.commands[1].id = s.f.provider.commands[1].id = 'cmd_01234567890123';
        if (change === 'receipt') s.f.receipt.session.id = 'sbx_12345678901233';
        if (change === 'provider') s.f.provider.writers.push('unknown');
      }
      return result;
    };
    assert.equal((await s.run()).state, 'blocked', change);
    assert(!s.events.includes('publish'));
    if (change === 'prepare') assert.deepEqual(s.events.slice(-2), ['prepare', 'retire']);
  }
});
test('a lost create ACK is reconciled by name only, never by creating another session', async (t) => {
  const s = setup(t);
  const create = s.ports.create,
    retire = s.ports.retire;
  s.ports.create = async (...args) => {
    await create(...args);
    throw Error('lost');
  };
  s.ports.retire = async () => {
    throw Error('still pending');
  };
  assert.equal((await s.run()).state, 'uncertain');
  s.ports.records = s.reopen();
  const recovery = { records: s.ports.records, retire, abandoned: async () => s.request };
  assert.equal(
    (await recoverManaged({ ...s.request, challenge: hash('other') }, recovery)).state,
    'uncertain',
  );
  assert.equal((await recoverManaged(s.request, recovery)).state, 'retired');
  assert.equal((await s.run()).state, 'blocked');
  assert.deepEqual(s.events, ['create', 'retire']);
});
test('lost signature ACK remains uncertain across restart; do not send or start again', async (t) => {
  const s = setup(t);
  s.ports.publish = async () => {
    s.events.push('publish');
    throw Error('lost');
  };
  assert.equal((await s.run()).state, 'uncertain');
  s.ports.records = s.reopen();
  assert.equal((await s.run()).state, 'blocked');
  assert.equal(s.events.filter((x) => x === 'publish').length, 1);
  assert.equal(
    s.ports.records.effect(attemptId(s.request.approved), 'managed')?.state,
    'uncertain',
  );
});
test('concurrent duplicate requests can create only one session', async (t) => {
  const s = setup(t);
  const states = (await Promise.all([s.run(), s.run()])).map((r) => r.state);
  assert.deepEqual(states.sort(), ['blocked', 'published']);
  assert.equal(s.events.filter((x) => x === 'create').length, 1);
});

test('direct PR retry requires its own native reservation bound to the exact invocation', async (t) => {
  const s = setup(t),
    a = s.request.approved;
  a.attempt = s.f.receipt.attempt = 2;
  s.request.operation = hash('second native dispatch');
  const binding = dispatchBinding(a, candidateId(a.candidate));
  s.ports.records.reserveNative(s.request.operation, binding, 1, { ...s.budget, scope: 'rerun' });
  const original = a.invocationId;
  a.invocationId = 'inv_other';
  assert.equal((await s.run()).state, 'blocked');
  assert.deepEqual(s.events, []);
  a.invocationId = original;
  assert.equal((await s.run()).state, 'published');
});
test('publish a corroborated nonzero status as failure, not a pass', async (t) => {
  for (const status of [1, 2]) {
    const s = setup(t),
      run = s.ports.command;
    const { version, projection, controls, tools, cleanup } = s.f.summary;
    const summary = {
      version,
      projection,
      controls,
      tools,
      failure: { step: 'smoke', status, exit: status },
      cleanup,
    };
    const stdout = `TURAS_CI_V2 ${JSON.stringify(summary)}\n`;
    Object.assign(s.f.receipt, { summary });
    for (const x of [s.f.receipt, s.f.provider])
      Object.assign(x.commands[1], { exitCode: status, output: hash(stdout) });
    s.ports.command = async (...args) => {
      const r = await run(...args);
      return s.events.includes('verify') ? { ...r, stdout, exitCode: status } : r;
    };
    s.ports.publish = async (_, digest, result) => {
      assert.equal(result, status);
      assert.equal(digest, hash(JSON.stringify(s.f.receipt)));
    };
    assert.equal((await s.run()).state, 'published');
  }
});
test('withdrawal during authenticated readback prevents signing', async (t) => {
  const s = setup(t);
  const read = s.ports.readback;
  s.ports.readback = async (...args) => {
    const x = await read(...args);
    s.reopen().withdraw(hash(JSON.stringify(x.receipt)));
    return x;
  };
  assert.equal((await s.run()).state, 'blocked');
  assert.equal(s.events.at(-1), 'readback');
});
test('abort or withdrawal after admission resolves must still fence the next mutation', async (t) => {
  for (const mode of ['abort', 'withdraw']) {
    const s = setup(t),
      cancel = new AbortController();
    const inspect = s.ports.inspect;
    let observed = false;
    s.ports.inspect = async (...args) => {
      const live = await inspect(...args);
      observed = live.policy.mode === 'deny-all';
      return live;
    };
    s.ports.admission = async () => {
      if (observed)
        queueMicrotask(() =>
          queueMicrotask(() =>
            mode === 'abort' ? cancel.abort() : s.reopen().withdraw(s.operation),
          ),
        );
      return s.request;
    };
    assert.equal((await s.run(cancel.signal)).state, 'blocked');
    assert(!s.events.includes('verify'));
  }
});

test('even a digest-matched incomplete public projection cannot start a guest', async (t) => {
  for (const path of [
    '.github/dependabot.yml',
    'vercel.json',
    'scripts/baseline/ci-bootstrap.sh',
  ]) {
    const s = setup(t, undefined, path);
    assert.equal((await s.run()).state, 'blocked', path);
    assert.deepEqual(s.events, []);
  }
});
