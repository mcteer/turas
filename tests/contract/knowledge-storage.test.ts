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
