import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { readProjectScope } from '../vercel-auth.ts';

/** A linked-project fixture: readProjectScope reads <cwd>/.vercel/project.json. */
function projectDir(t: TestContext): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'vercel-auth-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.vercel'), { recursive: true });
  writeFileSync(
    join(dir, '.vercel', 'project.json'),
    JSON.stringify({
      projectId: 'prj_test123',
      orgId: 'team_test456',
      projectName: 'test-project',
    }),
  );
  return dir;
}

test('only the linked project and team scope are used for authenticated CLI reads', (t) => {
  const dir = projectDir(t);
  assert.deepEqual(readProjectScope(dir), {
    teamId: 'team_test456', projectId: 'prj_test123', projectName: 'test-project',
  });
  for (const patch of [{ projectId: 'other' }, { orgId: 'person' }, { projectName: '' }]) {
    writeFileSync(join(dir, '.vercel', 'project.json'), JSON.stringify({
      projectId: 'prj_test123', orgId: 'team_test456', projectName: 'test-project', ...patch,
    }));
    assert.throws(() => readProjectScope(dir), /project scope invalid/);
  }
  assert.throws(() => readProjectScope(join(dir, 'missing')), /scope unavailable/);
});
