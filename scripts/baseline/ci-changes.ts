import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const canonicalRepository = 'https://github.com/mcteer/turas.git';
const mainRef = 'refs/remotes/turas-ci/main';
const sha = /^[0-9a-f]{40}$/;

function entries(output: Buffer) {
  assert.ok(output.length === 0 || output.at(-1) === 0);
  return output.length ? output.subarray(0, -1).toString('utf8').split('\0') : [];
}

/** Read a Git result without relaying repository-controlled diagnostics. */
function git(root: string, home: string, args: string[], timeout = 15_000) {
  const result = spawnSync(
    '/usr/bin/git',
    [
      '-c',
      'protocol.ext.allow=never',
      '-c',
      'protocol.file.allow=never',
      '-c',
      'protocol.ssh.allow=never',
      ...args,
    ],
    {
      cwd: root,
      env: {
        NODE_ENV: 'production',
        PATH: '/usr/bin:/bin',
        HOME: home,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
      },
      timeout,
      maxBuffer: 2_097_152,
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  );
  assert.equal(result.status, 0, 'candidate Git comparison unavailable');
  return result.stdout as Buffer;
}

/** Resolve the protected main identity and changed paths from the same Git read.
 * A missing base, shallow-history failure or dirty/untracked input blocks CI. */
export function sourceForCi(root: string, application: [string, string][], fetchMain = true) {
  const home = mkdtempSync(join(tmpdir(), 'turas-ci-git-'));
  try {
    const head = git(root, home, ['rev-parse', '--verify', 'HEAD']).toString('utf8').trim();
    assert.match(head, sha);
    git(root, home, ['diff', '--quiet', 'HEAD', '--']);
    const tracked = new Set(
      entries(git(root, home, ['ls-tree', '-r', '--name-only', '-z', 'HEAD'])),
    );
    assert.ok(
      application.every(([path]) => tracked.has(path)),
      'untracked application input',
    );
    if (fetchMain) {
      const shallow = git(root, home, ['rev-parse', '--is-shallow-repository'])
        .toString('utf8')
        .trim();
      assert.ok(shallow === 'true' || shallow === 'false');
      git(
        root,
        home,
        [
          'fetch',
          '--no-tags',
          '--force',
          ...(shallow === 'true' ? ['--unshallow'] : []),
          canonicalRepository,
          `+refs/heads/main:${mainRef}`,
        ],
        90_000,
      );
    }
    const main = git(root, home, ['rev-parse', '--verify', mainRef]).toString('utf8').trim();
    assert.match(main, sha);
    const base = git(root, home, ['merge-base', head, main]).toString('utf8').trim();
    assert.match(base, sha);
    // On main itself, review the new commit. A feature PR uses the merge base.
    const from =
      base === head ? git(root, home, ['rev-parse', 'HEAD^']).toString('utf8').trim() : base;
    assert.match(from, sha);
    return {
      changedPaths: entries(
        git(root, home, ['diff', '--name-only', '-z', '--find-renames', from, head, '--']),
      ),
      onProtectedMain: head === main,
    };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** Select PR code against its merge base, or the new commit on protected main. */
export function changedPathsForCi(root: string, application: [string, string][], fetchMain = true) {
  return sourceForCi(root, application, fetchMain).changedPaths;
}
