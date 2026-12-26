import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { emptyEnvironment } from './command.ts';

const command = ['/runtime/bin/node', '/app/scripts/baseline/ci-setup.ts', '--child'];
const root = '/opt/turas-guest';
const outputDir = `${root}/output`;
const ready = Buffer.from('ready\n');

// Labels come only from this closed inventory, never from a path or exception.
type Mount = 'root' | 'app' | 'browser' | 'next' | 'node' | 'passwd' | 'declaration' | 'output';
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

// The launcher authenticates staged bytes. Pin the objects and verify the live
// binds against those objects before granting permission to run any checks.
function invocation(app: string, node: string, browser: string, progress?: Progress) {
  progress?.('isolation-paths');
  assert.deepEqual([app, node, browser], [`${root}/app`, `${root}/node`, `${root}/browser`]);
  // Retained outside staging until guest destruction, including on failure.
  fs.mkdirSync('/run/turas-003-isolated-check', { mode: 0o700 });
  assert.ok(quiet());
  const passwd = `${root}/passwd`;
  const declaration = `${app}/next-env.d.ts`;
  const next = `${app}/.next`;
  const paths = { root, app, browser, next, node, passwd, declaration, output: outputDir };
  // Validate the parent before creating anything below it.
  const pinned = new Map<string, fs.Stats>();
  for (const name of Object.keys(paths) as Mount[]) {
    const path = paths[name];
    if (name === 'output') {
      fs.mkdirSync(path, { mode: 0o700 });
      fs.chownSync(path, 65534, 65534);
    }
    progress?.(`isolation-${name}-stat`);
    const st = fs.lstatSync(path);
    progress?.(`isolation-${name}-canonical`);
    assert.equal(fs.realpathSync(path), path);
    progress?.(`isolation-${name}-owner`);
    const owner = name === 'output' || name === 'declaration' ? 65534 : 0;
    assert.ok(st.uid === owner && st.gid === owner);
    progress?.(`isolation-${name}-mode`);
    assert.equal(st.mode & 0o7022, 0);
    if (owner) assert.equal(st.mode & 0o777, name === 'output' ? 0o700 : 0o600);
    progress?.(`isolation-${name}-kind`);
    if ([node, passwd, declaration].includes(path)) assert.ok(st.isFile() && st.nlink === 1);
    else assert.ok(st.isDirectory());
    pinned.set(path, st);
  }
  // Creating output changes the scratch directory's ctime, not its identity.
  function recheck() {
    for (const [path, original] of pinned) {
      const now = fs.lstatSync(path);
      sameObject(now, original);
      assert.deepEqual([now.mode, now.uid, now.gid], [original.mode, original.uid, original.gid]);
      if (path !== root && original.uid === 0) assert.equal(now.ctimeMs, original.ctimeMs);
      if (original.isFile()) assert.equal(now.nlink, 1);
    }
  }
  progress?.('isolation-declaration-size');
  assert.equal(fs.lstatSync(declaration).size, 0);
  progress?.('isolation-next-empty');
  assert.equal(fs.readdirSync(next).length, 0);
  progress?.('isolation-passwd-content');
  assert.equal(fs.readFileSync(passwd, 'utf8'), 'nobody:x:65534:65534:nobody:/tmp:/bin/sh\n');

  // Ubuntu 26.04: create procfs inside the fresh PID namespace. Never bind
  // guest /proc. Pass only fixed arguments across the privileged shell.
  const args = [
    '-s',
    '--',
    '/usr/bin/timeout',
    '--foreground',
    '-s',
    'KILL',
    '720',
    '/usr/bin/unshare',
    '--mount',
    '--pid',
    '--fork',
    '--kill-child',
    '--net',
    '--mount-proc',
    '--ipc',
    '--uts',
    '/bin/bash',
    '-euc',
    `PATH=/usr/sbin:/usr/bin:/sbin:/bin
ip link set lo up
mount -t proc -o ro,nosuid,nodev,noexec,subset=pid,hidepid=2 proc /mnt
exec "$@"`,
    'isolate',
    '/usr/bin/setpriv',
    '--reuid=65534',
    '--regid=65534',
    '--clear-groups',
    '--bounding-set=-all',
    '--no-new-privs',
    '/usr/bin/bwrap',
    '--unshare-user',
    '--disable-userns',
    '--cap-drop',
    'ALL',
    '--die-with-parent',
    '--new-session',
    '--json-status-fd',
    '3',
    '--clearenv',
    '--ro-bind',
    '/usr',
    '/usr',
    '--symlink',
    'usr/bin',
    '/bin',
    '--symlink',
    'usr/lib',
    '/lib',
    '--symlink',
    'usr/lib64',
    '/lib64',
    '--ro-bind',
    '/mnt',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/dev/shm',
    '--tmpfs',
    '/tmp',
    ...['/etc/fonts', '/etc/ld.so.cache', '/etc/ssl/openssl.cnf'].flatMap((path) => [
      '--ro-bind',
      path,
      path,
    ]),
    '--ro-bind',
    passwd,
    '/etc/passwd',
    '--ro-bind',
    node,
    command[0],
    '--ro-bind',
    browser,
    '/tmp/.cache/ms-playwright',
    '--ro-bind',
    app,
    '/app',
    '--bind',
    outputDir,
    '/app/.next',
    '--bind',
    declaration,
    '/app/next-env.d.ts',
    '--remount-ro',
    '/',
    '--chdir',
    '/app',
    '--',
    ...command,
  ];
  return { args, recheck };
}

