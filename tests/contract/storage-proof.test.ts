import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { digest } from '../../scripts/baseline/evidence.ts';
import { assertNpmLauncher, assertPackage, sourceEntries } from '../../scripts/baseline/prepare.ts';
import { compareStarts, finalize, reviewedInputs } from '../../scripts/baseline/proofs.ts';
import {
  assertFollowupsMigration,
  assertFrozen,
  assertMigration,
  assertResearchMigration,
  livePackage,
  storageManifest,
} from '../../scripts/baseline/storage-manifest.ts';
import { seedDigest } from '../integration/fixtures.ts';
import { example } from '../integration/storage.test.ts';

test('independent oracle rejects aliases, stale, incomplete or nonmatching starts and cleanup', () => {
  const a = example('a'),
    b = example('b');
  const starts = compareStarts(a, b, a.manifest);
  const clean = [a, b].map((x) => ({
    manifest: x.manifest,
    id: `clean-${x.run}`,
    start: x.id,
    case: x === a ? 'cleanup-a' : 'cleanup-b',
    run: x.run,
    target: x.target,
    verified: true,
    controls: true,
    remaining: 0,
  }));
  assert.doesNotThrow(() => finalize(starts, clean));
  for (const patch of [
    { id: a.id },
    { target: a.target },
    { run: a.run },
    { receipt: a.receipt },
    { migration: '0'.repeat(64) },
    { seed: 'a'.repeat(64) },
    { empty: false },
    { roles: false },
    { postgres: 17 },
    { extension: '0.8.6' },
    { workerProcess: false },
    { count: 2 },
    { vector: [0, 0, 0] },
    { bytes: 'BIRCH' },
    { result: 'queued' },
    { denials: [] },
    {
      denials: [
        ...b.denials.slice(0, -1),
        { scenario: 'delayed', response: 'unavailable', receipt: 'leak' },
      ],
    },
    { allowed: ['Admin', 'Partner'] },
    { length: 4 },
    { manifest: { version: 2, digest: a.manifest.digest } },
  ])
    assert.throws(() => compareStarts(a, { ...b, ...patch }, a.manifest));
  for (const field of ['migration', 'seed']) {
    const wrong = { [field]: 'c'.repeat(64) };
    assert.throws(() => compareStarts({ ...a, ...wrong }, { ...b, ...wrong }, a.manifest));
  }
  assert.throws(() => compareStarts(a, b, { version: 1, digest: 'f'.repeat(64) }));
  for (const patch of [
    { id: clean[0].id },
    { manifest: { version: 1, digest: '0'.repeat(64) } },
    { run: a.run },
    { target: a.target },
    { remaining: 1 },
    { verified: false },
    { controls: false },
  ])
    assert.throws(() => finalize(starts, [clean[0], { ...clean[1], ...patch }]));
  assert.throws(() =>
    finalize(starts, [
      { ...clean[0], case: 'cleanup-b' },
      { ...clean[1], case: 'cleanup-a' },
    ]),
  );
  assert.throws(() => finalize(starts, clean.slice(0, 1)));
});

test('the active storage graph resolves from the clean package without a target', () => {
  assert.equal(seedDigest, reviewedInputs.seed);
  assert.equal(
    createHash('sha256')
      .update(readFileSync('tests/integration/migrations/001-baseline.sql'))
      .digest('hex'),
    reviewedInputs.migration,
  );
  const approved = digest(sourceEntries('.', true));
  assertPackage(approved);
  if (process.env.npm_execpath) assertNpmLauncher();
  else assert.throws(() => assertNpmLauncher());
  assert.throws(() => assertPackage('f'.repeat(64)));
  const snapshot = storageManifest();
  assert.deepEqual(livePackage(), { input: approved, storage: snapshot.digest });
  assert.match(snapshot.digest, /^[a-f0-9]{64}$/);
  assertFrozen(snapshot);
  assert.throws(() => assertFrozen({ ...snapshot, version: 2 }));
});

