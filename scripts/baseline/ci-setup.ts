import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  chownSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import { checkedResults, tools, verifyFailure } from './ci-summary.ts';
import { digest, fingerprint } from './evidence.ts';
import {
  buildInput,
  dependabotControl,
  inputs,
  publicInput,
  setupInputs,
  sourceEntries,
} from './prepare.ts';

const generated = new Set(['.git', '.tools', '.cache-npm', 'node_modules', '.turbo']);
const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

/** Recompute public fingerprints for the protected reader. Never use a checkout as its own approval. */
export function inventoryForCi(root: string) {
  const files: [string, string][] = [];
  const controlDir = dirname(dependabotControl);
  function walk(dir: string) {
    for (const name of readdirSync(join(root, dir))) {
      const path = dir ? `${dir}/${name}` : name;
      // Only traverse this hidden directory for the one required control.
      if (dir === controlDir) assert.equal(path, dependabotControl);
      const file = join(root, path);
      const st = lstatSync(file);
      if (path === controlDir) {
        assert.ok(st.isDirectory());
        walk(path);
        continue;
      }
      if (generated.has(path)) {
        assert.ok(st.isDirectory());
        continue;
      }
      assert.ok(path === '.gitignore' || /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name));
      assert.ok(!/^(credentials?|secrets?|tokens?)(\.|$)/i.test(name));
      if (st.isDirectory()) {
        // docs/ is operator documentation mandated by the contract's own task
        // texts (release.md references docs/baseline/runbook.md); it is public,
        // read-only Markdown and never a source projection input.
        assert.ok(['ops', 'src', 'scripts', 'tests', 'agent', 'docs'].includes(path.split('/')[0]));
        walk(path);
      } else {
        assert.ok(st.isFile() && st.nlink === 1);
        assert.ok(publicInput(path));
        files.push([path, hash(file)]);
      }
    }
  }
  walk('');
  for (const name of [
    ...setupInputs,
    'turbo.json',
    'scripts/baseline/check.ts',
    'scripts/baseline/ci-isolation.ts',
    'scripts/baseline/ci-request.ts',
    'scripts/baseline/ci-summary.ts',
    'scripts/baseline/ci-setup.ts',
  ])
    assert.ok(files.some(([file]) => file === name));
  const application = files.filter(([file]) => buildInput(file));
  const suites = application
    .map(([file]) => file)
    .filter((file) => /^tests\/(unit|contract)\/[^/]+\.test\.ts$/.test(file));
  assert.ok(suites.length);
  return {
    projection: digest(files),
    controls: digest(files.filter(([file]) => !file.startsWith('src/'))),
    application,
    input: digest(application),
    suites,
  };
}

/** A guest receives an exact public export, never a warmed native checkout. */
export function guestInventory(root: string, projection: string, controls: string) {
  for (const name of generated)
    assert.equal(lstatSync(join(root, name), { throwIfNoEntry: false }), undefined);
  const approved = inventoryForCi(root);
  assert.equal(approved.projection, projection);
  assert.equal(approved.controls, controls);
  return approved;
}

/** Stage verified bytes without inheriting the distribution owner's UID (1000 on Linux).
 * The launcher owns the private directory and must also own the executable. */
export function stageRuntime(source: string, target: string) {
  const bytes = readFileSync(source);
  const expected = createHash('sha256').update(bytes).digest('hex');
  writeFileSync(target, bytes, { flag: 'wx', mode: 0o600 });
  assert.equal(hash(target), expected);
  chmodSync(target, 0o755);
}

export function stageApplication(
  root: string,
  app: string,
  approved: ReturnType<typeof inventoryForCi>,
) {
  mkdirSync(app);
  for (const [name] of approved.application) {
    const target = join(app, name);
    assert.ok(buildInput(name) && target.startsWith(`${app}/`) && !name.split('/').includes('..'));
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(root, name), target);
  }
  assert.equal(inputs(app), approved.input);
}

/** Rebuild a closed public record. Never pass child output through to provider logs. */
export function launcherSummary(
  text: string,
  projection: string,
  controls: string,
  expected: string[],
) {
  assert.ok(Buffer.byteLength(text) <= 65536 && fingerprint(projection) && fingerprint(controls));
  const report = JSON.parse(text);
  assert.equal(JSON.stringify(report), text);
  if (Object.hasOwn(report, 'status')) {
    const record = { version: 2, projection, controls, tools, failure: report, cleanup: true };
    verifyFailure(record, { projection, controls, tools });
    return `TURAS_CI_V2 ${JSON.stringify(record)}`;
  }
  const results = checkedResults(report, expected);
  const line = `TURAS_CI_V2 ${JSON.stringify({ version: 2, projection, controls, tools, ...results, cleanup: true })}`;
  assert.ok(Buffer.byteLength(line) < 65536);
  return line;
}

