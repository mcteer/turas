import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateEnvelopeMetadata } from '../integration/admission.ts';
import { operations, type ProtectedCase } from '../integration/run.ts';
import { offline } from './offline.ts';

const zero = { connections: 0, writes: 0, files: 0 };
const admit = (request: unknown, grant: unknown) =>
  validateEnvelopeMetadata({ request, grant, credentialRoot: '/synthetic/credentials' });

// Run the real command in a credential-free process without write or child-process privileges.
function invoke(...args: string[]) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const result = spawnSync(
    process.execPath,
    ['--permission', `--allow-fs-read=${root}`, 'tests/integration/dispatch.ts', ...args],
    {
      cwd: root,
      env: Object.create(null),
      encoding: 'utf8',
      timeout: 5000,
      killSignal: 'SIGKILL',
      input: JSON.stringify({ approved: true, actor: 'operator', marker: 'private-marker' }),
    },
  );
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.doesNotMatch(result.stdout + result.stderr, /private-marker/);
  return result;
}

test('only denials runs offline; unknown routes, extra options and caller-supplied approval fail closed', () => {
  for (const args of [
    [],
    ['--case', 'private-marker'],
    ['--case', 'denials', '--case', 'fresh-a'],
    ['--case', 'fresh-a', '--url', 'private-marker'],
  ]) {
    assert.equal(invoke(...args).status, 2);
  }
  for (const name of [
    'fresh-a',
    'fresh-b',
    'recovery-a',
    'cleanup-a',
    'cleanup-b',
    'handoff-a',
    'read-a',
    'cleanup-handoff-a',
  ]) {
    assert.equal(invoke('--case', name).status, 2, name);
  }
  const result = invoke('--case', 'denials');
  assert.equal(result.status, 0);
  const report = JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '');
  assert.equal(report.command, 'denials');
  assert.equal(report.status, 'pass');
});

test('an IPC message cannot admit a worker without the isolated owner descriptor', async () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const child = fork(new URL('../integration/worker.ts', import.meta.url), ['fresh-a'], {
    cwd: root,
    env: Object.create(null),
    execArgv: ['--permission', `--allow-fs-read=${root}`],
    stdio: ['ignore', 'pipe', 'pipe', 'ignore', 'ipc'],
    timeout: 5000,
    killSignal: 'SIGKILL',
  });
  let output = '';
  child.stdout?.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr?.on('data', (chunk) => {
    output += chunk;
  });
  const closed = once(child, 'close');
  child.send({ job: { actor: 'private-marker' }, file: {}, approved: true });
  const [code, signal] = await closed;
  assert.equal(signal, null);
  assert.equal(code, 1);
  assert.equal(output, '');
});

test('a well-bound synthetic reset reaches all three effect counters', async () => {
  const h = offline();
  await h.reset(h.request, h.grant);
  assert.ok(h.effects.connections > 0 && h.effects.writes > 0 && h.effects.files > 0);
});

test('missing settings, wrong run, stale or incomplete authority prevent any connection or reset', async () => {
  const h = offline();
  const { request, grant } = h;
  for (const invalid of [
    undefined,
    null,
    {},
    'private-marker',
    { ...request, run: 'other-run' },
    { ...request, actor: 'other-actor' },
    { ...request, name: 'unknown' },
  ]) {
    await assert.rejects(h.reset(invalid, grant));
    assert.deepEqual(h.effects, zero);
  }
  for (const invalid of [
    undefined,
    {},
    { ...grant, expires: Date.now() - 1 },
    { ...grant, operations: ['read'] },
    { ...grant, aliases: { A: grant.aliases.A, B: grant.aliases.A } },
  ]) {
    await assert.rejects(h.reset(request, invalid));
    assert.deepEqual(h.effects, zero);
  }
});

test('requests cannot override the owner grant or inject protected settings', async () => {
  const h = offline();
  for (const patch of [
    { operations: [...h.grant.operations, 'extension'] },
    { nextAssignmentRevision: 3 },
    { assignmentRevision: 2 },
    { manifest: h.grant.manifest },
    { expires: Date.now() + 99999 },
    { start: 'other' },
    { credentialRoot: '/private-marker' },
    { credentials: {} },
    { uid: 42 },
    { targetOverride: true },
  ]) {
    await assert.rejects(h.reset({ ...h.request, ...patch }, h.grant));
    assert.deepEqual(h.effects, zero);
  }
});