test('freeze includes transitive code, policy, tools, seeds, SQL, dispatcher and oracle, never isolated handoff', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'freeze-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (file: string, text: string) => {
    const p = join(root, file);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
  };
  const config = JSON.stringify({
    type: 'module',
    engines: { node: '24.24.0', npm: '11.21.3' },
    packageManager: 'npm@11.21.3',
    scripts: { 'test:storage': 'node tests/integration/dispatch.ts' },
  });
  const inputs = new Map([
    ['package.json', config],
    ['package-lock.json', '{}'],
    ['tsconfig.json', '{}'],
    ['tests/integration/dispatch.ts', `import './storage.ts';import('./handoff.ts' as string)`],
    ['tests/integration/storage.ts', `import './policy.ts'`],
    ['tests/integration/policy.ts', `import '../../src/server/rules.ts'`],
    ['src/server/rules.ts', "import '../view/contracts.ts'"],
    ['src/view/contracts.ts', 'export {}'],
    ['tests/integration/migrations/001-baseline.sql', 'select 1'],
    ['tests/integration/migrations/002-customer.sql', 'select 2'],
    ['tests/integration/migrations/003-runtime.sql', 'select 3'],
    ['tests/integration/migrations/004-knowledge.sql', 'select 4'],
    ...[
      'tests/contract/cases',
      'tests/contract/storage-proof.test',
      'tests/integration/storage.test',
      'tests/integration/fixtures',
      'tests/integration/data-run',
      'tests/integration/data-fixtures',
      'tests/integration/data-proof',
      'src/worker/data-delivery',
      'src/worker/main',
      'src/worker/child',
      'tests/integration/background',
      'scripts/baseline/storage-manifest',
      'scripts/baseline/proofs',
    ].map((x) => [`${x}.ts`, 'export {}'] as [string, string]),
  ] as [string, string][]);
  for (const [p, text] of inputs) put(p, text);
  for (const [name, version] of [
    ['pg', '8.23.1'],
    ['gpt-tokenizer', '4.1.2'],
    ['typescript', '6.0.3'],
  ])
    put(`node_modules/${name}/package.json`, JSON.stringify({ name, version }));
  const frozen = storageManifest(root);
  const codec = 'src/worker/knowledge-tokenizer.ts';
  const exact = "import { encode } from 'gpt-tokenizer/encoding/cl100k_base'";
  for (const [file, source] of [
    [codec, exact.replace('cl100k_base', 'o200k_base')],
    [codec, "import('gpt-tokenizer/encoding/cl100k_base')"],
    ['src/server/other.ts', exact],
  ] as const) {
    put(file, source);
    assert.throws(() => storageManifest(root));
    rmSync(join(root, file));
  }
  put(codec, exact);
  assert.throws(() => storageManifest(root), /tokenizer lock/);
  rmSync(join(root, codec));
  put('src/view/contracts.ts', "import './runtime.ts'");
  put('src/view/runtime.ts', 'export {}');
  assert.throws(() => storageManifest(root), /unapproved storage dependency/);
  put('src/view/contracts.ts', 'export {}');
  for (const name of ['pg', 'typescript', 'gpt-tokenizer']) {
    const file = `node_modules/${name}/package.json`;
    const original = readFileSync(join(root, file), 'utf8');
    put(file, JSON.stringify({ name, version: '0.0.0' }));
    assert.throws(() => assertFrozen(frozen, root));
    put(file, original);
  }
  assert.equal(frozen.version, 1);
  assertMigration(frozen, Buffer.from('select 1'), root);
  assert.throws(() => assertMigration(frozen, Buffer.from('select 2'), root));
  const { assertDataMigration, assertRuntimeMigration } = await import(
    '../../scripts/baseline/storage-manifest.ts'
  );
  assertDataMigration(frozen, Buffer.from('select 2'), root);
  assertRuntimeMigration(frozen, Buffer.from('select 3'), root);
  for (const sql of ['', 'select 1', 'select 2', 'select 3;'])
    assert.throws(() => assertRuntimeMigration(frozen, Buffer.from(sql), root));
  for (const sql of ['', 'select 1', 'select 2;'])
    assert.throws(() => assertDataMigration(frozen, Buffer.from(sql), root));
  const data = 'tests/integration/migrations/002-customer.sql';
  const research = 'tests/integration/migrations/005-research.sql';
  const trial = 'tests/integration/research-postgres.ts';
  assert.throws(() => assertResearchMigration(frozen, Buffer.from('select 5'), root));
  put(research, 'select 5');
  assert.throws(() => storageManifest(root));
  put(trial, 'export {}');
  const upgraded = storageManifest(root);
  assertResearchMigration(upgraded, Buffer.from('select 5'), root);
  assert.throws(() => assertResearchMigration(upgraded, Buffer.from('select 4'), root));
  assert.throws(() => assertResearchMigration(frozen, Buffer.from('select 5'), root));
  const next = 'tests/integration/migrations/006-research-followups.sql';
  const probe = 'tests/integration/followups-postgres.ts';
  put(next, 'select 6');
  assert.throws(() => storageManifest(root));
  put(probe, 'export {}');
  const latest = storageManifest(root);
  assertFollowupsMigration(latest, Buffer.from('select 6'), root);
  assert.throws(() => assertFollowupsMigration(latest, Buffer.from('select 7'), root));
  assert.throws(() => assertFollowupsMigration(upgraded, Buffer.from('select 6'), root));
  const delivery = 'tests/integration/migrations/007-delivery.sql';
  const rehearsal = 'tests/integration/delivery-postgres.ts';
  put(delivery, 'select 7');
  assert.throws(() => storageManifest(root));
  put(rehearsal, 'export {}');
  const current = storageManifest(root);
  const { assertDeliveryMigration } = await import('../../scripts/baseline/storage-manifest.ts');
  assertDeliveryMigration(current, Buffer.from('select 7'), root);
  assert.throws(() => assertDeliveryMigration(latest, Buffer.from('select 7'), root));
  assert.throws(() => assertDeliveryMigration(current, Buffer.from('select 6'), root));
  rmSync(join(root, next));
  rmSync(join(root, probe));
  assert.throws(() => storageManifest(root));
  put(next, 'select 6');
  put(probe, 'export {}');
  rmSync(join(root, delivery));
  assert.throws(() => storageManifest(root));
  rmSync(join(root, rehearsal));
  assert.deepEqual(storageManifest(root), latest);
  rmSync(join(root, next));
  assert.throws(() => storageManifest(root));
  rmSync(join(root, probe));
  assert.deepEqual(storageManifest(root), upgraded);
  rmSync(join(root, research));
  assert.throws(() => storageManifest(root));
  rmSync(join(root, trial));
  assert.deepEqual(storageManifest(root), frozen);
  const extra = 'tests/integration/migrations/003-unreviewed.sql';
  put(extra, 'select 3');
  assert.throws(() => storageManifest(root));
  rmSync(join(root, extra));
  rmSync(join(root, data));
  assert.throws(() => storageManifest(root));
  put('linked.sql', 'select 2');
  symlinkSync(join(root, 'linked.sql'), join(root, data));
  assert.throws(() => storageManifest(root));
  rmSync(join(root, data));
  put(data, 'select 1');
  assert.throws(() => assertDataMigration(frozen, Buffer.from('select 1'), root));
  put(data, 'select 2');
  put('README.md', 'prose');
  put('tests/integration/handoff.ts', 'export {}');
  assertFrozen(frozen, root);
  for (const [file, text] of inputs) {
    put(file, `${text} `);
    assert.throws(() => assertFrozen(frozen, root), file);
    put(file, text);
  }
  for (const unknown of [
    `import './missing.ts'`,
    `import('unknown')`,
    `import(name)`,
    `require(dynamicName)`,
    `export * from './absent.ts'`,
    `import 'node:nonexistent'`,
    `import './handoff.ts'`,
    `import '../../.env.local'`,
  ]) {
    put('tests/integration/policy.ts', unknown);
    assert.throws(() => storageManifest(root));
  }
  put('tests/integration/policy.ts', inputs.get('tests/integration/policy.ts') ?? '');
  assertFrozen(frozen, root);
  put(
    'package.json',
    JSON.stringify({
      ...JSON.parse(config),
      scripts: { ...JSON.parse(config).scripts, 'pretest:storage': 'node extra.js' },
    }),
  );
  assert.throws(() => storageManifest(root));
  put('package.json', config);
  const { repeatSample } = await import('../integration/storage.ts');
  const calls: string[] = [];
  const check = () => assertFrozen(frozen, root);
  const drift = () => put('tests/integration/fixtures.ts', '// changed after B');
  const reset = async () => {
    calls.push('reset');
    drift();
  };
  const reseed = async () => {
    calls.push('reseed');
  };
  await assert.rejects(async () => repeatSample(check, reset, reseed));
  assert.deepEqual(calls, ['reset']);
  await assert.rejects(async () => repeatSample(check, reset, reseed));
  assert.deepEqual(calls, ['reset']);
  // Cleanup has separate authority and retained reviewed inputs; candidate drift cannot authorize or cancel it.
  const { cleanup } = await import('../integration/cleanup.ts');
  await cleanup({
    check: () => {
      assert.equal(calls.includes('reseed'), false);
    },
    exclusive: (fn) => fn(),
    verifyOwners: async () => {},
    journal: () => {},
    removeRows: async () => {
      calls.push('rows');
    },
    removeFiles: () => {
      calls.push('files');
    },
    verifyClean: async () => {},
  });
  assert.deepEqual(calls, ['reset', 'rows', 'files']);
});
