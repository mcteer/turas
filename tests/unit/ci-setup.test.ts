import assert from 'node:assert/strict';
import {
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  checkInstall,
  inventoryForCi,
  npmTreeDigest,
  stageApplication,
  stageVerifiedNpm,
} from '../../scripts/baseline/ci-setup.ts';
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
    'scripts/baseline/ci-request.ts',
    'scripts/baseline/check.ts',
    'scripts/baseline/ci-browser.ts',
    'scripts/baseline/deepsec-info.md',
    'scripts/baseline/ci-webkit.ts',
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

test('generated npm is copied and checked before it can run', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'npm-tool-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, '.tools/bin');
  const npm = join(root, '.tools/lib/node_modules/npm');
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(npm, 'bin'), { recursive: true });
  const entry = join(npm, 'bin/npm-cli.js');
  writeFileSync(entry, 'synthetic unreviewed tool');
  symlinkSync('../lib/node_modules/npm/bin/npm-cli.js', join(bin, 'npm'));
  assert.throws(() => stageVerifiedNpm(root, join(root, 'isolated')));
  assert.match(npmTreeDigest(npm), /^[a-f0-9]{64}$/);
  symlinkSync(entry, join(npm, 'alias.js'));
  assert.throws(() => npmTreeDigest(npm));
});

test('native staging separates public controls, generated bootstrap state and immutable app', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'native-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'checkout');
  const app = join(base, 'app');
  checkout(root, ['node_modules/generated']);
  for (const file of ['scripts/baseline/ci-browser.ts', 'scripts/baseline/ci-webkit.ts']) {
    rmSync(join(root, file));
    assert.throws(() => inventoryForCi(root));
    writeFileSync(join(root, file), file);
  }
  const before = inventoryForCi(root);
  for (const path of [
    'scripts/baseline/deepsec-info.md',
    'scripts/baseline/ci-bootstrap.sh',
    'scripts/baseline/ci-dependencies.sh',
  ])
    assert.ok(
      before.application.some(([name]) => name === path),
      path,
    );
  rmSync(join(root, 'scripts/baseline/deepsec-info.md'));
  assert.throws(() => inventoryForCi(root));
  writeFileSync(join(root, 'scripts/baseline/deepsec-info.md'), 'scripts/baseline/deepsec-info.md');
  rmSync(join(root, 'node_modules'), { recursive: true });
  assert.deepEqual(inventoryForCi(root), before);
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

test('only the exact Dependabot control enters native fingerprints, never the application', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'controls-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'checkout');
  const github = join(root, '.github');
  const config = join(github, 'dependabot.yml');
  checkout(root, []);
  const inspect = () => inventoryForCi(root);
  const before = inspect();
  const app = join(base, 'app');
  stageApplication(root, app, before);
  assert.equal(lstatSync(join(app, '.github'), { throwIfNoEntry: false }), undefined);
  writeFileSync(config, 'version: 2\n');
  const after = inspect();
  assert.notEqual(after.projection, before.projection);
  assert.notEqual(after.controls, before.controls);
  assert.equal(after.input, before.input);
  assert.deepEqual(after.application, before.application);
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

test('staged install uses only the frozen offline cache and pinned Turbo', async (t) => {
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
  const turbo = join(app, 'node_modules/turbo/bin/turbo');
  mkdirSync(join(turbo, '..'), { recursive: true });
  writeFileSync(turbo, `console.log('2.11.17')`);
  await checkInstall(app, root, expected, npm);
  writeFileSync(turbo, `console.log('other')`);
  await assert.rejects(checkInstall(app, root, expected, npm));
  writeFileSync(npm, `console.log('11.21.3');process.exitCode=1`);
  await assert.rejects(checkInstall(app, root, expected, npm));
});

for (const missing of [
  'scripts/baseline/ci-request.ts',
  'scripts/baseline/ci-bootstrap.sh',
  'vercel.json',
]) {
  test(`native checks reject a missing ${missing}`, (t) => {
    const root = mkdtempSync(join(tmpdir(), 'native-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    checkout(root, []);
    rmSync(join(root, missing));
    assert.throws(() => inventoryForCi(root));
  });
}

test('only the ten reviewed public research SQL files are operator inputs', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'public-research-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  checkout(root, []);
  const before = inventoryForCi(root);
  mkdirSync(join(root, 'ops/public-research'));
  for (const name of [
    'schema',
    'lifecycle',
    'vectors',
    'patterns',
    'history',
    'profiles',
    'excerpts',
    'workspace',
    'continuity',
    'guidance',
  ]) {
    writeFileSync(join(root, 'ops/public-research', name + '.sql'), name);
  }
  const withSql = inventoryForCi(root);
  assert.notEqual(withSql.controls, before.controls);
  assert.equal(withSql.input, before.input);
  writeFileSync(join(root, 'ops/public-research/other.sql'), 'unapproved');
  assert.throws(() => inventoryForCi(root));
});
