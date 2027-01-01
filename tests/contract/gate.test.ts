import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const digest = (value: unknown) => hash(JSON.stringify(value));

test('security excludes private, synthetic secret and test artifacts without printing payloads', async () => {
  const { inspectAsset } = await import('../../scripts/baseline/security.ts');
  inspectAsset(Buffer.from('<main></main>'));
  const framework =
    '../../../../node_modules/next/src/server/app-render/get-script-nonce-from-header.ts';
  inspectAsset(Buffer.from(framework));
  for (const marker of [
    `${framework}:src/server/operation.ts`,
    'node_modules/next/src/server/data-command.ts',
    'private-marker',
    'Synthetic account brief',
    'Synthetic user',
    'Rollback basics',
    'TURAS_TEST_SECRET_MARKER',
    'design-references/visual-mocks/home.html',
    'tests/integration/dispatch.ts',
    'scripts/baseline/gate.ts',
    'src/worker/main.ts',
    'src/server/data-customer.ts',
    'customer_data.submit_proposal',
    'fallback outstanding',
    'Manual case reconciled. Service restored.',
    'restricted observation',
  ]) {
    assert.throws(
      () => inspectAsset(Buffer.from(`prefix:${marker}:suffix`)),
      (e) => e instanceof Error && !e.message.includes(marker),
    );
  }
});

test('security binds direct pins and transitive integrity to the reviewed lock bytes', async () => {
  const { assertLock } = await import('../../scripts/baseline/security.ts');
  const manifest = { dependencies: { sample: '1.0.0' }, devDependencies: {} };
  const entry = {
    version: '1.0.0',
    resolved: 'https://registry.npmjs.org/sample/-/sample-1.0.0.tgz',
    integrity: `sha512-${Buffer.alloc(64, 1).toString('base64')}`,
  };
  const lock = JSON.stringify({
    lockfileVersion: 3,
    packages: { '': manifest, 'node_modules/sample': entry },
  });
  assertLock(manifest, lock, hash(lock));
  assert.throws(() => assertLock(manifest, `${lock}\n`, hash(lock)));
  assert.throws(() =>
    assertLock({ ...manifest, dependencies: { sample: '2.0.0' } }, lock, hash(lock)),
  );
  for (const bad of [
    lock.replace(entry.integrity, 'invalid'),
    lock.replace('registry.npmjs.org', 'invalid.invalid'),
    lock.replace('"version":"1.0.0"', '"version":"2.0.0"'),
  ]) {
    assert.throws(() => assertLock(manifest, bad, hash(bad)));
  }
});

const steps = ['lint', 'typecheck', 'test', 'security', 'build', 'smoke'];
function passing() {
  return steps.map((name) => ({
    name,
    code: 0,
    ...(name === 'test' && { tests: 4, skipped: 0, failures: 0 }),
  }));
}

test('check needs all six independent outcomes and a non-empty, unskipped test run', async () => {
  const { aggregate } = await import('../../scripts/baseline/check.ts');
  const results = passing();
  assert.equal(aggregate(results), 0);
  assert.equal(aggregate(results.map((s) => (s.name === 'typecheck' ? { ...s, code: 2 } : s))), 1);
  assert.equal(aggregate(results.map((s) => (s.name === 'smoke' ? { ...s, code: 2 } : s))), 2);
  for (const name of steps) {
    assert.notEqual(aggregate(results.filter((s) => s.name !== name)), 0);
    for (const code of [1, 2, null]) {
      assert.notEqual(aggregate(results.map((s) => (s.name === name ? { ...s, code } : s))), 0);
    }
  }
  assert.notEqual(aggregate([...results, results[0]]), 0);
  for (const change of [{ tests: 0 }, { tests: undefined }, { skipped: 1 }, { failures: 1 }]) {
    assert.notEqual(
      aggregate(results.map((s) => (s.name === 'test' ? { ...s, ...change } : s))),
      0,
    );
  }
});

test('test:gate accepts only the deliberate assertion followed by an independent clean pass', async () => {
  const { drill } = await import('../../scripts/baseline/gate.ts');
  const good = { input: hash('original'), steps: passing() };
  const failed = {
    input: hash('disposable'),
    steps: passing().map((s) =>
      s.name === 'test' ? { ...s, code: 1, tests: 5, failures: 1, deliberate: true } : s,
    ),
  };
  assert.equal(drill(failed, good), 0);
  assert.notEqual(drill(good, good), 0);
  assert.notEqual(drill(failed, failed), 0);
  assert.notEqual(drill({ ...failed, input: good.input }, good), 0);
  for (const change of [
    { deliberate: false },
    { failures: 2 },
    { skipped: 1 },
    { code: 2 },
    { tests: 4 },
    { tests: 6 },
  ]) {
    assert.notEqual(
      drill(
        {
          ...failed,
          steps: failed.steps.map((s) => (s.name === 'test' ? { ...s, ...change } : s)),
        },
        good,
      ),
      0,
    );
  }
  assert.notEqual(
    drill(
      {
        ...failed,
        steps: failed.steps.map((s) => (s.name === 'security' ? { ...s, code: 1 } : s)),
      },
      good,
    ),
    0,
  );
});

