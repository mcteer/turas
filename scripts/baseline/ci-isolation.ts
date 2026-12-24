import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { dirname } from 'node:path';
import { emptyEnvironment } from './command.ts';

const command = ['/runtime/bin/node', '/app/scripts/baseline/ci-setup.ts', '--child'];
const libraries = '/usr/lib/x86_64-linux-gnu';
const ready = Buffer.from('ready\n');

// Labels come only from this closed inventory, never from a path or exception.
type Mount = 'root' | 'app' | 'browser' | 'next' | 'node' | 'passwd' | 'declaration';
type Progress = (
  stage:
    | `isolation-${Mount}-${'stat' | 'canonical' | 'owner' | 'mode' | 'kind'}`
    | 'isolation-paths'
    | 'isolation-declaration-size'
    | 'isolation-next-empty'
    | 'isolation-passwd-content'
    | 'isolation-ready'
    | 'isolation-identity'
    | 'isolation-check'
    | 'isolation-retirement'
    | 'isolation-unreaped'
    | 'isolation-exit'
    | 'isolation-exit-code'
    | 'isolation-report',
) => void;

// The launcher has verified the installed application, browser and Node bytes.
// Only the generated declaration is writable on the host, in its disposable tree.
function invocation(app: string, node: string, browser: string, progress?: Progress) {
  progress?.('isolation-paths');
  const root = dirname(app);
  assert.match(root, /^\/tmp\/turas-check-[A-Za-z0-9]{6}$/);
  assert.deepEqual([app, node, browser], [`${root}/app`, `${root}/node`, `${root}/browser`]);
  const passwd = `${root}/passwd`;
  const declaration = `${app}/next-env.d.ts`;
  const mounts = {
    root,
    app,
    browser,
    next: `${app}/.next`,
    node,
    passwd,
    declaration,
  } satisfies Record<Mount, string>;
  for (const name of Object.keys(mounts) as Mount[]) {
    const path = mounts[name];
    progress?.(`isolation-${name}-stat`);
    const st = fs.lstatSync(path);
    progress?.(`isolation-${name}-canonical`);
    assert.equal(fs.realpathSync(path), path);
    progress?.(`isolation-${name}-owner`);
    assert.equal(st.uid, path === declaration ? 65534 : 0);
    progress?.(`isolation-${name}-mode`);
    assert.equal(st.mode & 0o022, 0);
    progress?.(`isolation-${name}-kind`);
    if ([node, passwd, declaration].includes(path)) assert.ok(st.isFile() && st.nlink === 1);
    else assert.ok(st.isDirectory());
  }
  progress?.('isolation-declaration-size');
  assert.equal(fs.lstatSync(declaration).size, 0);
  progress?.('isolation-next-empty');
  assert.equal(fs.readdirSync(`${app}/.next`).length, 0);
  progress?.('isolation-passwd-content');
  assert.equal(fs.readFileSync(passwd, 'utf8'), 'nobody:x:65534:65534:nobody:/tmp:/bin/sh\n');

  // Ubuntu 24.04 x64 only. Keep the browser wrappers' shell/coreutils and
  // Biome's libc check, not the entire host /usr, /etc or any host procfs.
  const runtime = [
    libraries,
    '/usr/bin/env',
    '/usr/bin/bash',
    '/usr/bin/dirname',
    '/usr/bin/readlink',
    '/usr/bin/uname',
    '/usr/bin/ldd',
    '/usr/bin/cat',
    '/etc/fonts',
    '/usr/share/fonts',
    '/usr/share/fontconfig',
    '/usr/share/glib-2.0/schemas',
    '/usr/share/mime',
    '/usr/share/X11/xkb',
  ];
  return [
    '--reuid=65534',
    '--regid=65534',
    '--clear-groups',
    '--no-new-privs',
    '/usr/bin/bwrap',
    '--unshare-user',
    '--disable-userns',
    '--unshare-pid',
    '--unshare-net',
    '--unshare-ipc',
    '--unshare-uts',
    '--uid',
    '65534',
    '--gid',
    '65534',
    '--cap-drop',
    'ALL',
    '--clearenv',
    '--new-session',
    '--die-with-parent',
    '--json-status-fd',
    '3',
    ...runtime.flatMap((path) => ['--ro-bind', path, path]),
    '--ro-bind',
    libraries,
    '/lib/x86_64-linux-gnu',
    '--ro-bind',
    `${libraries}/ld-linux-x86-64.so.2`,
    '/lib64/ld-linux-x86-64.so.2',
    '--ro-bind',
    '/usr/bin/dash',
    '/bin/sh',
    '--ro-bind',
    '/usr/bin/bash',
    '/bin/bash',
    '--ro-bind',
    '/usr/lib/os-release',
    '/etc/os-release',
    '--ro-bind',
    passwd,
    '/etc/passwd',
    '--ro-bind',
    node,
    command[0],
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--ro-bind',
    browser,
    '/tmp/.cache/ms-playwright',
    '--ro-bind',
    app,
    '/app',
    '--tmpfs',
    '/app/.next',
    '--bind',
    declaration,
    '/app/next-env.d.ts',
    '--remount-ro',
    '/',
    '--chdir',
    '/app',
    ...command,
  ];
}

