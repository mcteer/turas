import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  browserIdentity,
  checkInstall,
  guestInventory,
  inventoryForCi,
  launcherSummary,
  stageApplication,
  stageRuntime,
} from '../../scripts/baseline/ci-setup.ts';
import { tools, verifySummary } from '../../scripts/baseline/ci-summary.ts';
import { inputs } from '../../scripts/baseline/prepare.ts';

function checkout(root: string, extra: string[]) {
  for (const path of [
    '.github/dependabot.yml',
    'package.json',
    'package-lock.json',
    'turbo.json',
    'scripts/baseline/ci-summary.ts',
    'next.config.ts',
    'tsconfig.json',
    'biome.json',
    'vercel.json',
    'scripts/baseline/ci-bootstrap.sh',
    'scripts/baseline/ci-dependencies.sh',
    'scripts/baseline/ci-setup.ts',
    'scripts/baseline/check.ts',
    'src/app/page.tsx',
    'tests/unit/page.test.ts',
    'ops/review/records.ts',
    ...extra,
  ]) {
    const file = join(root, path);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, path);
  }
}

test('native staging separates public controls, generated bootstrap state and immutable app', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'native-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const distribution = join(base, 'distribution');
  const runtime = join(base, 'node');
  writeFileSync(distribution, 'pinned runtime', { mode: 0o600 });
  stageRuntime(distribution, runtime);
  assert.equal(lstatSync(runtime).uid, process.getuid?.());
  assert.equal(lstatSync(runtime).mode & 0o7777, 0o755);
  assert.equal(readFileSync(runtime, 'utf8'), 'pinned runtime');
  assert.throws(() => stageRuntime(distribution, runtime));
  const root = join(base, 'checkout');
  const app = join(base, 'app');
  checkout(root, ['node_modules/generated']);
  // The parent must reject an incomplete control tree before any install.
  assert.throws(() => inventoryForCi(root));
  writeFileSync(join(root, 'scripts/baseline/ci-isolation.ts'), 'supervisor');
  assert.throws(() => inventoryForCi(root));
  writeFileSync(join(root, 'scripts/baseline/ci-request.ts'), 'request');
  const before = inventoryForCi(root);
  const guest = () => guestInventory(root, before.projection, before.controls);
  assert.throws(guest);
  rmSync(join(root, 'node_modules'), { recursive: true });
  assert.deepEqual(guest(), before);
  assert.throws(() => guestInventory(root, 'a'.repeat(64), before.controls));
  assert.throws(() => guestInventory(root, before.projection, 'a'.repeat(64)));
  stageApplication(root, app, before);
  assert.equal(inputs(app), before.input);
  writeFileSync(join(root, 'vercel.json'), 'changed');
  assert.throws(guest);
  const after = inventoryForCi(root);
  assert.notEqual(after.controls, before.controls);
  assert.notEqual(after.projection, before.projection);
  assert.equal(after.input, before.input);
  writeFileSync(join(root, 'src/app/page.tsx'), 'different');
  assert.throws(() => stageApplication(root, join(base, 'next'), after));
  symlinkSync('page.tsx', join(root, 'src/app/alias.tsx'));
  assert.throws(() => inventoryForCi(root));
  rmSync(join(root, 'src/app/alias.tsx'));
  writeFileSync(join(root, '.env'), 'synthetic');
  assert.throws(() => inventoryForCi(root));
});