// The tested code never gets an issuer key. These synthetic anchors stand in for
// an independently authenticated, read-only decision outside candidate control.
type FileRow = [string, string, string];
const now = 1_800_000_000_000;
const prompt: FileRow = ['agent/SKILL.md', hash('instructions'), 'instruction'];
function review(before: FileRow[], after: FileRow[], changed: boolean, tracked = true) {
  const base = {
    version: 1,
    revision: tracked ? 'a'.repeat(40) : null,
    files: [['README.md', hash('before'), 'planning-tooling'], ...before],
  };
  const candidate = {
    version: 1,
    revision: tracked ? 'b'.repeat(40) : null,
    files: [['README.md', hash('after'), 'planning-tooling'], ...after],
  };
  const binding = {
    revision: candidate.revision ?? 'no-commit',
    candidate: digest(candidate),
    policy: 'baseline-v1',
    issuedAt: now - 1,
    validUntil: now + 1000,
  };
  const classify = (files: string[][]) =>
    files.map(([path, , kind]) => [path, kind === 'instruction' || path.includes('/templates/')]);
  return {
    version: 1,
    base,
    candidate,
    coverage: { base: classify(base.files), candidate: classify(candidate.files) },
    baseKind: tracked ? 'git' : 'pre-edit',
    deepsec: { ...binding, issuer: 'vercel-labs-deepsec', status: 'pass' },
    prompt: {
      ...binding,
      issuer: 'independent-review',
      base: digest(base),
      status: changed ? 'pass' : 'not-applicable',
      ...(changed && {
        evaluation: {
          method: 'DSPy/GEPA',
          isolated: true,
          bounded: true,
          tuned: true,
          safety: true,
          human: true,
          model: 'model-v1',
          tools: 'tools-v1',
          baseline: hash('baseline'),
          training: hash('train'),
          validation: hash('validation'),
          holdout: hash('holdout'),
          rollback: hash('rollback'),
        },
      }),
    },
  };
}
function trust(bundle: Pick<ReturnType<typeof review>, 'base' | 'candidate'>) {
  return {
    version: 1,
    approvedDigest: digest(bundle),
    base: digest(bundle.base),
    candidate: digest(bundle.candidate),
    revision: bundle.candidate.revision ?? 'no-commit',
    policy: 'baseline-v1',
    validUntil: now + 1000,
  };
}

for (const tracked of [true, false]) {
  test(`CI classifies ${tracked ? 'Git' : 'no-commit'} additions, edits, deletions and renames before filtering`, async () => {
    const { reviews } = await import('../../scripts/baseline/reviews.ts');
    const unchanged = review([prompt], [prompt], false, tracked);
    assert.equal(reviews(unchanged, trust(unchanged), now), 0);
    const changes: [FileRow[], FileRow[]][] = [
      [[], [prompt]],
      [[prompt], [[prompt[0], hash('new'), prompt[2]]]],
      [[prompt], []],
      [[prompt], [['renamed.md', prompt[1], prompt[2]]]],
      ...['instructions.md', 'SKILLS.md', 'prompt-template.md', 'src/embedded.ts'].map(
        (path): [FileRow[], FileRow[]] => [[], [[path, hash(path), 'instruction']]],
      ),
    ];
    for (const [before, after] of changes) {
      const approved = review(before, after, true, tracked);
      const exempt = review(before, after, false, tracked);
      assert.equal(reviews(approved, trust(approved), now), 0);
      assert.equal(reviews(exempt, trust(exempt), now), 2);
    }
  });
}

test('CI blocks uncertainty, self-baselines and untrusted, stale or mismatched verdicts', async () => {
  const { reviews } = await import('../../scripts/baseline/reviews.ts');
  const good = review([], [prompt], true, false);
  const anchor = trust(good);
  assert.equal(reviews(undefined, undefined, now), 2);
  assert.equal(reviews(good, undefined, now), 2);
  assert.equal(reviews(good, { ...anchor, approvedDigest: hash('forgery') }, now), 2);
  assert.equal(reviews(good, { ...anchor, base: anchor.candidate }, now), 2);
  for (const files of [[['src/a.ts', hash('a'), 'unknown']], [prompt, prompt]] as FileRow[][]) {
    const uncertain = review([], files, false, false);
    assert.equal(reviews(uncertain, trust(uncertain), now), 2);
  }
  for (const changed of [false, true]) {
    const bundle = review([], changed ? [prompt] : [], changed);
    for (const key of ['deepsec', 'prompt'] as const) {
      const missing = { ...bundle, [key]: undefined };
      assert.equal(reviews(missing, trust(missing), now), 2);
      for (const alteration of [
        { validUntil: now },
        { issuedAt: now + 1 },
        { issuer: 'candidate' },
        { candidate: hash('other') },
        { revision: 'no-commit' },
        { policy: 'wrong' },
      ]) {
        const bad = { ...bundle, [key]: { ...bundle[key], ...alteration } };
        assert.equal(reviews(bad, trust(bad), now), 2);
      }
    }
    const failed = { ...bundle, deepsec: { ...bundle.deepsec, status: 'fail' } };
    assert.equal(reviews(failed, trust(failed), now), 1);
  }
  const self = {
    ...good,
    base: good.candidate,
    prompt: { ...good.prompt, base: digest(good.candidate) },
  };
  assert.equal(reviews(self, trust(self), now), 2);
  for (const change of [
    { base: hash('wrong') },
    { evaluation: undefined },
    ...[
      { human: false },
      { safety: false },
      { isolated: false },
      { tuned: false },
      { holdout: hash('train') },
    ].map((overrides) => ({ evaluation: { ...good.prompt.evaluation, ...overrides } })),
  ]) {
    const bad = { ...good, prompt: { ...good.prompt, ...change } };
    assert.notEqual(reviews(bad, trust(bad), now), 0);
  }
});

