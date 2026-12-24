import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  chownSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import { checkedResults, tools, verifyFailure } from './ci-summary.ts';
import { digest, fingerprint } from './evidence.ts';
import { buildInput, inputs, publicInput, setupInputs, sourceEntries } from './prepare.ts';

const generated = new Set(['.git', '.tools', '.cache-npm', 'node_modules', '.turbo']);
const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

/** Recompute public fingerprints for the protected reader. Never use a checkout as its own approval. */
export function inventoryForCi(root: string) {
  const files: [string, string][] = [];
  function walk(dir: string) {
    for (const name of readdirSync(join(root, dir))) {
      const path = dir ? `${dir}/${name}` : name;
      const file = join(root, path);
      const st = lstatSync(file);
      if (generated.has(path)) {
        assert.ok(st.isDirectory());
        continue;
      }
      assert.ok(path === '.gitignore' || /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name));
      assert.ok(!/^(credentials?|secrets?|tokens?)(\.|$)/i.test(name));
      if (st.isDirectory()) {
        assert.ok(['ops', 'src', 'scripts', 'tests', 'agent'].includes(path.split('/')[0]));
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
  for (const path of ['/proc', '/home', '/run', '/etc/resolv.conf']) assert.ok(!existsSync(path));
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

/** Use the already pinned launcher Node and the separate, frozen bootstrap cache. */
export async function checkInstall(app: string, root: string, expected: string) {
  const { invoke } = await import('./check.ts');
  const npm = join(root, '.tools/bin/npm');
  const run = async (args: string[]) => {
    if (args[0] === npm)
      args.push('--userconfig=/dev/null', `--globalconfig=${join(root, '.tools/empty-npmrc')}`);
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
}

// Only fixed launcher stages reach the public log. No exception, child output or
// dependency exit status is eligible as a verification summary.
const dependencyStages = new Map([
  [40, 'package-index'],
  [41, 'bubblewrap'],
  [42, 'system-inspection'],
  [43, 'system-install'],
  [44, 'browser-cache'],
  [45, 'browser-download'],
  [46, 'browser-integrity'],
  [47, 'cache-cleanup'],
]);
export function dependencyStage(code: number | null) {
  return dependencyStages.get(code ?? -1) ?? 'dependencies';
}

let stage = 'platform';
async function launch() {
  const root = process.cwd();
  assert.equal(process.platform, 'linux');
  assert.equal(process.arch, 'x64');
  assert.equal(process.getuid?.(), 0);
  assert.equal(process.execPath, join(root, '.tools/bin/node'));
  assert.equal(process.versions.node, tools.node);
  assert.equal(realpathSync(import.meta.dirname), join(root, 'scripts/baseline'));
  stage = 'inventory';
  const before = inventoryForCi(root);
  const scratch = mkdtempSync('/tmp/turas-check-');
  let line: string;
  try {
    const app = join(scratch, 'app');
    const node = join(scratch, 'node');
    const cache = join(scratch, 'browser');
    stage = 'staging';
    stageApplication(root, app, before);
    stage = 'offline-install';
    const { invoke } = await import('./check.ts');
    await checkInstall(app, root, before.input);
    stage = 'dependencies';
    const dependencies = await invoke(
      root,
      ['scripts/baseline/ci-dependencies.sh', cache],
      840000,
      '/bin/bash',
    );
    stage = dependencyStage(dependencies.code);
    assert.equal(dependencies.code, 0);
    stage = 'permissions';
    stageRuntime(process.execPath, node);
    // Only disposable copies are made traversable to the unprivileged launcher.
    const permissions = await invoke(
      root,
      ['-R', 'a+rX,go-w', app, cache, node],
      30000,
      '/bin/chmod',
    );
    assert.equal(permissions.code, 0);
    chmodSync(scratch, 0o711);
    const passwd = join(scratch, 'passwd');
    writeFileSync(passwd, 'nobody:x:65534:65534:nobody:/tmp:/bin/sh\n', { flag: 'wx' });
    chmodSync(passwd, 0o644);
    mkdirSync(join(app, '.next'));
    chmodSync(join(app, '.next'), 0o755);
    const generatedTypes = join(app, 'next-env.d.ts');
    writeFileSync(generatedTypes, '', { flag: 'wx', mode: 0o600 });
    chownSync(generatedTypes, 65534, 65534);
    stage = 'isolation';
    const { isolatedCheck } = await import('./ci-isolation.ts');
    const result = await isolatedCheck(app, node, cache, (phase) => {
      stage = phase;
    });
    stage = 'input-integrity';
    assert.equal(digest(sourceEntries(app, true)), before.input);
    assert.deepEqual(inventoryForCi(root), before);
    stage = 'summary';
    line = launcherSummary(result, before.projection, before.controls, before.suites);
    process.exitCode = JSON.parse(result).status ?? 0;
  } finally {
    const previous = stage;
    stage = 'scratch-cleanup';
    rmSync(scratch, { recursive: true, force: true });
    assert.ok(!existsSync(scratch));
    stage = previous;
  }
  console.log(line);
}

if (import.meta.main) {
  const inner = process.argv[2] === '--child';
  try {
    if (inner) await child();
    else await launch();
  } catch {
    if (!inner) console.log(`verification unavailable: ${stage}`);
    process.exitCode = 2;
  }
}
