import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRunHandle } from '../../src/server/operation.ts';
import { runWorker } from '../../src/worker/main.ts';
import { syntheticCase } from './cases.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const entry = 'src/worker/main.ts';

// Exercise the package entry with no ambient credentials, writes or child processes.
function invoke(...args: string[]) {
  const result = spawnSync(
    process.execPath,
    ['--permission', `--allow-fs-read=${root}`, entry, ...args],
    {
      cwd: root,
      env: Object.create(null),
      encoding: 'utf8',
      timeout: 5000,
      killSignal: 'SIGKILL',
    },
  );
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

test('worker command starts once without credentials and exits idle', () => {
  const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(manifest.scripts.worker, `node ${entry}`);
  const result = invoke();
  assert.equal(result.status, 0);
  assert.match(result.stdout, /\bidle\b/);
  const observation = JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '');
  assert.equal(observation.command, 'worker');
  assert.equal(observation.status, 'pass');
});

test('CLI refuses supplied handles, paths, code, roles, SQL and destinations without echoing them', () => {
  for (const input of [
    '--handle=private-marker',
    '../private-marker',
    'console.log("private-marker")',
    '--role=private-marker',
    'SELECT private-marker',
    'https://private-marker.invalid',
    'postgresql://private-marker.invalid/test',
  ]) {
    const result = invoke(input);
    assert.equal(result.status, 2);
    assert.doesNotMatch(result.stdout + result.stderr, /private-marker|\bidle\b/);
  }
});

test('lookalike handles, synthetic input and arbitrary callbacks are not authority', async () => {
  let effects = 0;
  const execute = async () => {
    effects++;
  };
  const clone = structuredClone(createRunHandle(execute));
  for (const input of [
    null,
    '',
    'run-1',
    execute,
    { execute },
    { role: 'Admin' },
    syntheticCase,
    clone,
  ]) {
    assert.deepEqual(await runWorker(input), { status: 'refused' });
  }
  assert.equal(effects, 0);
});

test('a trusted handle admits one job even under concurrent replay', async () => {
  const queued = [syntheticCase, { ...syntheticCase, sample: 'sample-2' }];
  const processed: string[] = [];
  const handle = createRunHandle(async () => {
    const job = queued.shift();
    assert.ok(job);
    assert.equal(createHash('sha256').update(job.bytes).digest('hex'), job.digest);
    processed.push(job.sample);
  });
  assert.deepEqual(await Promise.all([runWorker(handle), runWorker(handle)]), [
    { status: 'completed' },
    { status: 'refused' },
  ]);
  assert.deepEqual(processed, ['sample-1']);
  assert.equal(queued.length, 1);
});

test('shutdown before dispatch prevents work; a failed job cannot report success', async () => {
  let started = false;
  const handle = createRunHandle(async () => {
    started = true;
  });
  assert.deepEqual(await runWorker(handle, AbortSignal.abort()), { status: 'incomplete' });
  assert.equal(started, false);
  const failing = createRunHandle(async () => {
    throw Error('private-marker');
  });
  assert.deepEqual(await runWorker(failing), { status: 'incomplete' });
});

for (const reason of ['shutdown', 'deadline']) {
  test(`${reason} cancels pending work without a successful receipt`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const shutdown = new AbortController();
    const started = Promise.withResolvers<AbortSignal>();
    const pending = Promise.withResolvers<void>();
    const handle = createRunHandle((signal) => {
      started.resolve(signal);
      return pending.promise;
    });
    const attempt = runWorker(handle, shutdown.signal);
    const signal = await started.promise;
    if (reason === 'shutdown') {
      shutdown.abort();
    } else {
      t.mock.timers.tick(29_999);
      assert.equal(signal.aborted, false);
      t.mock.timers.tick(1);
    }
    assert.equal(signal.aborted, true);
    // The worker must return even if the job ignores cancellation.
    assert.deepEqual(await attempt, { status: 'incomplete' });
    if (reason === 'shutdown') {
      // A cancellation-aware job can reject after runWorker has returned.
      pending.reject(new Error('late private failure'));
    } else {
      pending.resolve();
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(await runWorker(handle), { status: 'refused' });
  });
}