const read = (file: string) => fs.readFileSync(file, 'utf8').trim();
function onlyChild(pid: number) {
  const child = read(`/proc/${pid}/task/${pid}/children`);
  assert.match(child, /^[1-9][0-9]*$/);
  return Number(child);
}

// The trusted parent sees host PIDs. setpriv execs bwrap in place; bwrap
// reports the namespace init (not Node) via its separate, non-child channel.
function verifyLive(pid: number, row: Record<string, number>) {
  const init = row['child-pid'];
  assert.ok(Number.isSafeInteger(init) && init > 1 && onlyChild(pid) === init);
  for (const name of ['mnt', 'net', 'pid', 'ipc', 'uts']) {
    const id = row[`${name}-namespace`];
    assert.ok(
      Number.isSafeInteger(id) && id > 0 && id !== fs.statSync(`/proc/self/ns/${name}`).ino,
    );
  }
  const node = onlyChild(init);
  const base = `/proc/${node}`;
  assert.equal(fs.readFileSync(`${base}/cmdline`, 'utf8'), `${command.join('\0')}\0`);
  const status = read(`${base}/status`);
  assert.match(status, /^Name:[ \t]+MainThread$/m);
  assert.match(status, /^Uid:(?:[ \t]+65534){4}$/m);
  assert.match(status, /^Gid:(?:[ \t]+65534){4}$/m);
  assert.match(status, /^Groups:[ \t]*$/m);
  assert.match(status, /^CapEff:[ \t]+0+$/m);
  assert.match(status, /^NoNewPrivs:[ \t]+1$/m);
  const pids = status
    .match(/^NSpid:[ \t]+([0-9 \t]+)$/m)?.[1]
    .trim()
    .split(/\s+/)
    .map(Number);
  assert.ok(pids && pids.length >= 2 && pids[0] === node && pids[pids.length - 1] > 1);
  assert.deepEqual(read(`${base}/uid_map`).split(/\s+/).map(Number), [65534, 65534, 1]);
  assert.match(read(`${base}/net/route`), /^Iface[ \t]+Destination[ \t]+Gateway[^\n]*$/);
  assert.equal(onlyChild(init), node);
  return init;
}

/** Return a single framed report for launcherSummary's separate schema check.
 * Never propagate child text, system errors, or failed assertions to task logs. */