// Execute only the reviewed handshake until the parent verifies the live process.
async function child() {
  assert.equal(process.cwd(), '/app');
  assert.equal(process.execPath, '/runtime/bin/node');
  assert.equal(process.versions.node, tools.node);
  for (const id of [
    process.getuid?.(),
    process.getgid?.(),
    process.geteuid?.(),
    process.getegid?.(),
  ])
    assert.equal(id, 65534);
  assert.deepEqual(process.getgroups?.(), [65534]);
  assert.deepEqual(Object.keys(networkInterfaces()), ['lo']);
  assert.ok(readFileSync('/proc/self/stat', 'utf8').startsWith(`${process.pid} (`));
  const { rss } = process.memoryUsage();
  assert.ok(Number.isSafeInteger(rss) && rss > 0);
  for (const path of ['/proc/sys', '/proc/1/fd/1', '/home', '/run', '/etc/resolv.conf'])
    assert.ok(!existsSync(path));
  writeSync(1, 'ready\n');
  const ack = Buffer.alloc(1);
  assert.equal(readSync(0, ack, 0, 1, null), 1);
  assert.equal(ack.toString(), 'Y');
  const { runHostedCheck, HostedCheckError } = await import('./check.ts');
  try {
    const report = await runHostedCheck('/app');
    const bytes = Buffer.from(`${JSON.stringify(report)}\n`);
    assert.ok(bytes.length <= 65536);
    assert.equal(writeSync(1, bytes), bytes.length);
  } catch (error) {
    if (!(error instanceof HostedCheckError)) throw error;
    const { step, status, exit } = error;
    writeSync(1, `${JSON.stringify({ step, status, exit })}\n`);
    process.exitCode = status;
  }
}

/** Reinstall from the prepared, integrity-checked cache under provider deny-all. */
export async function checkInstall(app: string, root: string, expected: string, npm: string) {
  const { invoke } = await import('./check.ts');
  const run = async (args: string[]) => {
    if (args[0] === npm)
      args.push('--userconfig=/dev/null', `--globalconfig=${join(root, 'empty-npmrc')}`);
    const { code, output } = await invoke(app, args, 120_000, 'clean-node');
    assert.equal(code, 0);
    return output.trim();
  };
  assert.equal(await run([npm, '--version']), tools.npm);
  await run([
    npm,
    'ci',
    '--offline',
    '--include=dev',
    '--cache',
    join(root, '.cache-npm'),
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
  ]);
  assert.equal(digest(sourceEntries(app, true)), expected);
  assert.equal(
    await run(['node_modules/playwright/cli.js', '--version']),
    `Version ${tools.playwright}`,
  );
  const { browsers } = JSON.parse(
    readFileSync(join(app, 'node_modules/playwright-core/browsers.json'), 'utf8'),
  );
  const webkit = browsers.find((b: { name: string }) => b.name === 'webkit');
  assert.equal(`${webkit.browserVersion}-r${webkit.revision}`, tools.webkit);
  assert.equal(browsers.find((b: { name: string }) => b.name === 'ffmpeg').revision, '1013');
}