test('only the exact Dependabot control enters native and guest fingerprints, never the application', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'controls-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'checkout');
  const github = join(root, '.github');
  const config = join(github, 'dependabot.yml');
  checkout(root, ['scripts/baseline/ci-isolation.ts', 'scripts/baseline/ci-request.ts']);
  const inspect = () => inventoryForCi(root);
  const before = inspect();
  const guest = () => guestInventory(root, before.projection, before.controls);
  assert.deepEqual(guest(), before);
  const app = join(base, 'app');
  stageApplication(root, app, before);
  assert.equal(lstatSync(join(app, '.github'), { throwIfNoEntry: false }), undefined);
  writeFileSync(config, 'version: 2\n');
  const after = inspect();
  assert.notEqual(after.projection, before.projection);
  assert.notEqual(after.controls, before.controls);
  assert.equal(after.input, before.input);
  assert.deepEqual(after.application, before.application);
  assert.throws(guest);
  for (const sibling of ['dependabot.yaml', 'CODEOWNERS', 'workflows/check.yml']) {
    const file = join(github, sibling);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, 'unapproved');
    assert.throws(inspect, sibling);
    rmSync(file);
  }
  assert.throws(inspect, 'empty workflows directory');
  rmSync(join(github, 'workflows'), { recursive: true });
  const external = join(base, 'outside');
  renameSync(github, external);
  assert.throws(inspect, 'required Dependabot control');
  symlinkSync(external, github);
  assert.throws(inspect, 'linked parent');
  rmSync(github);
  mkdirSync(github);
  assert.throws(inspect, 'empty control directory');
  const target = join(external, 'dependabot.yml');
  for (const link of [symlinkSync, linkSync]) {
    link(target, config);
    assert.throws(inspect, 'linked control');
    rmSync(config);
  }
  mkdirSync(config);
  assert.throws(inspect, 'directory in place of file');
});

test('staged install uses only the frozen offline cache and pinned browser metadata', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'install-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = join(root, 'app');
  mkdirSync(app);
  for (const name of [
    'package.json',
    'package-lock.json',
    'next.config.ts',
    'biome.json',
    'tsconfig.json',
  ])
    writeFileSync(join(app, name), '{}');
  const expected = inputs(app);
  const npm = join(root, 'npm');
  const args = [
    'ci',
    '--offline',
    '--include=dev',
    '--cache',
    join(root, '.cache-npm'),
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
  ];
  writeFileSync(
    npm,
    `const assert = require('node:assert/strict');
    // Core Foundation may populate its encoding on macOS even after env -i.
    assert.deepEqual(Object.keys(process.env).filter(key => process.platform !== 'darwin' || key !== '__CF_USER_TEXT_ENCODING'), []);
    const args = process.argv.slice(2);
    assert.deepEqual(args.splice(-2), ['--userconfig=/dev/null', ${JSON.stringify(`--globalconfig=${join(root, 'empty-npmrc')}`)}]);
    if (args[0] === '--version') console.log('11.21.3');
    else assert.deepEqual(args, ${JSON.stringify(args)});`,
  );
  for (const name of ['playwright', 'playwright-core'])
    mkdirSync(join(app, 'node_modules', name), { recursive: true });
  writeFileSync(join(app, 'node_modules/playwright/cli.js'), `console.log('Version 1.66.1')`);
  const metadata = join(app, 'node_modules/playwright-core/browsers.json');
  const set = (revision: string) =>
    writeFileSync(
      metadata,
      JSON.stringify({
        browsers: [
          { name: 'webkit', browserVersion: '27.2', revision },
          { name: 'ffmpeg', revision: '1013' },
        ],
      }),
    );
  set('2413');
  await checkInstall(app, root, expected, npm);
  writeFileSync(metadata, readFileSync(metadata, 'utf8').replace('1013', '1012'));
  await assert.rejects(checkInstall(app, root, expected, npm));
  set('2412');
  await assert.rejects(checkInstall(app, root, expected, npm));
  writeFileSync(npm, `console.log('11.21.3');process.exitCode=1`);
  set('2413');
  await assert.rejects(checkInstall(app, root, expected, npm));
});

