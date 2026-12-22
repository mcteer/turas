import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inspect, type Source } from '../../scripts/baseline/sources.ts';

test('only case-exact regular sources within approved roots, unique identity and guide-mapped skills', () => {
  const root = mkdtempSync(join(tmpdir(), 'sources-'));
  try {
    writeFileSync(join(root, 'SKILL.md'), '---\nname: expert\n---\n');
    symlinkSync('SKILL.md', join(root, 'other.md'));
    const skill: Source = {
      id: 'expert',
      path: 'SKILL.md',
      kind: 'skill',
      owner: 'Turi',
      subject: 'expert',
    };
    const check = (rows: Source[], owner = 'Turi') => inspect(root, rows, { expert: owner }).issues;
    assert.deepEqual(check([skill]), []);
    for (const path of [
      'other.md',
      'skill.md',
      '../SKILL.md',
      'missing.md',
      '.env.local',
      '/etc/passwd',
    ])
      assert.ok(check([{ ...skill, path }]).length);
    assert.ok(check([skill, skill]).length);
    assert.ok(check([skill], 'Other').length);
    assert.ok(check([{ ...skill, id: 'other' }]).length);
  } finally {
    rmSync(root, { recursive: true });
  }
});