function sameObject(actual: fs.Stats, expected: fs.Stats) {
  assert.equal(actual.dev, expected.dev);
  assert.equal(actual.ino, expected.ino);
}

const read = (file: string) => fs.readFileSync(file, 'utf8').trim();
function onlyChild(pid: number) {
  const child = read(`/proc/${pid}/task/${pid}/children`);
  assert.match(child, /^[1-9][0-9]*$/);
  return Number(child);
}

// The qualified guest is single-use. Check for survivors even if the child
// fails before its handshake or is interrupted before we learn its PID.
function quiet() {
  for (const pid of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    const base = `/proc/${pid}`;
    try {
      const status = read(`${base}/status`);
      if (/^Name:\s+(unshare|tini|bwrap)$/m.test(status) || /^Uid:\s+65534\b/m.test(status))
        return false;
      assert.match(status, /^Uid:[ \t]+\d+/m);
    } catch {
      if (fs.lstatSync(base, { throwIfNoEntry: false })) throw Error('unreadable live process');
    }
  }
  return true;
}

function verifyMounts(base: string) {
  const rows = read(`${base}/mountinfo`)
    .split('\n')
    .map((line) => line.split(' '));
  const observed = new Set<string>();
  function mount(path: string, access: 'ro' | 'rw') {
    observed.add(path);
    const matches = rows.filter((row) => row[4] === path);
    assert.equal(matches.length, 1);
    assert.equal(matches[0][5].split(',')[0], access);
    return matches[0];
  }
  const proc = mount('/proc', 'ro');
  assert.equal(proc.at(-3), 'proc');
  for (const option of ['nosuid', 'nodev', 'noexec'])
    assert.ok(proc[5].split(',').includes(option));
  const flags = proc.at(-1)?.split(',');
  assert.ok(
    flags?.includes('subset=pid') &&
      (flags.includes('hidepid=invisible') || flags.includes('hidepid=2')),
  );
  mount('/', 'ro');
  for (const path of ['/usr', '/etc/fonts', '/etc/ld.so.cache', '/etc/ssl/openssl.cnf'])
    mount(path, 'ro');
  for (const tmp of ['/tmp', '/dev/shm']) assert.equal(mount(tmp, 'rw').at(-3), 'tmpfs');
  for (const [target, source, access] of [
    ['/app', `${root}/app`, 'ro'],
    ['/tmp/.cache/ms-playwright', `${root}/browser`, 'ro'],
    [command[0], `${root}/node`, 'ro'],
    ['/etc/passwd', `${root}/passwd`, 'ro'],
    ['/app/.next', outputDir, 'rw'],
    ['/app/next-env.d.ts', `${root}/app/next-env.d.ts`, 'rw'],
  ] as const) {
    mount(target, access);
    sameObject(fs.statSync(`${base}/root${target}`), fs.lstatSync(source));
  }
  // An extra nested mount could shadow approved bytes or expose guest sockets
  // even when its parent is read-only. Only bwrap's minimal --dev remains,
  // plus the provider-injected proxy CA certificate: read-only public key
  // material that neither shadows approved bytes nor exposes guest sockets.
  for (const row of rows) {
    if (observed.has(row[4])) continue;
    if (row[4] === '/usr/local/share/ca-certificates/vercel-proxy-ca.crt') {
      assert.equal(row[5].split(',')[0], 'ro');
      continue;
    }
    assert.match(row[4], /^\/dev(?:\/(?:pts|null|full|random|urandom|zero|tty))?$/);
  }
}