test('only exact grant records and a newly authorized recovery revision are admitted', async () => {
  const h = offline();
  const { grant, request } = h;
  for (const patch of [
    { additional: true },
    { aliases: { ...grant.aliases, C: grant.aliases.A } },
    { manifest: { ...grant.manifest, path: 'unknown' } },
    { operations: [...grant.operations, 'read'] },
    { operations: [...grant.operations, 'extension'] },
    { verified: ['fresh-a'] },
    { verified: ['fresh-a', 'fresh-b', false] },
    { uid: 0 },
    { assignmentRevision: 0 },
    { nextAssignmentRevision: undefined },
    { nextAssignmentRevision: 1 },
    { nextAssignmentRevision: 1.5 },
    { nextAssignmentRevision: 2147483648 },
  ]) {
    await assert.rejects(h.reset(request, { ...grant, ...patch }));
    assert.deepEqual(h.effects, zero);
  }
  const { nextAssignmentRevision: _, ...withoutRevision } = grant;
  await assert.rejects(h.reset(request, withoutRevision));
  assert.deepEqual(h.effects, zero);
});

test('each protected case accepts only its operations, revision and matching destination', () => {
  const { request, grant } = offline();
  const { nextAssignmentRevision: _, ...base } = grant;
  const expected = {
    'fresh-a': ['migrate', 'seed', 'worker', 'read', 'revoke'],
    'fresh-b': ['migrate', 'seed', 'worker', 'read', 'revoke'],
    'recovery-a': ['seed', 'worker', 'read', 'revoke', 'reset'],
    'cleanup-a': ['cleanup'],
    'cleanup-b': ['cleanup'],
    'handoff-a': ['seed', 'worker'],
    'read-a': ['read'],
    'cleanup-handoff-a': ['cleanup'],
  } satisfies Record<ProtectedCase, string[]>;
  assert.deepEqual(Object.keys(operations).sort(), Object.keys(expected).sort());
  for (const [name, permissions] of Object.entries(expected)) {
    const target = name === 'fresh-b' || name === 'cleanup-b' ? grant.aliases.B : grant.aliases.A;
    const input = { ...request, name, target };
    const approval = {
      ...base,
      name,
      operations: permissions,
      isolatedHost: target.host,
      verified: ['fresh-a', 'fresh-b', 'BASE03', 'BASE04', 'cleanup-a', 'cleanup-b', 'handoff-a'],
      ...(name === 'recovery-a' ? { nextAssignmentRevision: 2 } : {}),
    };
    assert.doesNotThrow(() => admit(input, approval), name);
    assert.throws(() => admit(input, { ...approval, operations: approval.operations.slice(1) }));
    const extended = { ...approval, operations: [...approval.operations, 'extension'] };
    if (name.startsWith('fresh-')) assert.doesNotThrow(() => admit(input, extended));
    else assert.throws(() => admit(input, extended));
    if (name !== 'recovery-a')
      assert.throws(() => admit(input, { ...approval, nextAssignmentRevision: 2 }));
    if (['fresh-b', 'recovery-a', 'handoff-a', 'read-a'].includes(name))
      assert.throws(() => admit(input, { ...approval, verified: [] }));
  }
});