test('CI compares the full approved package in both directions, not only submitted files', async () => {
  const { reviews } = await import('../../scripts/baseline/reviews.ts');
  const built: [string, string][] = [
    ['package.json', hash('manifest')],
    ['scripts/baseline/references.ts', hash('checker')],
    ['src/app/page.tsx', hash('app')],
    ['src/server/data-policy.ts', hash('policy')],
    ['src/worker/data-delivery.ts', hash('consumer')],
    ['tests/contract/references.test.ts', hash('synthetic test')],
    ['tests/integration/data-fixtures.ts', hash('fixtures')],
    ['tests/integration/data-postgres.ts', hash('adapter')],
    ['tests/integration/data-proof.ts', hash('proof')],
    ['tests/integration/data-run.ts', hash('launcher')],
    ['tests/integration/data-worker.ts', hash('worker')],
    ['tests/integration/migrations/001-baseline.sql', hash('migration')],
    ['tests/integration/migrations/002-customer.sql', hash('customer migration')],
    ['tests/integration/migrations/003-runtime.sql', hash('runtime migration')],
    ['tests/integration/migrations/004-knowledge.sql', hash('knowledge migration')],
    ['turbo.json', hash('task')],
  ];
  const files: FileRow[] = [
    ['design-references/visual-mocks/home.html', hash('reference'), 'private-design'],
    ...built.map(([path, sha]): FileRow => [path, sha, 'source']),
  ];
  const bundle = review([], files, false);
  const anchor = trust(bundle);
  assert.equal(reviews(bundle, anchor, now, built.toReversed()), 0);
  for (const [path] of built) {
    assert.equal(
      reviews(
        bundle,
        anchor,
        now,
        built.filter(([file]) => file !== path),
      ),
      2,
    );
  }
  assert.equal(reviews(bundle, anchor, now, [...built, built[0]]), 2);
  assert.equal(reviews(bundle, anchor, now, [...built, [files[0][0], files[0][1]]]), 2);
  assert.equal(
    reviews(bundle, anchor, now, [['package.json', hash('drift')], ...built.slice(1)]),
    2,
  );
});

test('DATA clean projection admits only the reviewed SQL paths and no private inputs', async () => {
  const { buildInput } = await import('../../scripts/baseline/prepare.ts');
  for (const path of [
    'tests/integration/migrations/001-baseline.sql',
    'tests/integration/migrations/002-customer.sql',
    'tests/integration/migrations/003-runtime.sql',
    'tests/integration/migrations/004-knowledge.sql',
    'tests/integration/migrations/005-research.sql',
    'tests/integration/migrations/006-research-followups.sql',
    'tests/integration/migrations/007-delivery.sql',
  ])
    assert.equal(buildInput(path), true, path);
  for (const path of [
    'tests/integration/migrations/002-baseline.sql',
    'tests/integration/migrations/002-customer-extra.sql',
    'tests/integration/migrations/003-customer.sql',
    'tests/integration/002-customer.sql',
    'design-references/private.ts',
    'specs/private.md',
    'ops/orbstack/data.py',
    'tests/integration/grant.json',
    '.env.local',
  ])
    assert.equal(buildInput(path), false, path);
});

test('only the exact Dependabot file is a required public .github control', async () => {
  const { buildInput, publicInput, setupInputs } = await import(
    '../../scripts/baseline/prepare.ts'
  );
  const control = '.github/dependabot.yml';
  for (const path of [
    '.github',
    '.github/CODEOWNERS',
    '.github/workflows/ci.yml',
    '.github/actions/setup/action.yml',
    '.github/dependabot.yaml',
    '.github/dependabot.yml.bak',
    '.github/Dependabot.yml',
    '.GitHub/dependabot.yml',
    '.github//dependabot.yml',
    '.github/./dependabot.yml',
    '.github/private/../dependabot.yml',
    '.github\\dependabot.yml',
    `${control}/extra.ts`,
    `${control}.`,
    `${control}\n`,
    `/${control}`,
    `src/${control}`,
    `ops/review/${control}`,
    `design-references/${control}`,
  ]) {
    assert.equal(publicInput(path), false, path);
    assert.equal(buildInput(path), false, path);
  }
  assert.equal(publicInput(control), true);
  assert.deepEqual(
    setupInputs.filter((path) => path.startsWith('.github/')),
    [control],
  );
  assert.equal(buildInput(control), false);
});

test('Dependabot control bytes never enter the clean or installed application package', async (t) => {
  const { inputs, sourceEntries } = await import('../../scripts/baseline/prepare.ts');
  const root = mkdtempSync(join(tmpdir(), 'dependabot-package-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of [
    'package.json',
    'package-lock.json',
    'tsconfig.json',
    'biome.json',
    'next.config.ts',
  ])
    writeFileSync(join(root, name), '{}');
  const original = inputs(root);
  // The capture belongs to the caller. Mutating it must never change
  // which digest is returned for newly observed bytes of the same size.
  const capture = new Map<string, Buffer>();
  const first = sourceEntries(root, true, capture);
  capture.get('package.json')?.write('[]');
  writeFileSync(join(root, 'package.json'), '[]');
  const changed = sourceEntries(root, true, capture);
  assert.notDeepEqual(changed, first);
  assert.deepEqual(changed, sourceEntries(root));
  writeFileSync(join(root, 'package.json'), '{}');
  assert.deepEqual(sourceEntries(root, true, capture), first);
  const github = join(root, '.github');
  mkdirSync(github);
  const control = join(github, 'dependabot.yml');
  writeFileSync(control, 'version: 2\n');
  for (const installed of [false, true]) assert.throws(() => sourceEntries(root, installed));
  rmSync(control);
  symlinkSync('../package.json', control);
  for (const installed of [false, true]) assert.throws(() => sourceEntries(root, installed));
  rmSync(github, { recursive: true });
  assert.equal(inputs(root), original);
});

