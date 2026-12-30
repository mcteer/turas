import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { changedPathsForCi, sourceForCi } from '../../scripts/baseline/ci-changes.ts';
import { classifyPrompts } from '../../scripts/baseline/ci-prompt.ts';

test('PR file selection uses the main merge base and rejects dirty inputs', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ci-changes-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync('/usr/bin/git', args, { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString('utf8')
      .trim();
  const put = (path: string, value: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), value);
  };
  git('init', '-q');
  git('config', 'user.name', 'Synthetic CI');
  git('config', 'user.email', 'ci@example.invalid');
  put('src/app/page.tsx', 'before');
  put('src/app/prompt.ts', 'rename content');
  put('src/app/deleted.ts', 'removed code');
  put('README.md', 'before');
  git('add', '.');
  git('commit', '-qm', 'base');
  git('update-ref', 'refs/remotes/turas-ci/main', 'HEAD');
  git('mv', 'src/app/prompt.ts', 'src/app/new.ts');
  git('rm', '-q', 'src/app/deleted.ts');
  put('src/app/page.tsx', 'after');
  put('tests/unit/new.test.ts', 'test');
  put('README.md', 'after');
  git('add', '.');
  git('commit', '-qm', 'candidate');
  const application: [string, string][] = [
    ['src/app/page.tsx', 'a'],
    ['src/app/new.ts', 'b'],
    ['tests/unit/new.test.ts', 'c'],
  ];
  // Moving instructions outside the prompt namespace still removes a prompt.
  assert.equal(classifyPrompts([], changedPathsForCi(root, application, false)).changed, true);
  assert.deepEqual(changedPathsForCi(root, application, false), [
    'README.md',
    'src/app/deleted.ts',
    'src/app/new.ts',
    'src/app/page.tsx',
    'src/app/prompt.ts',
    'tests/unit/new.test.ts',
  ]);
  assert.equal(sourceForCi(root, application, false).onProtectedMain, false);
  put('src/app/page.tsx', 'dirty');
  assert.throws(() => changedPathsForCi(root, application, false));
  git('checkout', '--', 'src/app/page.tsx');
  put('src/app/untracked.ts', 'untracked');
  assert.throws(() =>
    changedPathsForCi(root, [...application, ['src/app/untracked.ts', 'd']], false),
  );
  rmSync(join(root, 'src/app/untracked.ts'));
  git('update-ref', 'refs/remotes/turas-ci/main', 'HEAD');
  assert.equal(sourceForCi(root, application, false).onProtectedMain, true);
  assert.deepEqual(changedPathsForCi(root, application, false), [
    'README.md',
    'src/app/deleted.ts',
    'src/app/new.ts',
    'src/app/page.tsx',
    'src/app/prompt.ts',
    'tests/unit/new.test.ts',
  ]);
  put('README.md', 'docs only');
  git('add', '.');
  git('commit', '-qm', 'docs only');
  assert.equal(sourceForCi(root, application, false).onProtectedMain, false);
  assert.deepEqual(changedPathsForCi(root, application, false), ['README.md']);
  git('update-ref', 'refs/remotes/turas-ci/main', 'HEAD');
  git('update-ref', '-d', 'refs/remotes/turas-ci/main');
  assert.throws(() => changedPathsForCi(root, application, false));
});