test('OrbStack admits only the two distinct pinned local containers, never a mixed or reordered pair', () => {
  const { request, grant } = offline();
  const local = (name: 'A' | 'B') => {
    const prefix = name.toLowerCase().repeat(32);
    return {
      ...grant.aliases[name],
      project: 'orbstack',
      branch: `${prefix}${'0'.repeat(32)}`,
      id: prefix,
      endpoint: prefix,
      host: `turas-${prefix}.invalid`,
      database: `turas_${name.toLowerCase()}`,
      roles: { migrator: 'turas_migrator', worker: 'turas_worker', reader: 'turas_reader' },
    };
  };
  const A = local('A'),
    B = local('B');
  const check = (a: typeof A, b: typeof B) =>
    admit({ ...request, target: a }, { ...grant, aliases: { A: a, B: b }, isolatedHost: a.host });
  assert.doesNotThrow(() => check(A, B));
  const { nextAssignmentRevision: _, ...base } = grant;
  assert.doesNotThrow(() =>
    admit(
      { ...request, target: B, name: 'fresh-b' },
      {
        ...base,
        aliases: { A, B },
        name: 'fresh-b',
        operations: [...operations['fresh-b']],
        isolatedHost: B.host,
      },
    ),
  );
  assert.throws(() => check(grant.aliases.A, B));
  assert.throws(() => check(A, grant.aliases.B));
  assert.throws(() => check(B, A));
  assert.throws(() =>
    check(A, { ...B, branch: A.branch, host: A.host, id: A.id, endpoint: A.endpoint }),
  );
  for (const patch of [
    { project: 'OrbStack' },
    { branch: A.branch.slice(1) },
    { branch: A.branch.toUpperCase() },
    { branch: `${A.branch.slice(0, 63)}g` },
    { branch: `1${A.branch.slice(1)}` },
    { id: A.branch },
    { endpoint: A.branch },
    { host: 'localhost' },
    { host: '127.0.0.1' },
    { host: `${A.host}.` },
    { database: 'turas_b' },
    { database: 'other' },
    { roles: { ...A.roles, reader: 'reader' } },
    { roles: { ...A.roles, migrator: 'turas_worker', worker: 'turas_migrator' } },
    { tls: 'disable' },
    { pooled: true },
    { ca: '/tmp/untrusted' },
  ])
    assert.throws(() => check({ ...A, ...patch } as typeof A, B));
});

test('supervisor envelope cannot alias either run root, journal or the package with credentials', () => {
  const { request, grant } = offline();
  const envelope = { request, grant, credentialRoot: '/synthetic/credentials' };
  assert.doesNotThrow(() => validateEnvelopeMetadata(envelope));
  assert.throws(() => validateEnvelopeMetadata({ ...envelope, operations: ['extension'] }));
  assert.throws(() => validateEnvelopeMetadata({ request, grant }));
  for (const credentialRoot of [
    process.cwd(),
    '/synthetic',
    '../outside',
    '/synthetic/a/../b',
    ...Object.values(grant.aliases).flatMap((t) => [
      t.root,
      t.journal,
      `${t.root}/roles`,
      `${t.journal}/roles`,
      t.root.toUpperCase(),
    ]),
  ]) {
    assert.throws(() => validateEnvelopeMetadata({ ...envelope, credentialRoot }));
  }
  for (const root of [
    grant.aliases.A.root,
    grant.aliases.A.journal,
    `${grant.aliases.A.root}/child`,
  ]) {
    const B = { ...grant.aliases.B, root };
    assert.throws(() =>
      validateEnvelopeMetadata({
        ...envelope,
        grant: { ...grant, aliases: { ...grant.aliases, B } },
      }),
    );
  }
});

test('a live, shared, unverified, pooled or unsafe target is forbidden even when both records agree', async () => {
  const h = offline();
  const { request, grant } = h;
  for (const patch of [
    { kind: 'live' },
    { kind: 'shared' },
    { kind: 'unknown' },
    { pooled: true },
    { tls: 'disable' },
    { root: '../private-marker' },
    { options: 'private-marker' },
    { host: `${request.target.endpoint}-pooler.example.invalid` },
  ]) {
    const target = { ...request.target, ...patch };
    await assert.rejects(
      h.reset({ ...request, target }, { ...grant, aliases: { ...grant.aliases, A: target } }),
    );
    assert.deepEqual(h.effects, zero);
  }
});

test('mismatched target, role or root is rejected before connecting', async () => {
  const h = offline();
  const { request, grant } = h;
  for (const patch of [
    { project: 'other-project' },
    { branch: 'other-branch' },
    { host: 'different.invalid' },
    { database: 'other_database' },
    { root: '/private-marker' },
    { roles: { ...request.target.roles, worker: 'other_role' } },
  ]) {
    await assert.rejects(h.reset({ ...request, target: { ...request.target, ...patch } }, grant));
    assert.deepEqual(h.effects, zero);
  }
});

test('a post-connect mismatch stops before any file or database mutation', async () => {
  for (const patch of [
    { database: 'other_database' },
    { sessionUser: 'other_role' },
    { currentUser: 'other_role' },
    { tls: false },
    { host: 'other.invalid' },
    { postgres: 17 },
    { leastPrivilege: false },
  ]) {
    const h = offline();
    Object.assign(h.session, patch);
    await assert.rejects(h.reset(h.request, h.grant));
    assert.deepEqual(h.effects, { ...zero, connections: 1 });
  }
});