test('the active package includes the complete migration chain and the DATA rehearsal boundary', async () => {
  const { sourceEntries } = await import('../../scripts/baseline/prepare.ts');
  const paths = sourceEntries(process.cwd(), true).map(([path]) => path);
  assert.deepEqual(paths.filter((path) => path.endsWith('.sql')).sort(), [
    'tests/integration/migrations/001-baseline.sql',
    'tests/integration/migrations/002-customer.sql',
    'tests/integration/migrations/003-runtime.sql',
    'tests/integration/migrations/004-knowledge.sql',
    ...(paths.includes('tests/integration/research-postgres.ts')
      ? ['tests/integration/migrations/005-research.sql']
      : []),
    ...(paths.includes('tests/integration/followups-postgres.ts')
      ? ['tests/integration/migrations/006-research-followups.sql']
      : []),
    ...(paths.includes('tests/integration/delivery-postgres.ts')
      ? ['tests/integration/migrations/007-delivery.sql']
      : []),
  ]);
  for (const name of ['data-run', 'data-postgres', 'data-proof']) {
    assert.ok(paths.includes(`tests/integration/${name}.ts`), name);
  }
});

test('DATA adapters cannot enter the web graph via page, layout or Next config', async (t) => {
  const { verifyWeb } = await import('../../scripts/baseline/web-boundary.ts');
  const root = mkdtempSync(join(tmpdir(), 'data-web-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'src/app'), { recursive: true });
  const entries = [
    ['src/app/page.tsx', `import '../../tests/integration/data-postgres.ts'`],
    ['src/app/layout.tsx', `import type { Run } from '../../tests/integration/data-run.ts'`],
    ['next.config.ts', `import('./tests/integration/data-fixtures.ts')`],
  ];
  for (const [path] of entries) writeFileSync(join(root, path), 'export default {}');
  const config = readFileSync(new URL('../../next.config.ts', import.meta.url), 'utf8');
  writeFileSync(join(root, 'next.config.ts'), config);
  verifyWeb(root);
  for (const [path, edge] of entries) {
    writeFileSync(join(root, path), `${edge};export default {}`);
    assert.throws(() => verifyWeb(root), /unexpected entry or runtime dependency/);
    writeFileSync(join(root, path), path === 'next.config.ts' ? config : 'export default {}');
  }
  verifyWeb(process.cwd());
});

test('a direct DATA launch cannot supply its own target or authority', () => {
  const entry = 'tests/integration/data-run.ts';
  const forged = JSON.stringify({ approved: true, child: true, actor: 'private-marker' });
  for (const args of [[], ['--target', 'private-marker'], ['--child']]) {
    const result = spawnSync(
      process.execPath,
      ['--permission', `--allow-fs-read=${process.cwd()}/`, entry, ...args],
      {
        env: Object.create(null),
        input: args.length ? forged : '',
        encoding: 'utf8',
        timeout: 5000,
        killSignal: 'SIGKILL',
      },
    );
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(result.status, 2);
    assert.doesNotMatch(result.stdout + result.stderr, /private-marker/);
  }
});

test('CI blocks missing pre-edit classifications and never downgrades templates', async () => {
  const { reviews } = await import('../../scripts/baseline/reviews.ts');
  for (const key of ['base', 'candidate'] as const) {
    const incomplete = review([], [], false, false);
    incomplete.coverage[key].pop();
    assert.equal(reviews(incomplete, trust(incomplete), now), 2);
  }
  const embedded = review([], [['src/embedded.ts', hash('embedded'), 'source']], false, false);
  embedded.coverage.candidate[1][1] = true;
  assert.equal(reviews(embedded, trust(embedded), now), 2);
  const bundle = review([], [], false, false);
  bundle.base.files[0].pop();
  bundle.prompt.base = digest(bundle.base);
  assert.equal(reviews(bundle, trust(bundle), now), 2);
  const template: FileRow = ['tool/templates/tasks.md', hash('new template'), 'planning-tooling'];
  const exempt = review([], [template], false, false);
  assert.equal(reviews(exempt, trust(exempt), now), 2);
  const required = review([], [template], true, false);
  assert.equal(reviews(required, trust(required), now), 0);
});

test('post-install exclusions never relax clean admission or follow output symlinks', async (t) => {
  const { inputs, sourceEntries } = await import('../../scripts/baseline/prepare.ts');
  const root = mkdtempSync(join(tmpdir(), 'offline-inputs-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of [
    'package.json',
    'package-lock.json',
    'tsconfig.json',
    'biome.json',
    'next.config.ts',
  ])
    writeFileSync(join(root, name), '{}');
  const before = sourceEntries(root);
  for (const name of ['node_modules', '.turbo', '.next']) mkdirSync(join(root, name));
  writeFileSync(join(root, 'next-env.d.ts'), '');
  assert.deepEqual(sourceEntries(root, true), before);
  assert.throws(() => inputs(root));
  rmSync(join(root, '.next'), { recursive: true });
  symlinkSync('node_modules', join(root, '.next'));
  assert.throws(() => sourceEntries(root, true));
});

const regressionFloors = {
  'tests/contract/delivery-handoff.test.ts': 2,
  'tests/contract/delivery-list.test.ts': 2,
  'tests/contract/delivery-review.test.ts': 3,
  'tests/unit/delivery-windows.test.ts': 2,
  'tests/contract/delivery-policy.test.ts': 3,
  'tests/unit/delivery-progress.test.ts': 4,
  'tests/unit/deployment-copy.test.ts': 5,
  'tests/contract/data-access.test.ts': 36,
  'tests/contract/data-customer.test.ts': 34,
  'tests/contract/data-delivery.test.ts': 14,
  'tests/unit/data-measures.test.ts': 9,
  'tests/unit/data-rubric.test.ts': 18,
};
// Independent per-file Node summaries for the reviewed application projection,
// not a copy imported from the code that decides coverage.
function coverageFixture() {
  const passed = Object.entries({
    ...regressionFloors,
    'tests/contract/commands.test.ts': 1,
    'tests/contract/denials.test.ts': 12,
    'tests/contract/gate.test.ts': 40,
    'tests/contract/handoff-storage.test.ts': 7,
    'tests/contract/handoff.test.ts': 7,
    'tests/contract/inventory.test.ts': 2,
    'tests/contract/postgres.test.ts': 13,
    'tests/contract/recovery.test.ts': 14,
    'tests/contract/run-storage.test.ts': 3,
    'tests/contract/run-turn.test.ts': 11,
    'tests/unit/run-children.test.ts': 5,
    'tests/contract/run-output.test.ts': 2,
    'tests/unit/run-faults.test.ts': 6,
    'tests/unit/run-workflow.test.ts': 2,
    'tests/unit/run-budget.test.ts': 6,
    'tests/unit/run-route.test.ts': 7,
    'tests/contract/references.test.ts': 9,
    'tests/contract/scope.test.ts': 11,
    'tests/contract/storage-proof.test.ts': 3,
    'tests/contract/verify.test.ts': 11,
    'tests/contract/view.test.ts': 4,
    'tests/contract/view-posture.test.ts': 6,
    'tests/contract/view-parity.test.ts': 1,
    'tests/contract/view-host.test.ts': 4,
    'tests/unit/context-navigation.test.ts': 1,
    'tests/unit/knowledge-intake.test.ts': 2,
    'tests/unit/knowledge-parser.test.ts': 2,
    'tests/unit/knowledge-passages.test.ts': 1,
    'tests/unit/knowledge-worker.test.ts': 3,
    'tests/contract/knowledge-review.test.ts': 4,
    'tests/contract/knowledge-storage.test.ts': 3,
    'tests/contract/research.test.ts': 4,
    'tests/contract/research-routing.test.ts': 6,
    'tests/unit/research-recon.test.ts': 3,
    'tests/unit/research-product.test.ts': 4,
    'tests/unit/research-practice.test.ts': 3,
    'tests/contract/research-solution.test.ts': 5,
    'tests/contract/research-turn.test.ts': 5,
    'tests/contract/research-privacy.test.ts': 2,
    'tests/contract/knowledge-tokenizer.test.ts': 1,
    'tests/contract/knowledge-turn.test.ts': 4,
    'tests/contract/knowledge.test.ts': 4,
    'tests/contract/worker.test.ts': 7,
    'tests/unit/basic-auth.test.ts': 4,
    'tests/unit/view-turn.test.ts': 5,
    'tests/unit/ci-browser.test.ts': 6,
    'tests/unit/ci-changes.test.ts': 1,
    'tests/unit/ci-deepsec.test.ts': 31,
    'tests/unit/ci-prompt.test.ts': 10,
    'tests/unit/ci-webkit.test.ts': 4,
    'tests/unit/ci-report.test.ts': 7,
    'tests/unit/ci-request.test.ts': 9,
    'tests/unit/ci-setup.test.ts': 7,
    'tests/unit/evidence.test.ts': 4,
    'tests/unit/settings.test.ts': 2,
    'tests/unit/sources.test.ts': 1,
    'tests/unit/web-boundary.test.ts': 3,
  });
  const tests = passed.reduce((sum, [, count]) => sum + count, 0);
  const counts = { tests, passed: tests, failed: 0, cancelled: 0, skipped: 0, todo: 0 };
  return { counts, passed };
}

for (const [file, floor] of Object.entries(regressionFloors)) {
  for (const remaining of [0, floor - 1]) {
    test(`coverage rejects ${remaining ? 'undercounted' : 'omitted'} ${file} despite unrelated passes`, async () => {
      const { testSummary } = await import('../../scripts/baseline/check.ts');
      const { counts, passed } = coverageFixture();
      const rows = passed.filter(([path]) => path !== file);
      if (remaining) rows.push([file, remaining]);
      rows.push(['tests/unit/another.test.ts', floor - remaining]);
      assert.throws(
        () => testSummary(JSON.stringify({ counts, passed: rows, deliberate: false })),
        /missing mandatory test coverage/,
      );
    });
  }
}

test('the pinned Node summary must be complete, unique and consistent', async () => {
  const { testSummary } = await import('../../scripts/baseline/check.ts');
  const { counts, passed } = coverageFixture();
  assert.equal(passed.length, 69);
  for (const n of [0, 1, 4, 5, 8, 9, 10, 11, 12, 13, 14]) {
    const report = JSON.stringify({
      counts: { ...counts, passed: counts.passed + n - 11, tests: counts.tests + n - 11 },
      passed: passed.map(([file, count]) => [
        file,
        file === 'tests/contract/run-turn.test.ts' ? n : count,
      ]),
      deliberate: false,
    });
    if (n < 14) assert.throws(() => testSummary(report, true, true));
    else assert.equal(testSummary(report, true, true).tests, counts.tests + n - 11);
    if (n < 13) assert.throws(() => testSummary(report, true));
    else assert.equal(testSummary(report, true).tests, counts.tests + n - 11);
  }
  const summary = JSON.stringify({ counts, passed, deliberate: false });
  assert.deepEqual(testSummary(summary), {
    tests: counts.tests,
    failures: 0,
    skipped: 0,
    deliberate: false,
  });
  for (const bad of [
    '',
    summary + summary,
    summary.replace(`"passed":${counts.passed}`, '"passed":0'),
    summary.replace('"todo":0', '"other":0'),
    JSON.stringify({ counts, passed: [...passed, [passed[0][0], 0]], deliberate: false }),
  ])
    assert.throws(() => testSummary(bad));
});

test('every reviewed suite rejects omission, substitution and a compensated one-case shortfall', async () => {
  const { testSummary } = await import('../../scripts/baseline/check.ts');
  const { counts, passed } = coverageFixture();
  for (const [i, [file, floor]] of passed.entries()) {
    const others = passed.filter(([path]) => path !== file);
    const [[other, count], ...rest] = others;
    for (const rows of [
      [[other, count + floor], ...rest],
      passed.with(i, ['tests/unit/another.test.ts', floor]),
      [...others, [file, 0], ['tests/unit/another.test.ts', floor]],
      [...others, [file, floor - 1], ['tests/unit/another.test.ts', 1]],
      [[other, count + 1], ...rest, [file, floor - 1]],
    ]) {
      assert.throws(
        () => testSummary(JSON.stringify({ counts, passed: rows, deliberate: false })),
        /missing mandatory test coverage/,
        file,
      );
    }
  }
});

test('even above all floors a skipped, cancelled or todo case prevents a clean check', async () => {
  const { aggregate, testSummary } = await import('../../scripts/baseline/check.ts');
  const { counts, passed } = coverageFixture();
  for (const field of ['skipped', 'cancelled', 'todo']) {
    const summary = testSummary(
      JSON.stringify({
        counts: { ...counts, tests: counts.tests + 1, [field]: 1 },
        passed,
        deliberate: false,
      }),
    );
    assert.equal(summary.skipped, 1, field);
    assert.equal(
      aggregate(passing().map((s) => (s.name === 'test' ? { ...s, ...summary } : s))),
      1,
      field,
    );
  }
});

// Synthetic, already authenticated operator inputs. The launcher cannot supply
// either the detached expectations or its own independent verdicts.
function nativeReview() {
  const binding = {
    version: 2,
    candidate: hash('reviewed candidate'),
    attempt: hash('terminal task run'),
    projection: hash('approved public tree'),
    policy: hash('execution policy'),
  };
  const input = hash('clean application package');
  const files = {
    '.github/dependabot.yml': hash('weekly dependency proposals'),
    'package.json': hash('scripts'),
    'package-lock.json': hash('locked dependencies'),
    'turbo.json': hash('task graph'),
    'vercel.json': hash('bootstrap'),
    'scripts/baseline/ci-setup.ts': hash('launcher'),
    'scripts/baseline/check.ts': hash('reporter'),
    'tests/contract/gate.test.ts': hash('mandatory test'),
  };
  const controls = digest(files);
  const tools = {
    node: '24.24.0',
    npm: '11.21.3',
    turbo: '2.11.17',
  };
  const suites = Object.fromEntries(coverageFixture().passed);
  const summary = {
    version: 3,
    projection: binding.projection,
    controls,
    tools,
    steps: ['lint', 'typecheck', 'test', 'security'].map((name) => ({ name, exit: 0 })),
    suites: Object.entries(suites).map(([id, passed]) => ({
      id,
      passed,
      failed: 0,
      skipped: 0,
      todo: 0,
      cancelled: 0,
    })),
  };
  const proof = { ...binding, issued: now - 1, expires: now + 1000 };
  const bundle = {
    ...binding,
    input,
    task: 'ci:checks',
    summary,
    deepsec: { ...proof, issuer: 'vercel-labs-deepsec', status: 'pass', reference: hash('scan') },
    prompt: {
      ...proof,
      issuer: 'independent-review',
      status: 'not-applicable',
      reference: hash('approved no-change classification'),
    },
  };
  // Keep pins independent when a test alters a report and re-approves its bytes.
  const pins = structuredClone({ ...binding, input, controls, tools, suites, changed: false });
  function authority(value: unknown) {
    return { ...pins, approvedDigest: digest(value), validUntil: now + 1000, withdrawn: [] };
  }
  return { bundle, authority, files };
}

test('v2 requires the exact native task, reviewed controls and tools without premature browser claims', async () => {
  const { reviewsV2 } = await import('../../scripts/baseline/reviews.ts');
  assert.equal(typeof reviewsV2, 'function', 'missing protected v2 review interface');
  const { bundle, authority, files } = nativeReview();
  const { summary } = bundle;
  assert.equal(reviewsV2(bundle, authority(bundle), now), 0);
  for (const task of ['ci:gate', 'check', 'build', '#deployment']) {
    const changed = { ...bundle, task };
    assert.equal(reviewsV2(changed, authority(changed), now), 2, task);
  }
  for (const path of Object.keys(files)) {
    const controls = digest({ ...files, [path]: hash('edit') });
    const changed = { ...bundle, summary: { ...summary, controls } };
    assert.equal(reviewsV2(changed, authority(changed), now), 2, path);
  }
  for (const key of Object.keys(summary.tools)) {
    const tools = { ...summary.tools, [key]: '1.0.0' };
    const changed = { ...bundle, summary: { ...summary, tools } };
    assert.equal(reviewsV2(changed, authority(changed), now), 2, key);
  }
  for (const change of [
    { projection: hash('other export') },
    { version: 1 },
    { cleanup: false },
    { steps: summary.steps.toReversed() },
    { steps: summary.steps.slice(0, -1) },
    { steps: [...summary.steps, summary.steps[3]] },
    { tools: { ...summary.tools, webkit: 'chromium' } },
    { smoke: hash('stale build') },
    { build: '', smoke: '' },
  ]) {
    const changed = { ...bundle, summary: { ...summary, ...change } };
    assert.notEqual(reviewsV2(changed, authority(changed), now), 0);
  }
});

test('v2 rejects omitted, substituted or incomplete mandatory suites despite equal totals', async () => {
  const { reviewsV2 } = await import('../../scripts/baseline/reviews.ts');
  assert.equal(typeof reviewsV2, 'function', 'missing protected v2 review interface');
  const { bundle, authority } = nativeReview();
  const { suites } = bundle.summary;
  for (const [i, suite] of suites.entries()) {
    const others = suites.filter((row) => row.id !== suite.id);
    const [first, ...rest] = others;
    for (const rows of [
      [{ ...first, passed: first.passed + suite.passed }, ...rest],
      suites.with(i, { ...suite, id: 'tests/unit/substitute.test.ts' }),
      suites.with(i, { ...suite, id: first.id }),
      ...['failed', 'skipped', 'todo', 'cancelled'].map((field) =>
        suites.with(i, { ...suite, passed: suite.passed - 1, [field]: 1 }),
      ),
    ]) {
      const changed = { ...bundle, summary: { ...bundle.summary, suites: rows } };
      assert.notEqual(reviewsV2(changed, authority(changed), now), 0, suite.id);
    }
  }
});

test('v2 distinguishes adverse, unavailable and untrusted decisions without a deployment', async () => {
  const { reviewsV2 } = await import('../../scripts/baseline/reviews.ts');
  assert.equal(typeof reviewsV2, 'function', 'missing protected v2 review interface');
  const { bundle, authority } = nativeReview();
  const approval = authority(bundle);
  assert.equal(reviewsV2(bundle, undefined, now), 2);
  assert.equal(reviewsV2(bundle, { ...approval, approvedDigest: hash('other') }, now), 2);
  assert.equal(reviewsV2(bundle, approval, approval.validUntil), 2);
  for (const key of ['deepsec', 'prompt'] as const) {
    const other = key === 'deepsec' ? 'prompt' : 'deepsec';
    const proof = bundle[key];
    const adverse = { ...bundle, [key]: { ...proof, status: 'fail' } };
    assert.equal(reviewsV2(adverse, authority(adverse), now), 1);
    const partial = { ...adverse, [other]: undefined };
    assert.equal(reviewsV2(partial, authority(partial), now), 1);
    assert.equal(reviewsV2(adverse, approval, now), 2);
    const missing = { ...bundle, [key]: undefined };
    assert.equal(reviewsV2(missing, authority(missing), now), 2);
    const revoked = { ...approval, withdrawn: [proof.reference] };
    assert.equal(reviewsV2(bundle, revoked, now), 2);
    for (const delta of [
      { version: 1 },
      { issuer: 'candidate', status: 'fail' },
      { status: 'pending' },
      { status: 'unavailable' },
      { issued: now + 1 },
      { expires: now },
      { candidate: hash('other PR') },
      { attempt: hash('earlier run') },
      { projection: hash('old tree') },
      { policy: hash('old policy') },
    ]) {
      const changed = { ...bundle, [key]: { ...proof, ...delta } };
      assert.equal(reviewsV2(changed, authority(changed), now), 2, key);
    }
  }
  const history = review([], [], false);
  assert.equal(reviewsV2(history, trust(history), now), 2);
});

test('v2 prompt applicability comes only from the independent approval', async () => {
  const { reviewsV2, routineReference } = await import('../../scripts/baseline/reviews.ts');
  const { bundle, authority } = nativeReview();
  const routine = {
    policy: hash('approved prompt policy'),
    evaluation: hash('approved evaluation'),
  };
  const evaluated = {
    ...bundle,
    prompt: {
      ...bundle.prompt,
      status: 'pass',
      routine,
      reference: routineReference(
        bundle.candidate,
        bundle.attempt,
        routine.policy,
        routine.evaluation,
      ),
    },
  };
  assert.equal(reviewsV2(evaluated, { ...authority(evaluated), changed: true }, now), 0);
  const unevaluated = { ...bundle, prompt: { ...bundle.prompt, status: 'pass' } };
  assert.equal(reviewsV2(unevaluated, { ...authority(unevaluated), changed: true }, now), 2);
  for (const altered of [
    { routine: { ...routine, evaluation: hash('other evaluation') } },
    { routine: { ...routine, policy: hash('other policy') } },
    { reference: hash('unbound verdict') },
  ]) {
    const mismatch = { ...evaluated, prompt: { ...evaluated.prompt, ...altered } };
    assert.equal(reviewsV2(mismatch, { ...authority(mismatch), changed: true }, now), 2);
  }
  assert.equal(reviewsV2(bundle, { ...authority(bundle), changed: true }, now), 2);
  for (const value of [bundle, evaluated]) {
    const { changed: _omitted, ...missing } = authority(value);
    assert.equal(reviewsV2(value, missing, now), 2);
    for (const changed of [0, 1, 'false', 'true', null, undefined])
      assert.equal(reviewsV2(value, { ...missing, changed }, now), 2);
  }
  assert.equal(reviewsV2(evaluated, { ...authority(evaluated), changed: false }, now), 2);
  assert.equal(reviewsV2(bundle, { ...authority(bundle), changed: false }, now), 0);
});

test('v2 binds exact envelopes and references; authenticated failure outranks unavailable evidence', async () => {
  const { reviewsV2, reviews } = await import('../../scripts/baseline/reviews.ts');
  const { bundle, authority } = nativeReview();
  const approval = authority(bundle);
  for (const patch of [
    { changed: false },
    { baseKind: 'git' },
    { version: 1 },
    { input: hash('other') },
    { attempt: 'bad' },
    { task: 'ci:gate' },
    { prompt: { ...bundle.prompt, reference: bundle.deepsec.reference } },
    { deepsec: { ...bundle.deepsec, reference: 'non-digest' } },
    { prompt: { ...bundle.prompt, base: 'legacy' } },
  ]) {
    const mixed = { ...bundle, ...patch };
    assert.equal(reviewsV2(mixed, authority(mixed), now), 2);
  }
  for (const patch of [
    { revision: 'legacy' },
    { version: 1 },
    { attempt: hash('other') },
    { withdrawn: Array(1) },
    { withdrawn: [hash('duplicate'), hash('duplicate')] },
    { withdrawn: 'no' },
  ])
    assert.equal(reviewsV2(bundle, { ...approval, ...patch }, now), 2);
  const adverse = { ...bundle, deepsec: { ...bundle.deepsec, status: 'fail' }, summary: undefined };
  assert.equal(reviewsV2(adverse, authority(adverse), now), 1);
  assert.equal(
    reviewsV2(adverse, { ...authority(adverse), withdrawn: [bundle.deepsec.reference] }, now),
    2,
  );
  const history = review([], [], false);
  for (const mixed of [
    { ...history, summary: bundle.summary },
    { ...history, prompt: { ...history.prompt, version: 2 } },
  ])
    assert.equal(reviews(mixed, trust(mixed), now), 2);
  assert.equal(reviews(history, { ...trust(history), changed: false }, now), 2);
});

test('ci:gate fails closed in both directions, without relying on its own future hosted status', async () => {
  const { ciDecision } = await import('../../scripts/baseline/ci-gate.ts');
  assert.equal(ciDecision(0, 0), 0);
  for (const code of [1, 2] as const) {
    assert.equal(ciDecision(0, code), code);
    assert.equal(ciDecision(code, 0), code);
  }
});

test('eve runtime files and all reviewed migrations enter the exact reviewed package', async (t) => {
  const { buildInput, publicInput, sourceEntries } = await import(
    '../../scripts/baseline/prepare.ts'
  );
  const { reviews } = await import('../../scripts/baseline/reviews.ts');
  const root = mkdtempSync(join(tmpdir(), 'eve-fixture-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = [
    'agent/instructions.md',
    'agent/shared/context.md',
    'agent/skills/example/SKILL.md',
    'agent/tools/example.ts',
    'biome.json',
    'next.config.ts',
    'package-lock.json',
    'package.json',
    'tests/integration/migrations/001-baseline.sql',
    'tests/integration/migrations/002-customer.sql',
    'tests/integration/migrations/003-runtime.sql',
    'tests/integration/migrations/004-knowledge.sql',
    'tests/integration/migrations/005-research.sql',
    'tests/integration/migrations/006-research-followups.sql',
    'tests/integration/migrations/007-delivery.sql',
    'tsconfig.json',
  ];
  for (const path of paths) {
    assert.ok(buildInput(path) && publicInput(path), path);
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), path);
  }
  const expected = paths.map((path): [string, string] => [path, hash(path)]);
  assert.deepEqual(sourceEntries(root), expected);
  const bundle = review(
    [],
    expected.map(([path, sha]) => [path, sha, 'source']),
    true,
  );
  assert.equal(reviews(bundle, trust(bundle), now, expected), 0);
  for (const drop of paths.filter((p) => p.startsWith('agent/')))
    assert.equal(
      reviews(
        bundle,
        trust(bundle),
        now,
        expected.filter(([path]) => path !== drop),
      ),
      2,
    );
  for (const path of [
    'src/agent/a.ts',
    'src/Agent/a.ts',
    'agent/.eve/cache.ts',
    'agent/design-references/x.md',
    'agent/node_modules/example.ts',
    'agent/secret.ts',
    'agent/private/x.md',
    'agent/package.json',
    'agent/../other.ts',
    'agent/foo.sql',
    'agent/keys.pem/tool.ts',
    'agent/keys.key/tool.ts',
    'agent/skills/example/notes.zip',
  ]) {
    assert.equal(buildInput(path), false, path);
    assert.equal(publicInput(path), false, path);
  }
});
test('shared eve Markdown cannot be reclassified as ordinary source', async () => {
  const { reviews } = await import('../../scripts/baseline/reviews.ts');
  const exempt = review([], [['agent/shared/context.md', hash('instruction'), 'source']], false);
  assert.equal(reviews(exempt, trust(exempt), now), 2);
});

test('stylesheet admission is exact for both CI and the package', async () => {
  const { buildInput, publicInput } = await import('../../scripts/baseline/prepare.ts');
  for (const admits of [buildInput, publicInput]) {
    for (const path of ['src/app/shell.css', 'src/app/profile.css'])
      assert.equal(admits(path), true);
    for (const path of [
      'src/app/other.css',
      'src/app/Shell.css',
      'src/app/shell.css.map',
      'src/view/profile.css',
      'src/app/../app/shell.css',
    ])
      assert.equal(admits(path), false);
  }
});
