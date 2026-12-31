import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { deepsecScan } from '../../scripts/baseline/ci-deepsec.ts';
import { buildInput } from '../../scripts/baseline/prepare.ts';
import {
  assertKnowledgeMigration,
  storageManifest,
} from '../../scripts/baseline/storage-manifest.ts';

test('only the exact fourth migration enters the storage review and stays in DeepSec', () => {
  const path = 'tests/integration/migrations/004-knowledge.sql';
  assert.ok(buildInput(path));
  assert.equal(buildInput(path.replace('knowledge', 'unreviewed')), false);
  const bytes = readFileSync(path);
  const manifest = storageManifest(process.cwd());
  assertKnowledgeMigration(manifest, bytes);
  assert.throws(() => assertKnowledgeMigration(manifest, Buffer.concat([bytes, Buffer.from(' ')])));
  const scan = deepsecScan(
    [[path, createHash('sha256').update(bytes).digest('hex')]],
    [path],
    (paths) => {
      assert.deepEqual(paths, [path]);
      return { code: 1, comment: 'fixture finding' };
    },
  );
  assert.deepEqual(scan.scanned, [path]);
  assert.equal(scan.code, 1);
});

test('foreign keys into the pinned customer schema use its declared columns', () => {
  const prior = readFileSync('tests/integration/migrations/002-customer.sql', 'utf8');
  const sql = readFileSync('tests/integration/migrations/004-knowledge.sql', 'utf8');
  const targets = Array.from(sql.matchAll(/REFERENCES customer_data\.(\w+)\(([^)]+)\)/g));
  assert.ok(targets.length > 0);
  for (const [, table, columns] of targets) {
    const start = 'CREATE TABLE customer_data.' + table + ' (';
    const definition = prior.split(start)[1]?.split(');')[0];
    assert.ok(definition, table);
    for (const column of columns.split(','))
      assert.match(definition, new RegExp('\\b' + column.trim() + '\\s+uuid\\b'), table);
  }
});

test('only named research and delivery migrations are admitted and DeepSec receives each', () => {
  for (const path of [
    'tests/integration/migrations/005-research.sql',
    'tests/integration/migrations/006-research-followups.sql',
    'tests/integration/migrations/007-delivery.sql',
  ]) {
    assert.ok(buildInput(path));
    assert.equal(buildInput(path.replace(/research|delivery/, 'other')), false);
    const digest = createHash('sha256').update('select 5').digest('hex');
    const scan = deepsecScan([[path, digest]], [path], (paths) => {
      assert.deepEqual(paths, [path]);
      return { code: 1, comment: 'fixture finding' };
    });
    assert.deepEqual(scan.scanned, [path]);
    assert.equal(scan.code, 1);
  }
});