test('trusted launcher owns one summary; no extra output, changed build or skipped checks', () => {
  const build = 'a'.repeat(64);
  const steps = ['lint', 'typecheck', 'test', 'security', 'build', 'smoke'].map((name) => ({
    name,
    exit: 0,
  }));
  const suites = [
    { id: 'tests/unit/check.test.ts', passed: 1, failed: 0, skipped: 0, todo: 0, cancelled: 0 },
  ];
  const report = { steps, suites, build, smoke: build };
  const run = (text: string) =>
    launcherSummary(text, 'b'.repeat(64), 'c'.repeat(64), [suites[0].id]);
  const line = run(JSON.stringify(report));
  assert.ok(line.startsWith('TURAS_CI_V2 '));
  assert.equal(line.split('\n').length, 1);
  const record = JSON.parse(line.slice(12));
  const pins = {
    projection: 'b'.repeat(64),
    controls: 'c'.repeat(64),
    tools,
    suites: { 'tests/unit/check.test.ts': 1 },
  };
  assert.equal(record.cleanup, true);
  assert.deepEqual(verifySummary(record, pins), record);
  for (const count of [0, 2]) {
    assert.throws(() =>
      verifySummary(record, { ...pins, suites: { 'tests/unit/check.test.ts': count } }),
    );
  }
  assert.throws(() => verifySummary({ ...record, private: true }, pins));
  assert.throws(() =>
    launcherSummary(
      JSON.stringify({ ...report, suites: [{ ...suites[0], id: 'private' }] }),
      'b'.repeat(64),
      'c'.repeat(64),
      ['private'],
    ),
  );
  for (const bad of [
    { steps: steps.slice(1) },
    { smoke: 'd'.repeat(64) },
    { suites: [] },
    { suites: [{ ...suites[0], skipped: 1 }] },
    { suites: [...suites, ...suites] },
    { private: 'hidden' },
  ])
    assert.throws(() => run(JSON.stringify({ ...report, ...bad })));
  assert.throws(() => run(`${line}\n${JSON.stringify(report)}`));
});

test('launcher retains a bounded failing step and never echoes diagnostics', () => {
  const report = { step: 'build', status: 1, exit: 7 };
  const run = (data: object) =>
    launcherSummary(JSON.stringify(data), 'a'.repeat(64), 'b'.repeat(64), ['suite']);
  assert.deepEqual(JSON.parse(run(report).slice(12)).failure, report);
  assert.throws(() => run({ ...report, status: 2 }));
  assert.throws(() => run({ ...report, status: 2, step: 'typecheck', exit: 2 }));
  for (const patch of [{ step: 'private' }, { status: 0 }, { exit: -1 }, { raw: 'hidden' }])
    assert.throws(() => run({ ...report, ...patch }));
});

test('managed browser matches GNU regular-file digest and seals contained aliases', (t) => {
  const cache = mkdtempSync(join(tmpdir(), 'browser-'));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const files = [
    'ffmpeg-1013/INSTALLATION_COMPLETE',
    'ffmpeg-1013/ffmpeg-linux',
    'webkit-2413/INSTALLATION_COMPLETE',
    'webkit-2413/pw_run.sh',
  ];
  for (const folder of ['ffmpeg-1013', 'webkit-2413']) mkdirSync(join(cache, folder));
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  const lines = files.map((name) => {
    const content = name.endsWith('COMPLETE') ? '' : 'binary';
    writeFileSync(join(cache, name), content, { mode: 0o755 });
    return `${sha(content)}  ${name}\n`;
  });
  const expected = sha(lines.join(''));
  const alias = join(cache, 'webkit-2413/lib.so');
  const initial = browserIdentity(cache, expected);
  symlinkSync('pw_run.sh', alias);
  assert.notEqual(browserIdentity(cache, expected), initial);
  for (const link of ['../ffmpeg-1013/ffmpeg-linux', '/bin/sh', 'missing']) {
    rmSync(alias);
    symlinkSync(link, alias);
    assert.throws(() => browserIdentity(cache, expected));
  }
  rmSync(alias);
  writeFileSync(join(cache, files[3]), 'different');
  assert.throws(() => browserIdentity(cache, expected));
  writeFileSync(join(cache, files[3]), 'binary');
  mkdirSync(join(cache, 'webkit-2413/empty'));
  assert.throws(() => browserIdentity(cache, expected));
});