// The guest sees Tini -> timeout -> unshare -> bwrap (namespace PID 1)
// -> Node. bwrap's control pipe reports Node's *inner* PID, not its guest PID.
function verifyLive(pid: number, row: Record<string, number>) {
  let node = pid;
  for (const name of ['tini', 'timeout', 'unshare', 'bwrap']) {
    assert.equal(read(`/proc/${node}/comm`), name);
    if (name === 'bwrap')
      assert.match(read(`/proc/${node}/status`), new RegExp(`^NSpid:[ \\t]+${node}[ \\t]+1$`, 'm'));
    node = onlyChild(node);
  }
  const base = `/proc/${node}`;
  assert.equal(fs.readFileSync(`${base}/cmdline`, 'utf8'), `${command.join('\0')}\0`);
  sameObject(fs.statSync(`${base}/exe`), fs.lstatSync(`${root}/node`));
  const status = read(`${base}/status`);
  assert.match(status, /^Name:[ \t]+MainThread$/m);
  assert.match(status, /^Uid:(?:[ \t]+65534){4}$/m);
  assert.match(status, /^Gid:(?:[ \t]+65534){4}$/m);
  assert.match(status, /^Groups:[ \t]*$/m);
  for (const cap of ['Inh', 'Prm', 'Eff', 'Bnd', 'Amb'])
    assert.match(status, new RegExp(`^Cap${cap}:[ \\t]+0+$`, 'm'));
  assert.match(status, /^NoNewPrivs:[ \t]+1$/m);
  const inner = row['child-pid'];
  assert.ok(Number.isSafeInteger(inner) && inner > 1);
  assert.match(status, new RegExp(`^NSpid:[ \\t]+${node}[ \\t]+${inner}$`, 'm'));
  for (const map of ['uid_map', 'gid_map'])
    assert.deepEqual(read(`${base}/${map}`).split(/\s+/).map(Number), [65534, 65534, 1]);
  for (const name of ['mnt', 'net', 'pid', 'ipc', 'uts', 'user']) {
    const id = fs.statSync(`${base}/ns/${name}`).ino;
    assert.ok(
      Number.isSafeInteger(id) && id > 0 && id !== fs.statSync(`/proc/self/ns/${name}`).ino,
    );
    // --disable-userns adds a second user namespace after bwrap emits status.
    const reported = row[`${name}-namespace`];
    if (name !== 'user' && reported !== undefined) assert.equal(reported, id);
  }
  assert.match(read(`${base}/net/route`), /^Iface[ \t]+Destination[ \t]+Gateway[^\n]*$/);
  verifyMounts(base);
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
    const { args, recheck } = invocation(app, node, browserCache, progress);
    progress?.('isolation-ready');
    const child = childProcess.spawn('/usr/bin/tini', args, {
      cwd: '/',
      env: emptyEnvironment(),
      detached: true,
      stdio: ['pipe', 'pipe', 'ignore', 'pipe'],
    });
    const control = child.stdio[3];
    const closed = Promise.withResolvers<number | null>();
    child.once('close', (code, signal) => closed.resolve(signal ? null : code));
    let failed = false;
    let released = false;
    let output = Buffer.alloc(0);
    let status = Buffer.alloc(0);
    let grace: NodeJS.Timeout | undefined;
    function stop() {
      if (failed) return;
      failed = true;
      // Tini forwards ALRM to GNU timeout, expiring only the live unshare
      // process. --kill-child retires the namespace; Tini stays to reap it.
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try {
          process.kill(child.pid, 'SIGALRM');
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
        if (released) return;
        assert.ok(ready.subarray(0, output.length).equals(output));
        if (output.length !== ready.length || !status.includes(10)) return;
        assert.ok(child.pid && status.indexOf(10) === status.length - 1);
        progress?.('isolation-identity');
        verifyLive(child.pid, JSON.parse(status.toString('utf8')));
        recheck();
        clearTimeout(handshake);
        assert.ok(child.stdin);
        progress?.('isolation-check');
        assert.ok(!failed);
        released = true;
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
      progress?.('isolation-retirement');
      for (let poll = 0; !quiet(); poll++) {
        if (poll === 20) {
          progress?.('isolation-unreaped');
          throw Error('namespace still present');
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
      }
      assert.ok(!failed && released && (code === 0 || code === 1 || code === 2));
      recheck();
      progress?.('isolation-exit');
      const rows = status.toString('utf8').split('\n');
      assert.ok(rows.length === 3 && rows[2] === '');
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