export async function isolatedCheck(
  app: string,
  node: string,
  browserCache: string,
  progress?: Progress,
): Promise<string> {
  try {
    const args = invocation(app, node, browserCache, progress);
    progress?.('isolation-ready');
    const child = childProcess.spawn('/usr/bin/setpriv', args, {
      cwd: '/',
      env: emptyEnvironment(),
      detached: true,
      stdio: ['pipe', 'pipe', 'ignore', 'pipe'],
    });
    const control = child.stdio[3];
    const closed = Promise.withResolvers<number | null>();
    child.once('close', (code, signal) => closed.resolve(signal ? null : code));
    let failed = false;
    let init: number | undefined;
    let output = Buffer.alloc(0);
    let status = Buffer.alloc(0);
    let grace: NodeJS.Timeout | undefined;
    function stop() {
      if (failed) return;
      failed = true;
      // The detached group includes bwrap and its PID-namespace init. Killing
      // init also retires descendants which created sessions of their own.
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          /* still require closure */
        }
      }
      grace = setTimeout(() => {
        child.stdin?.destroy();
        child.stdout?.destroy();
        control?.destroy();
        child.unref();
        closed.resolve(null);
      }, 5000);
    }
    const deadline = setTimeout(stop, 720000);
    const handshake = setTimeout(stop, 30000);
    function capture(fromStatus: boolean, chunk: Buffer) {
      if (failed) return;
      try {
        if (fromStatus) {
          assert.ok(status.length + chunk.length <= 4096);
          status = Buffer.concat([status, chunk]);
        } else {
          assert.ok(output.length + chunk.length <= 65536 + ready.length);
          output = Buffer.concat([output, chunk]);
        }
        if (init) return;
        assert.ok(ready.subarray(0, output.length).equals(output));
        if (output.length !== ready.length || !status.includes(10)) return;
        assert.ok(child.pid && status.indexOf(10) === status.length - 1);
        progress?.('isolation-identity');
        init = verifyLive(child.pid, JSON.parse(status.toString('utf8')));
        clearTimeout(handshake);
        assert.ok(child.stdin);
        progress?.('isolation-check');
        child.stdin.end('Y');
      } catch {
        stop();
      }
    }
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    try {
      child.on('error', stop);
      child.stdin?.on('error', stop);
      child.stdout?.on('error', stop).on('data', (chunk: Buffer) => capture(false, chunk));
      control?.on('error', stop).on('data', (chunk: Buffer) => capture(true, chunk));
      if (!child.stdin || !child.stdout || !control) stop();
      const code = await closed.promise;
      assert.ok(!failed && init && (code === 0 || code === 1 || code === 2));
      // Bubblewrap's monitor can return on the application exit event before
      // namespace init is reaped. Require actual removal, not just monitor exit.
      progress?.('isolation-retirement');
      for (let poll = 0; fs.lstatSync(`/proc/${init}`, { throwIfNoEntry: false }); poll++) {
        assert.ok(!failed);
        if (poll === 100) {
          if (/^State:\s+Z\b/m.test(read(`/proc/${init}/status`))) progress?.('isolation-unreaped');
          throw Error('namespace init still present');
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
      }
      assert.ok(!failed);
      progress?.('isolation-exit');
      const rows = status.toString('utf8').trimEnd().split('\n');
      assert.equal(rows.length, 2);
      progress?.('isolation-exit-code');
      assert.deepEqual(JSON.parse(rows[1]), { 'exit-code': code });
      progress?.('isolation-report');
      const text = output.subarray(ready.length, -1).toString('utf8');
      const result = JSON.parse(text);
      assert.ok(result && typeof result === 'object' && !Array.isArray(result));
      assert.ok(output.subarray(ready.length).equals(Buffer.from(`${JSON.stringify(result)}\n`)));
      if (code === 0) assert.ok(!Object.hasOwn(result, 'status'));
      else assert.equal(result.status, code);
      return text;
    } finally {
      clearTimeout(deadline);
      clearTimeout(handshake);
      clearTimeout(grace);
      process.off('SIGTERM', stop);
      process.off('SIGINT', stop);
    }
  } catch {
    throw Error('CI isolation failed');
  }
}
