import assert from 'node:assert/strict';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  checkInstall,
  dependencyStage,
  inventoryForCi,
  launcherSummary,
  stageApplication,
  stageRuntime,
} from '../../scripts/baseline/ci-setup.ts';
import { tools, verifySummary } from '../../scripts/baseline/ci-summary.ts';
import { inputs } from '../../scripts/baseline/prepare.ts';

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
  for (const path of [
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
    'node_modules/generated',
  ]) {
    const file = join(root, path);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, path);
  }
  // The parent must reject an incomplete control tree before any install.
  assert.throws(() => inventoryForCi(root));
  writeFileSync(join(root, 'scripts/baseline/ci-isolation.ts'), 'supervisor');
  const before = inventoryForCi(root);
  stageApplication(root, app, before);
  assert.equal(inputs(app), before.input);
  writeFileSync(join(root, 'vercel.json'), 'changed');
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
  mkdirSync(join(root, '.tools/bin'), { recursive: true });
  const npm = join(root, '.tools/bin/npm');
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
    assert.deepEqual(args.splice(-2), ['--userconfig=/dev/null', ${JSON.stringify(`--globalconfig=${join(root, '.tools/empty-npmrc')}`)}]);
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
        browsers: [{ name: 'webkit', browserVersion: '27.2', revision }],
      }),
    );
  set('2413');
  await checkInstall(app, root, expected);
  set('2412');
  await assert.rejects(checkInstall(app, root, expected));
  writeFileSync(npm, `console.log('11.21.3');process.exitCode=1`);
  set('2413');
  await assert.rejects(checkInstall(app, root, expected));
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
  assert.equal(dependencyStage(45), 'browser-download');
  assert.equal(dependencyStage(46), 'browser-integrity');
  for (const code of [null, -1, 0, 1, 124, 255])
    assert.equal(dependencyStage(code), 'dependencies');
  const report = { step: 'build', status: 1, exit: 7 };
  const run = (data: object) =>
    launcherSummary(JSON.stringify(data), 'a'.repeat(64), 'b'.repeat(64), ['suite']);
  assert.deepEqual(JSON.parse(run(report).slice(12)).failure, report);
  assert.throws(() => run({ ...report, status: 2 }));
  assert.throws(() => run({ ...report, status: 2, step: 'typecheck', exit: 2 }));
  for (const patch of [{ step: 'private' }, { status: 0 }, { exit: -1 }, { raw: 'hidden' }])
    assert.throws(() => run({ ...report, ...patch }));
});
