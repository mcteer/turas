import {
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { aggregate, type Check, invoke, runCheck } from './check.ts';
import { type Exit, report } from './command.ts';
import { digest, fingerprint, observation } from './evidence.ts';
import { inputs, sourceEntries } from './prepare.ts';

function exactFailure(failed: Check) {
  const test = failed.steps.find((s) => s.name === 'test');
  if (test?.code !== 1 || test.failures !== 1 || !test.deliberate || aggregate(failed.steps) !== 1)
    return false;
  // Removing only the expected failure must leave an otherwise passing run.
  return (
    aggregate(
      failed.steps.map((s) => (s === test ? { ...s, code: 0, failures: 0, deliberate: false } : s)),
    ) === 0
  );
}
export function drill(failed: Check, clean: Check): Exit {
  if (
    !fingerprint(failed.input) ||
    !fingerprint(clean.input) ||
    failed.input === clean.input ||
    !exactFailure(failed)
  )
    return 1;
  const count = clean.steps.find((s) => s.name === 'test')?.tests;
  if (!count || failed.steps.find((s) => s.name === 'test')?.tests !== count + 1) return 1;
  return aggregate(clean.steps);
}

// The original tree is never edited, and the copied test is never toggled by
// a flag. Do not copy dependencies, private inputs, previous builds or evidence.
async function failureCopy(root: string, sources: [string, string][]) {
  const npm = process.env.npm_execpath;
  const cache = process.env.npm_config_cache;
  if (
    !npm ||
    !isAbsolute(npm) ||
    !cache ||
    !isAbsolute(cache) ||
    !lstatSync(cache).isDirectory() ||
    realpathSync(npm) !== realpathSync(join(dirname(process.execPath), 'npm'))
  )
    throw Error('pinned npm and staged cache required');
  const copy = mkdtempSync(join(dirname(root), 'turas-drill-'));
  try {
    for (const [path] of sources) {
      const target = join(copy, path);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(root, path), target, constants.COPYFILE_EXCL);
    }
    if (inputs(copy) !== digest(sources)) throw Error('copy drift');
    writeFileSync(
      join(copy, 'tests/unit/deliberate.test.ts'),
      `import assert from 'node:assert/strict';
import test from 'node:test';

test('drill: isolated baseline assertion', () => assert.fail('BASE04_DELIBERATE_FAILURE'));
`,
      { flag: 'wx' },
    );
    const expected = inputs(copy);
    const pins = JSON.parse(readFileSync(join(copy, 'package.json'), 'utf8')).engines;
    const version = await invoke(copy, [npm, '--version']);
    if (
      version.code !== 0 ||
      version.output.trim() !== pins.npm ||
      process.versions.node !== pins.node
    )
      throw Error('tool drift');
    const install = await invoke(copy, [
      npm,
      'ci',
      '--offline',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      `--cache=${cache}`,
    ]);
    if (install.code !== 0 || digest(sourceEntries(copy, true)) !== expected)
      throw Error('offline copy install failed');
    return await runCheck(copy);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  let remedy = 'runner: verify the clean inputs, pinned npm and complete offline cache';
  try {
    const root = process.cwd();
    const sources = sourceEntries(root, true);
    const failed = await failureCopy(root, sources);
    const evidence = observation('BASE04', 'deliberate-failure', 'fail');
    evidence.input = failed.input;
    evidence.observed = exactFailure(failed) ? 'assertion-failed' : 'unexpected-result';
    console.log(JSON.stringify(evidence));
    remedy = 'maintainer: require only the deliberate assertion and a clean rerun';
    if (digest(sourceEntries(root, true)) !== digest(sources)) throw Error('original drift');
    const clean = await runCheck(root);
    const code = drill(failed, clean);
    const correction = observation(
      'BASE04',
      'test:gate',
      code === 0 ? 'pass' : code === 1 ? 'fail' : 'blocked',
    );
    correction.input = clean.input;
    correction.corrects = evidence.id;
    console.log(`test:gate: ${correction.status}${code ? `; ${remedy}` : ''}`);
    console.log(JSON.stringify(correction));
    process.exitCode = code;
  } catch {
    report('BASE04', 'test:gate', 2, remedy);
  }
}
