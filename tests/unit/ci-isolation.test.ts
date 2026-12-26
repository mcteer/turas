import assert from 'node:assert/strict';
import childProcess, { type SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { PassThrough } from 'node:stream';
import { type TestContext, test } from 'node:test';
import { isolatedCheck } from '../../scripts/baseline/ci-isolation.ts';

const base = '/opt/turas-guest';
const fence = '/run/turas-003-isolated-check';
const mounts = `10 1 0:2 / / ro - tmpfs tmpfs ro
11 10 0:3 / /proc ro,nosuid,nodev,noexec - proc proc ro,hidepid=invisible,subset=pid
12 10 8:1 /usr /usr ro - ext4 /dev/vda rw
13 10 8:1 /app /app ro - ext4 /dev/vda rw
14 13 8:1 /out /app/.next rw - ext4 /dev/vda rw
15 13 8:1 /decl /app/next-env.d.ts rw - ext4 /dev/vda rw
16 10 8:1 /node /runtime/bin/node ro - ext4 /dev/vda rw
17 10 8:1 /passwd /etc/passwd ro - ext4 /dev/vda rw
18 10 8:1 /browser /tmp/.cache/ms-playwright ro - ext4 /dev/vda rw
19 10 0:4 / /tmp rw - tmpfs tmpfs rw
20 10 0:5 / /dev/shm rw - tmpfs tmpfs rw
21 10 8:1 /fonts /etc/fonts ro - ext4 /dev/vda rw
22 10 8:1 /cache /etc/ld.so.cache ro - ext4 /dev/vda rw
23 10 8:1 /ssl /etc/ssl/openssl.cnf ro - ext4 /dev/vda rw
24 10 0:6 / /dev rw - tmpfs tmpfs rw
25 24 0:7 / /dev/pts rw - devpts devpts rw
`;
const names = ['mnt', 'net', 'pid', 'ipc', 'uts', 'user'];
const inputs = [`${base}/app`, `${base}/node`, `${base}/browser`] as const;
const command = ['/runtime/bin/node', '/app/scripts/baseline/ci-setup.ts', '--child'];
const start = {
  // bwrap reports the inner PID, not the one visible from the guest.
  'child-pid': 4,
  'mnt-namespace': 101,
};
const status = `Name:\tMainThread
Uid:\t65534\t65534\t65534\t65534
Gid:\t65534\t65534\t65534\t65534
Groups:\t
NSpid:\t52\t4
CapEff:\t0000000000000000
CapBnd:\t0000000000000000
CapPrm:\t0000000000000000
CapInh:\t0000000000000000
CapAmb:\t0000000000000000
NoNewPrivs:\t1
`;
const report = '{"steps":[]}';

// Drive the real supervisor through synthetic OS and process interfaces. No
// namespace, signals or privileged command is actually issued by these tests.
function fixture(t: TestContext) {
  const proc: Record<string, string> = {
    '/proc/42/task/42/children': '43 ',
    '/proc/43/task/43/children': '44 ',
    '/proc/44/task/44/children': '47 ',
    '/proc/47/task/47/children': '52 ',
    '/proc/42/comm': 'tini',
    '/proc/43/comm': 'timeout',
    '/proc/44/comm': 'unshare',
    '/proc/47/comm': 'bwrap',
    '/proc/47/status': 'Name:\tbwrap\nNSpid:\t47\t1\n',
    '/proc/52/status': status,
    '/proc/52/mountinfo': mounts,
    '/proc/52/gid_map': '     65534      65534          1\n',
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
  let alive = false;
  const launch = t.mock.method(childProcess, 'spawn', () => {
    alive = true;
    return runner;
  });
  const kill = t.mock.method(process, 'kill', () => {
    queueMicrotask(() => close(124));
    return true;
  });
  const created = new Set<string>();
  const mkdir = t.mock.method(fs, 'mkdirSync', (path: string) => {
    if (created.has(path)) throw Error('exists');
    created.add(path);
  });
  const chown = t.mock.method(fs, 'chownSync', () => {});
  const replaced = new Set<string>();
  const aliases: Record<string, string> = {
    '/proc/52/exe': inputs[1],
    '/proc/52/root/runtime/bin/node': inputs[1],
    '/proc/52/root/app': inputs[0],
    '/proc/52/root/app/.next': `${base}/output`,
    '/proc/52/root/app/next-env.d.ts': `${inputs[0]}/next-env.d.ts`,
    '/proc/52/root/tmp/.cache/ms-playwright': inputs[2],
    '/proc/52/root/etc/passwd': `${base}/passwd`,
  };
  const ids = new Map<string, number>();
  function metadata(path: string) {
    const original = aliases[path] ?? path;
    if (!ids.has(original)) ids.set(original, ids.size + 1);
    const declaration = original.endsWith('next-env.d.ts');
    const output = original === `${base}/output`;
    const file = original === inputs[1] || original.endsWith('/passwd') || declaration;
    return {
      isDirectory: () => !file,
      isFile: () => file,
      uid: output || declaration ? 65534 : 0,
      gid: output || declaration ? 65534 : 0,
      size: 0,
      nlink: 1,
      dev: 1,
      ino: replaced.has(path) ? 999 : ids.get(original),
      ctimeMs: 100,
      mode: output ? 0o700 : declaration ? 0o600 : 0o755,
    };
  }
  t.mock.method(fs, 'realpathSync', (path: string) => path);
  t.mock.method(fs, 'lstatSync', (path: string) => {
    if (path.startsWith('/proc/') && !alive) return undefined;
    return metadata(path);
  });
  const scans = t.mock.method(fs, 'readdirSync', (path: string) =>
    path === '/proc' && alive ? ['47', '52'] : [],
  );
  t.mock.method(fs, 'statSync', (path: string) => {
    if (path.startsWith('/proc/self/ns/') || replaced.has(path)) return { ino: 100 };
    if (path.startsWith('/proc/52/ns/'))
      return { ino: 101 + names.indexOf(path.split('/').at(-1) ?? '') };
    return metadata(path);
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
  return {
    launch,
    kill,
    mkdir,
    chown,
    scans,
    replaced,
    proc,
    runner,
    stdin,
    stdout,
    control,
    close,
    ready,
    finish,
    reap,
  };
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

test('managed guest runs one unprivileged namespace with private procfs and only disposable outputs', async (t) => {
  const f = fixture(t);
  const result = isolatedCheck(...inputs);
  const [exe, args, opts] = f.launch.mock.calls[0].arguments as unknown as [
    string,
    string[],
    SpawnOptions,
  ];
  assert.equal(exe, '/usr/bin/tini');
  assert.deepEqual(args.slice(0, 8), [
    '-s',
    '--',
    '/usr/bin/timeout',
    '--foreground',
    '-s',
    'KILL',
    '720',
    '/usr/bin/unshare',
  ]);
  assert.deepEqual(
    f.mkdir.mock.calls.map((c) => c.arguments),
    [
      [fence, { mode: 0o700 }],
      [`${base}/output`, { mode: 0o700 }],
    ],
  );
  assert.deepEqual(f.chown.mock.calls[0].arguments, [`${base}/output`, 65534, 65534]);
  assert.deepEqual(opts.env, {});
  assert.equal(opts.detached, true);
  assert.deepEqual(opts.stdio, ['pipe', 'pipe', 'ignore', 'pipe']);
  for (const option of [
    '--unshare-user',
    '--disable-userns',
    '--mount',
    '--pid',
    '--net',
    '--ipc',
    '--uts',
    '--fork',
    '--kill-child',
    '--mount-proc',
    '--clearenv',
    '--new-session',
    '--die-with-parent',
  ])
    assert.ok(args.includes(option), option);
  for (const group of [
    'PATH=/usr/sbin:/usr/bin:/sbin:/bin\nip link set lo up',
    'mount -t proc -o ro,nosuid,nodev,noexec,subset=pid,hidepid=2 proc /mnt',
    '/usr/bin/setpriv --reuid=65534 --regid=65534 --clear-groups --bounding-set=-all --no-new-privs /usr/bin/bwrap',
    '--ro-bind /mnt /proc',
    '--ro-bind /usr /usr',
    '--symlink usr/bin /bin',
    '--symlink usr/lib /lib',
    '--symlink usr/lib64 /lib64',
    '--cap-drop ALL',
    '--json-status-fd 3',
    '--dev /dev',
    '--tmpfs /tmp',
    '--tmpfs /dev/shm',
    `--bind ${base}/output /app/.next`,
    `--bind ${inputs[0]}/next-env.d.ts /app/next-env.d.ts`,
    `--ro-bind ${base}/passwd /etc/passwd`,
    `--ro-bind ${inputs[0]} /app`,
    `--ro-bind ${inputs[1]} /runtime/bin/node`,
    `--ro-bind ${inputs[2]} /tmp/.cache/ms-playwright`,
    '--chdir /app',
    '--ro-bind /etc/fonts /etc/fonts',
    '--remount-ro /',
  ])
    assert.ok(args.join(' ').includes(group), group);
  assert.deepEqual(args.slice(-3), command);
  assert.equal(args.filter((arg) => arg === '--bind').length, 2);
  assert.doesNotMatch(args.join(' '), /--proc|--setenv|\/(?:home|run|sys)(?:\/| )|\/etc\/resolv/);
  for (const root of ['/', '/etc', '/proc', '/usr/bin', '/bin', '/var', base])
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
    assert.ok(stages.includes('isolation-identity'));
    assert.ok(stages.includes('isolation-retirement'));
    assert.ok(!stages.includes('isolation-check'));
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
    ['52/status', status.replace('52\t4', '52')],
    ['52/uid_map', '65534 0 1'],
    ['52/gid_map', '65534 0 1'],
    ['52/status', status.replace('CapBnd:\t0', 'CapBnd:\t1')],
    ['52/status', status.replace('Groups:\t', 'Groups:\t1')],
    ['43/comm', 'other'],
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
    [0, '{"exit-code":0}', false],
    [0, '{"exit-code":0}\n\n', false],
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

test('missing status pipe and a pre-gate child report stop the namespace without permission', async (t) => {
  for (const missing of [true, false]) {
    const f = fixture(t);
    if (missing) f.runner.stdio[3] = null;
    const result = isolatedCheck(...inputs);
    if (!missing) f.stdout.write(`ready\n${report}\n`);
    await assert.rejects(result, /isolation/);
    assert.equal(f.stdin.readableLength, 0);
    assert.deepEqual(f.kill.mock.calls[0].arguments, [42, 'SIGALRM']);
    t.mock.restoreAll();
  }
});

test('timeout before or after acknowledgment expires timeout through the reaper', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const before = process.listenerCount('SIGTERM');
  for (const ready of [true, false]) {
    const f = fixture(t);
    const result = isolatedCheck(...inputs);
    if (ready) f.ready();
    t.mock.timers.tick(ready ? 720000 : 30000);
    await assert.rejects(result, /isolation/);
    assert.deepEqual(f.kill.mock.calls[0].arguments, [42, 'SIGALRM']);
    assert.equal(process.listenerCount('SIGTERM'), before);
    t.mock.restoreAll();
  }
});

test('real private procfs, immutable mounts and all six kernel namespaces are independently required', async (t) => {
  for (const drift of [
    mounts.replace('nodev,', ''),
    mounts.replace('hidepid=invisible', 'hidepid=0'),
    mounts.replace('subset=pid', 'subset=all'),
    mounts.replace('proc proc', 'tmpfs tmpfs'),
    mounts.replace('/app ro', '/app rw'),
    mounts.replace('/usr ro', '/usr rw'),
    mounts.replace('ms-playwright ro', 'ms-playwright rw'),
    mounts.replace('/app/.next rw', '/app/.next ro'),
    mounts + mounts.split('\n')[1],
    `${mounts}26 13 8:3 / /app/node_modules rw - ext4 /dev/vdb rw`,
    `${mounts}26 10 8:3 / /run ro - ext4 /dev/vdb rw`,
    mounts.replace('/etc/fonts ro', '/etc/fonts rw'),
    ...names.map((name) => `/proc/52/ns/${name}`),
  ]) {
    const f = fixture(t);
    const result = isolatedCheck(...inputs);
    if (drift.startsWith('/proc/')) f.replaced.add(drift);
    else f.proc['/proc/52/mountinfo'] = drift;
    f.ready();
    f.finish();
    await assert.rejects(result, /isolation/);
    assert.equal(f.stdin.readableLength, 0);
    t.mock.restoreAll();
  }
});

test('mounted input or executable substitution cannot release the gate even with a valid cmdline', async (t) => {
  for (const path of [
    '/proc/52/exe',
    '/proc/52/root/app',
    '/proc/52/root/tmp/.cache/ms-playwright',
    '/proc/52/root/app/.next',
  ]) {
    const f = fixture(t);
    const result = isolatedCheck(...inputs);
    f.replaced.add(path);
    f.ready();
    await assert.rejects(result, /isolation/);
    assert.equal(f.stdin.readableLength, 0);
    t.mock.restoreAll();
  }
});

test('no report survives staged identity drift before permission or after execution', async (t) => {
  for (const after of [true, false]) {
    const f = fixture(t);
    const result = isolatedCheck(...inputs);
    if (after) f.ready();
    f.replaced.add(inputs[1]);
    if (after) f.finish();
    else f.ready();
    await assert.rejects(result, /isolation/);
    assert.equal(f.stdin.readableLength, Number(after));
    t.mock.restoreAll();
  }
});

test('external cancellation before or after release suppresses late success and verifies retirement', async (t) => {
  for (const released of [false, true]) {
    const f = fixture(t);
    const stages: string[] = [];
    const result = isolatedCheck(...inputs, (phase) => stages.push(phase));
    if (released) f.ready();
    process.emit('SIGTERM', 'SIGTERM');
    if (!released) f.ready();
    f.finish();
    await assert.rejects(result, /isolation/);
    assert.equal(f.stdin.readableLength, Number(released));
    assert.deepEqual(f.kill.mock.calls[0].arguments, [42, 'SIGALRM']);
    assert.ok(stages.includes('isolation-retirement'));
    assert.ok(f.scans.mock.calls.filter((c) => c.arguments[0] === '/proc').length >= 2);
    t.mock.restoreAll();
  }
});

test('exclusive guest fence prevents both simultaneous and post-retirement replay', async (t) => {
  const f = fixture(t);
  const result = isolatedCheck(...inputs);
  assert.equal(f.launch.mock.callCount(), 1);
  await assert.rejects(isolatedCheck(...inputs), /isolation/);
  f.ready();
  f.finish();
  assert.equal(await result, report);
  await assert.rejects(isolatedCheck(...inputs), /isolation/);
  assert.equal(f.launch.mock.callCount(), 1);
  assert.equal(f.mkdir.mock.calls.filter((c) => c.arguments[0] === fence).length, 3);
});
