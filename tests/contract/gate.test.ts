import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const digest = (value: unknown) => hash(JSON.stringify(value));

test('security excludes private, synthetic secret and test artifacts without printing payloads', async () => {
  const { inspectAsset } = await import('../../scripts/baseline/security.ts');
  inspectAsset(Buffer.from('<main></main>'));
  for (const marker of [
    'private-marker',
    'TURAS_TEST_SECRET_MARKER',
    'design-references/visual-mocks/home.html',
    'tests/integration/dispatch.ts',
    'scripts/baseline/gate.ts',
    'src/worker/main.ts',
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
    ['tests/contract/references.test.ts', hash('synthetic test')],
    ['tests/integration/migrations/001-baseline.sql', hash('migration')],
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

test('the pinned Node summary must be complete, unique and consistent', async () => {
  const { testSummary } = await import('../../scripts/baseline/check.ts');
  const suites = [
    ...[
      'commands',
      'denials',
      'gate',
      'handoff',
      'handoff-storage',
      'inventory',
      'postgres',
      'recovery',
      'references',
      'scope',
      'storage-proof',
      'verify',
      'worker',
    ].map((n) => `tests/contract/${n}.test.ts`),
    ...['evidence', 'settings', 'sources', 'web-boundary'].map((n) => `tests/unit/${n}.test.ts`),
  ];
  const passed = suites.map((file) => [file, 20]);
  const counts = { tests: 340, passed: 340, failed: 0, cancelled: 0, skipped: 0, todo: 0 };
  const summary = JSON.stringify({ counts, passed, deliberate: false });
  assert.deepEqual(testSummary(summary), {
    tests: 340,
    failures: 0,
    skipped: 0,
    deliberate: false,
  });
  for (const bad of [
    '',
    summary + summary,
    summary.replace('"passed":340', '"passed":0'),
    summary.replace('"todo":0', '"other":0'),
  ])
    assert.throws(() => testSummary(bad));
  // An added test elsewhere must not conceal a one-case shortfall in a protected suite.
  for (const [name, count] of Object.entries({
    denials: 12,
    handoff: 5,
    'handoff-storage': 7,
    postgres: 13,
    recovery: 13,
    references: 7,
  })) {
    const short = passed.map((row) =>
      row[0] === `tests/contract/${name}.test.ts` ? [row[0], count - 1] : row,
    );
    short.push(['tests/unit/another.test.ts', 21 - count]);
    assert.throws(() => testSummary(JSON.stringify({ counts, passed: short, deliberate: false })));
  }
  for (const file of suites) {
    for (const rows of [
      passed.filter(([path]) => path !== file),
      passed.map((row) => (row[0] === file ? [file, 0] : row)),
    ]) {
      const missing = [...rows, ['tests/unit/another.test.ts', 20]];
      assert.throws(() =>
        testSummary(JSON.stringify({ counts, passed: missing, deliberate: false })),
      );
    }
  }
});

test('ci:gate fails closed in both directions, without relying on its own future hosted status', async () => {
  const { ciDecision } = await import('../../scripts/baseline/ci-gate.ts');
  assert.equal(ciDecision(0, 0), 0);
  for (const code of [1, 2] as const) {
    assert.equal(ciDecision(0, code), code);
    assert.equal(ciDecision(code, 0), code);
  }
});
