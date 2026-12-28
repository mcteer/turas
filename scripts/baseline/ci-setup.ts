import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { tools } from './ci-summary.ts';
import { digest } from './evidence.ts';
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

// The verified bootstrap archive supplies npm, but its extracted .tools tree is
// excluded from the source inventory. Copy and verify the complete npm package
// before running any of its JavaScript; never execute it from the checkout.
// npm 11.21.3 in the SHA-256-pinned official Node 24.24.0 Linux x64 archive.
const officialNpmTree = '67ffb4469e6ef2f9a92d663fb4f27bd3f2030dbffba1e01875139702091bbbf1';
export function npmTreeDigest(root: string) {
  const rows: [string, string][] = [];
  let bytes = 0;
  function walk(dir: string, prefix: string) {
    for (const name of readdirSync(dir).sort()) {
      const relative = prefix ? `${prefix}/${name}` : name;
      const file = join(dir, name);
      const st = lstatSync(file);
      if (st.isDirectory()) walk(file, relative);
      else {
        assert.ok(st.isFile() && st.nlink === 1 && st.size <= 151_278);
        bytes += st.size;
        assert.ok(rows.length < 1_927 && bytes <= 12_287_153);
        rows.push([relative, hash(file)]);
      }
    }
  }
  assert.ok(lstatSync(root).isDirectory());
  walk(root, '');
  assert.ok(rows.length > 0);
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

export function stageVerifiedNpm(root: string, temp: string) {
  const link = join(root, '.tools/bin/npm');
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.equal(readlinkSync(link), '../lib/node_modules/npm/bin/npm-cli.js');
  const source = join(root, '.tools/lib/node_modules/npm');
  const staged = join(temp, 'npm');
  assert.equal(npmTreeDigest(source), officialNpmTree);
  cpSync(source, staged, { recursive: true, force: false, errorOnExist: true });
  assert.equal(npmTreeDigest(staged), officialNpmTree);
  return join(staged, 'bin/npm-cli.js');
}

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
    'scripts/baseline/ci-browser.ts',
    'scripts/baseline/deepsec-info.md',
    'scripts/baseline/ci-request.ts',
    'scripts/baseline/ci-webkit.ts',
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

/** Install application-only dependencies from the native bootstrap cache. */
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
  assert.equal(await run(['node_modules/turbo/bin/turbo', '--version']), tools.turbo);
}
