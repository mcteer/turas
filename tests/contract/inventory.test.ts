import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inventory } from '../../scripts/baseline/inventory.ts';
import { inspect } from '../../scripts/baseline/sources.ts';

test('new inputs remain candidates; missing files and altered mirrors do not replace originals', () => {
  const root = mkdtempSync(join(tmpdir(), 'inventory-'));
  try {
    const list = ['AGENTS', 'journey', 'copy', 'services', 'mirror'].map((id, i) => ({
      id,
      path: `${id}.md`,
      kind: 'document',
      owner: 'maintainer',
      subject: id,
      mirrorOf: i === 2 ? 'journey' : i === 4 ? 'services' : undefined,
    }));
    for (const item of list) writeFileSync(join(root, item.path), 'original');
    const result = inspect(root, list, {});
    assert.deepEqual(result.issues, []);
    assert.equal(inventory(result).status, 'candidate');
    assert.equal(inventory(result, result.records).status, 'matched');
    rmSync(join(root, 'AGENTS.md'));
    writeFileSync(join(root, 'copy.md'), 'altered');
    writeFileSync(join(root, 'mirror.md'), 'altered');
    const changed = inspect(root, list, {});
    assert.equal(changed.issues.length, 3);
    assert.equal(inventory(changed, result.records).status, 'blocked');
    assert.equal(readFileSync(join(root, 'journey.md'), 'utf8'), 'original');
  } finally {
    rmSync(root, { recursive: true });
  }
});

test('the isolated agent tree participates in lint and type checking before activation', () => {
  const config = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
  assert.ok(config('tsconfig.json').include.includes('agent/**/*.ts'));
  assert.equal(config('package.json').scripts.lint, 'biome check .');
  const scope = config('biome.json').files.includes;
  for (const root of ['src', 'scripts', 'tests', 'agent']) assert.ok(scope.includes(`${root}/**`));
  assert.ok(scope.includes('next.config.ts'));
});
