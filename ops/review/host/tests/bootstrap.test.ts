import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { bootstrapManagedRef, planManagedDispatch, verifyManagedRef } from '../bootstrap.ts';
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
    pulls: [],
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
    pulls: [],
  };
  const first = await bootstrapManagedRef(deps);
  // A second push would fail even if Git considered the ref up to date.
  git(repos.repo, 'remote', 'add', 'verify-only', repos.remote);
  git(repos.repo, 'remote', 'set-url', '--push', 'verify-only', join(repos.repo, 'absent.git'));
  const second = await bootstrapManagedRef({ ...deps, remote: 'verify-only' });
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
    pulls: [],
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
    pulls: [],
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
    pulls: [],
  });
  await assert.rejects(
    bootstrapManagedRef({
      store,
      repository: repos.repo,
      remote: repos.remote,
      head: repos.head2,
      now: () => FIXED_NOW,
      push: true,
      pulls: [],
    }),
    /different head/,
  );
});

const ref = `refs/heads/ci/managed/${'e'.repeat(64)}`;
const branch = ref.slice('refs/heads/'.length);
const head = '1'.repeat(40);
const previous = '2'.repeat(40);
const base = '3'.repeat(40);
const pull = { number: 9, branch, head, base };
const current = { ref, head, base, pr: 9, remoteHead: head, pulls: [pull] };

test('preflight and authenticated PR binding share the sole managed branch and one dispatch', () => {
  const preflight = { ref, head, pr: null, remoteHead: null, pulls: [] };
  assert.deepEqual(planManagedDispatch(preflight), {
    ref,
    branch,
    head,
    pr: null,
    action: 'create',
  });
  assert.equal(planManagedDispatch({ ...preflight, remoteHead: head }).action, 'reuse');
  assert.deepEqual(planManagedDispatch(current), { ref, branch, head, pr: 9, action: 'reuse' });
  assert.equal(
    planManagedDispatch({ ...current, remoteHead: previous, pulls: [{ ...pull, head: previous }] })
      .action,
    'advance',
  );
});

test('rejects a conflicting PR branch, same-head different PR, and ambiguous or stale bindings', () => {
  for (const invalid of [
    { ...current, ref: 'refs/heads/main' },
    { ...current, pr: 0 },
    { ...current, base: undefined },
    { ...current, base: previous },
    { ...current, pulls: [{ ...pull, base: 'stale' }] },
    { ...current, pr: null },
    { ...current, pr: 10 },
    { ...current, remoteHead: null },
    { ...current, remoteHead: previous },
    { ...current, pulls: [] },
    { ...current, pulls: [{ ...pull, branch: 'another' }] },
    { ...current, pulls: [pull, { ...pull, number: 10, branch: 'another' }] },
    { ...current, pulls: [pull, { ...pull, number: 10, head: previous }] },
    { ...current, pulls: [pull, pull] },
    { ...current, pr: null, remoteHead: null, pulls: [{ ...pull, branch: 'another' }] },
    {
      ...current,
      remoteHead: previous,
      pulls: [
        { ...pull, head: previous },
        { ...pull, number: 10, branch: 'another' },
      ],
    },
  ])
    assert.throws(() => planManagedDispatch(invalid));
});

test('registered lane verification never republishes, moves a pin or changes admission', async (t) => {
  const { repo: repository, remote, head1, head2 } = makeRepos(t);
  const store = makeStore(t);
  const deps = {
    store,
    repository,
    remote,
    head: head1,
    now: () => FIXED_NOW,
    push: true,
    pulls: [],
  };
  const first = await bootstrapManagedRef(deps);
  const pins = store.listRefs();
  const route = { store, repository, remote, ref: first.ref, head: head1, pr: null, pulls: [] };
  assert.equal((await verifyManagedRef(route)).action, 'reuse');
  const bound = {
    ...route,
    pr: 9,
    base,
    pulls: [{ number: 9, base, branch: first.ref.slice('refs/heads/'.length), head: head1 }],
  };
  assert.equal((await verifyManagedRef(bound)).action, 'reuse');
  assert.equal((await verifyManagedRef({ ...bound, head: head2 })).action, 'advance');
  assert.deepEqual(store.listRefs(), pins);
  assert.equal(store.loadGrant(), null);
  assert.equal(git(repository, 'ls-remote', remote, first.ref).trim(), `${head1}\t${first.ref}`);
  git(repository, 'push', '-q', remote, `${head2}:${first.ref}`);
  await assert.rejects(
    verifyManagedRef({ ...bound, head: head2, pulls: [{ ...bound.pulls[0], head: head2 }] }),
    /registered|moved/,
  );
  await assert.rejects(bootstrapManagedRef(deps), /moved|different/);
  assert.deepEqual(store.listRefs(), pins);
});

test('unregistered remote head is neither adopted nor advanced by bootstrap', async (t) => {
  const { repo: repository, remote, head1, head2 } = makeRepos(t);
  const store = makeStore(t);
  const deps = {
    store,
    repository,
    remote,
    head: head1,
    now: () => FIXED_NOW,
    push: true,
    pulls: [],
  };
  const first = await bootstrapManagedRef(deps);
  const unregistered = { ...store, listRefs: () => [], findRef: () => null };
  for (const candidate of [head1, head2]) {
    await assert.rejects(
      bootstrapManagedRef({ ...deps, store: unregistered, head: candidate }),
      /unregistered/,
    );
    assert.equal(git(repository, 'ls-remote', remote, first.ref).trim(), `${head1}\t${first.ref}`);
  }
});

test('bootstrap fails before publishing without a snapshot or with a conflicting PR', async (t) => {
  const { repo: repository, remote, head1 } = makeRepos(t);
  const store = makeStore(t);
  const deps = { store, repository, remote, head: head1, now: () => FIXED_NOW, push: true };
  await assert.rejects(bootstrapManagedRef(deps), /snapshot/);
  await assert.rejects(
    bootstrapManagedRef({ ...deps, pulls: [{ number: 9, base, branch: 'other', head: head1 }] }),
    /conflict/,
  );
  await assert.rejects(bootstrapManagedRef({ ...deps, pr: 9, base, pulls: [] }), /binding/);
  assert.equal(git(repository, 'ls-remote', remote, 'refs/heads/ci/managed/*'), '');
  assert.deepEqual(store.listRefs(), []);
});

test('one named remote cannot silently dispatch to two push destinations', async (t) => {
  const { repo: repository, remote, head1 } = makeRepos(t);
  git(repository, 'remote', 'add', 'origin', remote);
  git(repository, 'remote', 'set-url', '--add', '--push', 'origin', remote);
  git(repository, 'remote', 'set-url', '--add', '--push', 'origin', remote);
  await assert.rejects(
    bootstrapManagedRef({
      store: makeStore(t),
      repository,
      head: head1,
      now: () => FIXED_NOW,
      push: true,
      pulls: [],
    }),
    /destination/,
  );
  assert.equal(git(repository, 'ls-remote', remote, 'refs/heads/ci/managed/*'), '');
});

test('mutating caller options cannot promote a read into a push', async (t) => {
  const { repo: repository, remote, head1 } = makeRepos(t);
  const deps = {
    store: makeStore(t),
    repository,
    remote,
    head: head1,
    now: () => FIXED_NOW,
    push: false,
    pulls: [],
  };
  const check = bootstrapManagedRef(deps);
  deps.push = true;
  await assert.rejects(check, /absent or moved/);
  assert.equal(git(repository, 'ls-remote', remote, 'refs/heads/ci/managed/*'), '');
});
