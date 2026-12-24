import assert from 'node:assert/strict';
import childProcess, { type SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { PassThrough } from 'node:stream';
import { type TestContext, test } from 'node:test';
import { isolatedCheck } from '../../scripts/baseline/ci-isolation.ts';

const base = '/tmp/turas-check-a21cDf';
const inputs = [`${base}/app`, `${base}/node`, `${base}/browser`] as const;
const command = ['/runtime/bin/node', '/app/scripts/baseline/ci-setup.ts', '--child'];
const start = {
  'child-pid': 47,
  'mnt-namespace': 101,
  'net-namespace': 102,
  'pid-namespace': 103,
  'ipc-namespace': 104,
  'uts-namespace': 105,
};
const status = `Name:\tMainThread
Uid:\t65534\t65534\t65534\t65534
Gid:\t65534\t65534\t65534\t65534
Groups:\t
NSpid:\t52\t2
CapEff:\t0000000000000000
NoNewPrivs:\t1
`;
const report = '{"steps":[]}';

// Drive the real supervisor through synthetic OS and process interfaces. No
// namespace, signals or privileged command is actually issued by these tests.
function fixture(t: TestContext) {
  const proc: Record<string, string> = {
    '/proc/42/task/42/children': '47 ',
    '/proc/47/task/47/children': '52 ',
    '/proc/52/status': status,
    '/proc/52/cmdline': `${command.join('\0')}\0`,
    '/proc/52/uid_map': '     65534      65534          1\n',
    '/proc/52/net/route': 'Iface\tDestination\tGateway\tFlags\n',
  };
  const stdin = new PassThrough(),
    stdout = new PassThrough(),
    control = new PassThrough();
  proc[`${base}/passwd`] = 'nobody:x:65534:65534:nobody:/tmp:/bin/sh\n';
  const runner = Object.assign(new EventEmitter(), {
    pid: 42,
    stdin,
    stdout,
    stdio: [stdin, stdout, null, control],
    exitCode: null as number | null,
    signalCode: null as string | null,
  });
  const launch = t.mock.method(childProcess, 'spawn', () => runner);
  let alive = true;
  const kill = t.mock.method(process, 'kill', (pid: number, signal: string | number) => {
    if (!alive) throw Object.assign(Error(), { code: 'ESRCH' });
    assert.equal(pid, -42);
    assert.equal(signal, 'SIGKILL');
    queueMicrotask(() => close(null, 'SIGKILL'));
    return true;
  });
  t.mock.method(fs, 'realpathSync', (path: string) => path);
  t.mock.method(fs, 'lstatSync', (path: string) => {
    if (path.startsWith('/proc/') && !alive) return undefined;
    const output = path.endsWith('next-env.d.ts');
    const file = path === inputs[1] || path.endsWith('/passwd') || output;
    return {
      isDirectory: () => !file,
      isFile: () => file,
      uid: output ? 65534 : 0,
      size: 0,
      nlink: 1,
      mode: output ? 0o600 : 0o755,
    };
  });
  t.mock.method(fs, 'readdirSync', () => []);
  t.mock.method(fs, 'statSync', (path: string) => {
    assert.match(path, /^\/proc\/self\/ns\/(mnt|net|pid|ipc|uts)$/);
    return { ino: 100 };
  });
  t.mock.method(fs, 'readFileSync', (path: string) => {
    if (!(path in proc)) throw Error('unapproved read');
    return proc[path];
  });
  function close(code: number | null, signal: string | null = null, retained = false) {
    alive = retained;
    runner.exitCode = code;
    runner.signalCode = signal;
    runner.emit('exit', code, signal);
    stdout.end();
    control.end();
    runner.emit('close', code, signal);
  }
  function ready(row: Record<string, number> = start) {
    control.write(`${JSON.stringify(row)}\n`);
    stdout.write('ready\n');
  }
  function finish(output = `${report}\n`, exit = '{"exit-code":0}\n', code = 0, retained = false) {
    stdout.write(output);
    control.write(exit);
    close(code, null, retained);
  }
  function reap() {
    alive = false;
  }
  return { launch, kill, proc, runner, stdin, stdout, control, close, ready, finish, reap };
}

test('staging rejects ambient paths and a non-synthetic password file before spawn', async (t) => {
  const f = fixture(t);
  const stages: string[] = [];
  const progress = (stage: string) => stages.push(stage);
  await assert.rejects(isolatedCheck(inputs[0], inputs[1], '/', progress), /isolation/);
  assert.deepEqual(stages, ['isolation-paths']);
  f.proc[`${base}/passwd`] += 'unexpected\n';
  await assert.rejects(isolatedCheck(...inputs, progress), /isolation/);
  assert.equal(stages.at(-1), 'isolation-passwd-content');
  assert.ok(stages.every((stage) => /^isolation-[a-z-]+$/.test(stage)));
  assert.equal(f.launch.mock.callCount(), 0);
});

test('fixed unprivileged offline invocation has no ambient inputs and only one dedicated file bind', async (t) => {
  const f = fixture(t);
  const result = isolatedCheck(...inputs);
  const [exe, args, opts] = f.launch.mock.calls[0].arguments as unknown as [
    string,
    string[],
    SpawnOptions,
  ];
  assert.equal(exe, '/usr/bin/setpriv');
  assert.deepEqual(args.slice(0, 5), [
    '--reuid=65534',
    '--regid=65534',
    '--clear-groups',
    '--no-new-privs',
    '/usr/bin/bwrap',
  ]);
  assert.deepEqual(opts.env, {});
  assert.equal(opts.detached, true);
  assert.deepEqual(opts.stdio, ['pipe', 'pipe', 'ignore', 'pipe']);
  for (const option of [
    '--unshare-user',
    '--disable-userns',
    '--unshare-pid',
    '--unshare-net',
    '--unshare-ipc',
    '--unshare-uts',
    '--clearenv',
    '--new-session',
    '--die-with-parent',
  ])
    assert.ok(args.includes(option), option);
  for (const group of [
    '--uid 65534',
    '--gid 65534',
    '--cap-drop ALL',
    '--json-status-fd 3',
    '--dev /dev',
    '--tmpfs /tmp',
    '--tmpfs /app/.next',
    `--bind ${inputs[0]}/next-env.d.ts /app/next-env.d.ts`,
    `--ro-bind ${base}/passwd /etc/passwd`,
    `--ro-bind ${inputs[0]} /app`,
    `--ro-bind ${inputs[1]} /runtime/bin/node`,
    `--ro-bind ${inputs[2]} /tmp/.cache/ms-playwright`,
    '--chdir /app',
    '/bin/sh',
    '/usr/bin/env',
    '/etc/fonts',
    '/usr/share/fonts',
  ])
    assert.ok(args.join(' ').includes(group), group);
  assert.deepEqual(args.slice(-3), command);
  assert.equal(args.filter((arg) => arg === '--bind').length, 1);
  assert.doesNotMatch(
    args.join(' '),
    /--proc|--setenv|\/(?:proc|home|run|sys)(?:\/| )|\/etc\/resolv/,
  );
  for (const root of ['/', '/etc', '/usr', '/usr/bin', '/bin', '/var', base])
    assert.ok(!args.join(' ').includes(`--ro-bind ${root} `), root);
  f.stdout.write('rea');
  f.stdout.write('dy\n');
  assert.equal(f.stdin.readableLength, 0);
  f.control.write(JSON.stringify(start));
  assert.equal(f.stdin.readableLength, 0);
  f.control.write('\n');
  assert.equal(f.stdin.read().toString(), 'Y');
  // Bubblewrap can report the application exit before namespace init is reaped.
  f.finish(undefined, undefined, 0, true);
  setImmediate(f.reap);
  assert.equal(await result, report);
});

test('unproved namespace separation or process lineage never releases the gate', async (t) => {
  for (const row of [
    { ...start, 'net-namespace': 100 },
    { ...start, 'pid-namespace': 0 },
    { ...start, 'child-pid': 48 },
  ]) {
    const f = fixture(t);
    const stages: string[] = [];
    const result = isolatedCheck(...inputs, (stage) => stages.push(stage));
    f.ready(row);
    await assert.rejects(result, /isolation/);
    assert.deepEqual(stages.slice(-3), [
      'isolation-passwd-content',
      'isolation-ready',
      'isolation-identity',
    ]);
    assert.equal(f.stdin.readableLength, 0);
    t.mock.restoreAll();
  }
});

test('live OS evidence must identify the sole exact pinned, nonprivileged, offline Node child', async (t) => {
  for (const [path, wrong] of [
    ['47/task/47/children', '52 53'],
    ['52/cmdline', `${command.join('\0')}\0extra\0`],
    ['52/status', status.replace('MainThread', 'node')],
    ['52/status', status.replace('Uid:\t65534', 'Uid:\t0')],
    ['52/status', status.replace('Gid:\t65534', 'Gid:\t0')],
    ['52/status', status.replace('0000', '0001')],
    ['52/status', status.replace('Privs:\t1', 'Privs:\t0')],
    ['52/status', status.replace('52\t2', '52')],
    ['52/uid_map', '65534 0 1'],
    ['52/net/route', 'Iface Destination\neth0 default\n'],
  ]) {
    const f = fixture(t);
    f.proc[`/proc/${path}`] = wrong;
    const result = isolatedCheck(...inputs);
    f.ready();
    await assert.rejects(result, /isolation/);
    assert.equal(f.stdin.readableLength, 0);
    t.mock.restoreAll();
  }
});

test('only one bounded canonical JSON object is returned; arbitrary output stays private', async (t) => {
  for (const output of [
    'PRIVATE_MARKER\n',
    `${report}\n${report}\n`,
    report,
    '[]\n',
    '{"a":0,"a":1}\n',
    `{"a":"${'a'.repeat(65536)}"}\n`,
  ]) {
    const f = fixture(t);
    const result = isolatedCheck(...inputs);
    f.ready();
    f.finish(output);
    await assert.rejects(
      result,
      (error: Error) =>
        /isolation/.test(error.message) &&
        !String(error).includes('PRIVATE_MARKER') &&
        !error.cause,
    );
    t.mock.restoreAll();
  }
});

test('failure and unavailable observations retain matching process and supervisor exits', async (t) => {
  for (const code of [1, 2]) {
    const f = fixture(t);
    const result = isolatedCheck(...inputs);
    f.ready();
    const failure = JSON.stringify({ step: 'lint', status: code, exit: code === 1 ? 7 : null });
    f.finish(`${failure}\n`, `{"exit-code":${code}}\n`, code);
    assert.equal(await result, failure);
    t.mock.restoreAll();
  }
});

test('missing, duplicated or contradictory exits and surviving init fail closed', async (t) => {
  for (const [code, exit, retained] of [
    [0, '', false],
    [0, '{"exit-code":0}\n{"exit-code":0}\n', false],
    [0, '{"exit-code":1}\n', false],
    [1, '{"exit-code":1}\n', false],
    [1, '{"exit-code":0}\n', false],
    [0, '{"exit-code":0}\n', true],
  ] as const) {
    const f = fixture(t);
    const result = isolatedCheck(...inputs);
    f.ready();
    f.finish(undefined, exit, code, retained);
    await assert.rejects(result, /isolation/);
    t.mock.restoreAll();
  }
});

test('missing status pipe and a pre-gate child report stop the group without permission', async (t) => {
  for (const missing of [true, false]) {
    const f = fixture(t);
    if (missing) f.runner.stdio[3] = null;
    const result = isolatedCheck(...inputs);
    if (!missing) f.stdout.write(`ready\n${report}\n`);
    await assert.rejects(result, /isolation/);
    assert.equal(f.stdin.readableLength, 0);
    assert.deepEqual(f.kill.mock.calls[0].arguments, [-42, 'SIGKILL']);
    t.mock.restoreAll();
  }
});

test('timeout before or after acknowledgment terminates the dedicated process group', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const before = process.listenerCount('SIGTERM');
  for (const ready of [true, false]) {
    const f = fixture(t);
    const result = isolatedCheck(...inputs);
    if (ready) f.ready();
    t.mock.timers.tick(ready ? 720000 : 30000);
    await assert.rejects(result, /isolation/);
    assert.deepEqual(f.kill.mock.calls[0].arguments, [-42, 'SIGKILL']);
    assert.equal(process.listenerCount('SIGTERM'), before);
    t.mock.restoreAll();
  }
});