const scratch = '/opt/turas-guest';
const browserDirs = ['ffmpeg-1013', 'webkit-2413'];
// T044 measured GNU sha256sum of the sorted regular-file checksums on 26.04.
// Validate sibling aliases separately and bind their destinations across phases.
const browserPin = 'a479c43fc02b50f124b846dfa239f8d6380f66fac89da6cbcda8622b6421e92c';
export function browserIdentity(cache: string, expected: string) {
  assert.deepEqual(readdirSync(cache).sort(), browserDirs);
  const files: string[] = [];
  const aliases: string[][] = [];
  function inspect(name: string) {
    assert.ok(!/[\\\n\r]/.test(name));
    const file = join(cache, name);
    const stat = lstatSync(file);
    if (stat.isDirectory()) {
      const entries = readdirSync(file);
      assert.ok(entries.length);
      for (const child of entries) inspect(join(name, child));
    } else if (stat.isSymbolicLink()) {
      const link = readlinkSync(file);
      assert.match(link, /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
      assert.ok(lstatSync(join(dirname(file), link)).isFile());
      aliases.push([name, link]);
    } else {
      assert.ok(stat.isFile() && stat.nlink === 1);
      files.push(name);
    }
  }
  for (const name of browserDirs) {
    assert.ok(lstatSync(join(cache, name)).isDirectory());
    const marker = lstatSync(join(cache, name, 'INSTALLATION_COMPLETE'));
    assert.ok(marker.isFile() && marker.size === 0);
    inspect(name);
  }
  for (const name of ['webkit-2413/pw_run.sh', 'ffmpeg-1013/ffmpeg-linux']) {
    assert.ok(files.includes(name));
    accessSync(join(cache, name), constants.X_OK);
  }
  const checksum = createHash('sha256');
  files.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  for (const name of files) checksum.update(`${hash(join(cache, name))}  ${name}\n`);
  assert.equal(checksum.digest('hex'), expected);
  return createHash('sha256')
    .update(JSON.stringify([expected, aliases]))
    .digest('hex');
}

async function launch(mode: string, projection: string, controls: string, npm: string) {
  const root = '/opt/turas';
  assert.equal(process.cwd(), root);
  assert.equal(process.platform, 'linux');
  assert.equal(process.arch, 'x64');
  assert.equal(process.getuid?.(), 0);
  assert.equal(process.execPath, realpathSync('/usr/local/bin/node'));
  assert.ok(npm === '/usr/local/bin/npm' || npm === '/usr/bin/npm');
  assert.equal(process.versions.node, tools.node);
  assert.equal(realpathSync(import.meta.dirname), join(root, 'scripts/baseline'));
  assert.equal(realpathSync(scratch), scratch);
  const owner = lstatSync(scratch);
  assert.ok(owner.isDirectory() && owner.uid === 0 && (owner.mode & 0o7777) === 0o700);
  const before = guestInventory(root, projection, controls);
  if (mode === '--admit') return;
  const cache = join(scratch, 'browser');
  const seal = join(scratch, 'prepared');
  const identity = () =>
    JSON.stringify([
      projection,
      controls,
      realpathSync(npm),
      hash(npm),
      browserIdentity(cache, browserPin),
    ]);
  if (mode === '--seal') {
    mkdirSync(cache);
    for (const name of browserDirs) renameSync(join(scratch, 'download', name), join(cache, name));
    writeFileSync(seal, identity(), { flag: 'wx', mode: 0o400 });
    return;
  }
  assert.equal(mode, '--verify');
  assert.equal(readFileSync(seal, 'utf8'), identity());
  let line: string;
  try {
    const app = join(scratch, 'app');
    const node = join(scratch, 'node');
    stageApplication(root, app, before);
    await checkInstall(app, scratch, before.input, npm);
    assert.equal(
      hash(join(app, 'node_modules/@turbo/linux-64/bin/turbo')),
      '4b8e2e368429c536cf6f709e1a05ea83e5d8323994c7681a93dde55a3a89655c',
    );
    stageRuntime(process.execPath, node);
    const { invoke } = await import('./check.ts');
    const permissions = await invoke(
      root,
      ['-R', 'a+rX,go-w', app, cache, node],
      30000,
      '/bin/chmod',
    );
    assert.equal(permissions.code, 0);
    chmodSync(scratch, 0o711);
    writeFileSync(join(scratch, 'passwd'), 'nobody:x:65534:65534:nobody:/tmp:/bin/sh\n', {
      flag: 'wx',
      mode: 0o644,
    });
    mkdirSync(join(app, '.next'), { mode: 0o755 });
    const declaration = join(app, 'next-env.d.ts');
    writeFileSync(declaration, '', { flag: 'wx', mode: 0o600 });
    chownSync(declaration, 65534, 65534);
    const { isolatedCheck } = await import('./ci-isolation.ts');
    const result = await isolatedCheck(app, node, cache);
    assert.equal(digest(sourceEntries(app, true)), before.input);
    assert.deepEqual(guestInventory(root, projection, controls), before);
    line = launcherSummary(result, projection, controls, before.suites);
    process.exitCode = JSON.parse(result).status ?? 0;
  } finally {
    // The controller separately verifies guest retirement. Keep /run fences.
    rmSync(scratch, { recursive: true });
    assert.ok(!existsSync(scratch));
  }
  console.log(line);
}

if (import.meta.main) {
  try {
    const [mode, projection, controls, npm] = process.argv.slice(2);
    if (mode === '--child') {
      assert.equal(process.argv.length, 3);
      await child();
    } else {
      assert.equal(process.argv.length, 6);
      await launch(mode, projection, controls, npm);
    }
  } catch {
    // Missing summary is unavailable, never a diagnostic channel.
    process.exitCode = 2;
  }
}
