import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { bootstrapManagedRef } from '../bootstrap.ts';
import { FIXED_NOW, makeStore } from './host-fixture.ts';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

type Repos = { repo: string; remote: string; head1: string; head2: string };

function makeRepos(t: TestContext): Repos {
  const base = mkdtempSync(join(realpathSync(tmpdir()), 'host-bootstrap-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const remote = join(base, 'remote.git');
  git(base, 'init', '--bare', '-b', 'main', remote);
  const repo = join(base, 'work');
  git(base, 'init', '-b', 'main', repo);
  git(repo, 'config', 'user.email', 'host@test.invalid');
  git(repo, 'config', 'user.name', 'host test');
  writeFileSync(join(repo, 'one.txt'), 'one\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'one');
  const head1 = git(repo, 'rev-parse', 'HEAD').trim();
  writeFileSync(join(repo, 'two.txt'), 'two\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'two');
  const head2 = git(repo, 'rev-parse', 'HEAD').trim();
  git(repo, 'push', '-q', remote, 'main');
  return { repo, remote, head1, head2 };
}

test('rejects a malformed head', async (t) => {
  const repos = makeRepos(t);
  await assert.rejects(
    bootstrapManagedRef({
      store: makeStore(t),
      repository: repos.repo,
      remote: repos.remote,
      head: 'z'.repeat(40),
      now: () => FIXED_NOW,
    }),
    /head invalid/,
  );
});

test('without push, an absent remote ref fails closed', async (t) => {
  const repos = makeRepos(t);
  const store = makeStore(t);
  await assert.rejects(
    bootstrapManagedRef({
      store,
      repository: repos.repo,
      remote: repos.remote,
      head: repos.head1,
      now: () => FIXED_NOW,
      push: false,
    }),
    /absent or moved/,
  );
  assert.equal(store.listRefs().length, 0);
});

test('push creates the ref, pins it and leaves a private key', async (t) => {
  const repos = makeRepos(t);
  const store = makeStore(t);
  const out = await bootstrapManagedRef({
    store,
    repository: repos.repo,
    remote: repos.remote,
    head: repos.head1,
    now: () => FIXED_NOW,
    push: true,
  });
  assert.equal(out.created, true);
  assert.equal(out.pushed, true);
  assert.equal(out.head, repos.head1);
  assert.match(out.ref, /^refs\/heads\/ci\/managed\/[0-9a-f]{64}$/);
  const entry = store.findRef(out.ref);
  assert.ok(entry);
  assert.equal(entry.head, repos.head1);
  assert.equal(entry.writer, 14141920);
  assert.equal(entry.createdAt, FIXED_NOW);
  const key = lstatSync(join(store.root, 'signing-key.pem'));
  assert.ok(key.isFile());
  assert.equal(key.mode & 0o7777, 0o600);
});

test('a second bootstrap is idempotent and reuses the key', async (t) => {
  const repos = makeRepos(t);
  const store = makeStore(t);
  const deps = {
    store,
    repository: repos.repo,
    remote: repos.remote,
    head: repos.head1,
    now: () => FIXED_NOW,
    push: true,
  };
  const first = await bootstrapManagedRef(deps);
  const second = await bootstrapManagedRef(deps);
  assert.equal(first.ref, second.ref);
  assert.equal(second.created, false);
  assert.equal(second.pushed, false);
});

test('rebind moves the lane to a new head, preserving writer and registration', async (t) => {
  const repos = makeRepos(t);
  const store = makeStore(t);
  const out = await bootstrapManagedRef({
    store,
    repository: repos.repo,
    remote: repos.remote,
    head: repos.head1,
    now: () => FIXED_NOW,
    push: true,
  });
  store.rebindRef(out.ref, repos.head2);
  const entry = store.findRef(out.ref);
  assert.ok(entry);
  assert.equal(entry.head, repos.head2);
  assert.equal(entry.writer, 14141920);
  assert.equal(entry.createdAt, FIXED_NOW);
  assert.equal(store.listRefs().length, 1);
});

test('rebind validates the ref, the head, and head uniqueness', async (t) => {
  const repos = makeRepos(t);
  const store = makeStore(t);
  const out = await bootstrapManagedRef({
    store,
    repository: repos.repo,
    remote: repos.remote,
    head: repos.head1,
    now: () => FIXED_NOW,
    push: true,
  });
  await assert.rejects(async () => store.rebindRef('refs/heads/main', repos.head2), /ref invalid/);
  await assert.rejects(async () => store.rebindRef(out.ref, 'z'.repeat(40)), /head invalid/);
  await assert.rejects(
    async () => store.rebindRef(`refs/heads/ci/managed/${'9'.repeat(64)}`, repos.head2),
    /ref not registered/,
  );
  store.addRef({
    ref: `refs/heads/ci/managed/${'8'.repeat(64)}`,
    head: 'a'.repeat(40),
    writer: 14141920,
    createdAt: FIXED_NOW,
  });
  await assert.rejects(
    async () => store.rebindRef(out.ref, 'a'.repeat(40)),
    /head already registered/,
  );
  assert.equal(store.findRef(out.ref)?.head, repos.head1);
});

test('a pinned ref rejects a different head', async (t) => {
  const repos = makeRepos(t);
  const store = makeStore(t);
  await bootstrapManagedRef({
    store,
    repository: repos.repo,
    remote: repos.remote,
    head: repos.head1,
    now: () => FIXED_NOW,
    push: true,
  });
  await assert.rejects(
    bootstrapManagedRef({
      store,
      repository: repos.repo,
      remote: repos.remote,
      head: repos.head2,
      now: () => FIXED_NOW,
      push: true,
    }),
    /different head/,
  );
});
