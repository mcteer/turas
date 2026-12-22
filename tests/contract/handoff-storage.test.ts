import assert from 'node:assert/strict';
import fs from 'node:fs';
import { duplexPair } from 'node:stream';
import { type TestContext, test } from 'node:test';
import type { Client } from 'pg';
import { samples } from '../integration/fixtures.ts';
import {
  channelDir,
  checkIsolation,
  checkSocket,
  receive,
  requestFor,
  runHandoff,
} from '../integration/handoff.ts';
import { serveRead, usingReader } from '../integration/handoff-reader.ts';
import { operations, type Run, sha } from '../integration/run.ts';
import { offline } from './offline.ts';

const hex = (digit: string) => digit.repeat(32);
const file = {
  fileId: '11111111-1111-4111-8111-111111111111',
  digest: samples[0].digest,
  byteCount: 5,
  rootDev: '2',
  rootIno: '42',
  dev: '2',
  ino: '43',
  ctimeNs: '400',
};
const control = {
  ...file,
  fileId: '22222222-2222-4222-8222-222222222222',
  digest: samples[1].digest,
  ino: '44',
};
const pins = { file, control };
function grant(role: 'operator' | 'reader' | 'helper' | 'cleanup'): Run {
  const h = offline();
  const operator = role === 'operator' || role === 'cleanup';
  const name =
    role === 'operator' ? 'handoff-a' : role === 'cleanup' ? 'cleanup-handoff-a' : 'read-a';
  const run = hex('c');
  const aliases = {
    A: { ...h.grant.aliases.A, project: 'orbstack', id: hex('a') },
    B: { ...h.grant.aliases.B, project: 'orbstack', id: hex('b') },
  };
  return {
    ...h.request,
    ...h.grant,
    run,
    name,
    start: `start-${run}`,
    operations: [...operations[name]],
    uid: operator ? 1001 : role === 'helper' ? 1002 : 1003,
    actor: operator ? 'local-operator' : `local-${role}`,
    aliases,
    target: aliases.A,
    mode: 'real',
    caseRevision: 1,
    clock: samples[0].clock,
    credentialRoot: '/private/active',
    credentials: operator ? { worker: 'synthetic' } : {},
    check() {},
    fingerprint: sha('target'),
    grant: sha(role),
    assignmentRevision: 1,
    verified: [
      'BASE03',
      'BASE04',
      'cleanup-a',
      'cleanup-b',
      `prior-${hex('a')}`,
      `prior-${hex('b')}`,
      ...(operator ? [] : ['handoff-a', `file-${file.fileId}`, `channel-${hex('d')}`]),
    ],
  };
}
function actions() {
  const calls: string[] = [];
  return {
    calls,
    async prepare() {
      calls.push('seed');
      return pins;
    },
    async cleanup() {
      calls.push('cleanup');
      return true;
    },
    async read(_request: string) {
      calls.push('read');
      throw Error('disconnected');
    },
  };
}

test('a new approved operator run only seeds; cleanup needs its own authority, not successful reading', async () => {
  const ops = actions();
  const setup = grant('operator');
  const proof = await runHandoff(setup, ops);
  assert.equal(proof.id, setup.start);
  assert.deepEqual(ops.calls, ['seed']);
  const cleanup = { ...grant('cleanup'), verified: [] };
  await assert.rejects(runHandoff(cleanup, { ...ops, cleanup: async () => false }));
  const result = await runHandoff(cleanup, ops);
  assert.ok('verified' in result && result.verified && result.controls && result.remaining === 0);
  assert.deepEqual(ops.calls, ['seed', 'cleanup']);
});

test('reject stale or reused identities, privilege swaps and missing prerequisites before any effect', async () => {
  const ops = actions();
  for (const run of [grant('operator'), grant('reader')]) {
    for (const patch of [
      { uid: 1002 },
      { actor: 'local-helper' },
      { expires: 0 },
      { assignmentRevision: 2 },
      { run: hex('a'), start: `start-${hex('a')}` },
      { verified: run.verified.filter((v) => v !== 'BASE04') },
      { verified: run.verified.filter((v) => v !== `prior-${hex('b')}`) },
      { credentials: { migrator: 'wrong' } },
      { operations: ['migrate'] },
      {
        check() {
          throw Error('withdrawn');
        },
      },
    ])
      await assert.rejects(runHandoff({ ...run, ...patch }, ops));
  }
  await assert.rejects(runHandoff({ ...grant('operator'), credentials: {} }, ops));
  await assert.rejects(runHandoff({ ...grant('reader'), credentials: { reader: 'wrong' } }, ops));
  assert.deepEqual(ops.calls, []);
  await assert.rejects(runHandoff(grant('reader'), ops));
  assert.deepEqual(ops.calls, ['read']);
});

// The fake session handles only parameterized SELECTs from the shared adapter. Any
// attempt to reseed, modify a grant, read a path or fetch W2 is a failed test.
function reader() {
  const state = { active: true, assigned: true, reads: 0, lookups: 0, requests: 0 };
  const client = {
    getTransactionStatus: () => 'I',
    async query(sql: string, args: unknown[]) {
      assert.match(sql, /^SELECT /);
      state.requests++;
      const [run, workspace, actor, revision] = args;
      assert.equal(run, hex('c'));
      if (sql.includes('FROM baseline.assignments')) {
        assert.equal(revision, 1);
        if (workspace === 'W2') return { rows: [] };
        return { rows: [{ active: actor === 'delayed-partner' ? state.active : state.assigned }] };
      }
      assert.equal(workspace, 'W1');
      state.lookups++;
      return {
        rows: [
          {
            run,
            workspace,
            sample: 'sample-1',
            generation: 1,
            fileId: file.fileId,
            digest: file.digest,
            status: 'processed',
            byteCount: 5,
          },
        ],
      };
    },
  } as unknown as Client;
  const io = {
    client,
    recheck: async () => {},
    read: () => {
      state.reads++;
      return Buffer.from('ALDER');
    },
    revoke: async () => {
      state.active = false;
    },
  };
  return { state, io };
}

test('fixed IPC permits W1, denies W2 before retrieval and observes a revocation after reading bytes', async () => {
  const { io, state } = reader();
  const ops = actions();
  const proof = await runHandoff(grant('reader'), {
    ...ops,
    read: (request) => serveRead(grant('helper'), request, pins, io),
  });
  assert.ok('result' in proof);
  assert.equal(proof.result, 'processed:5:ALDER');
  assert.equal(proof.control, 'unavailable');
  assert.equal(proof.delayed, 'unavailable');
  assert.equal(state.active, false);
  assert.equal(state.lookups, 2);
  assert.deepEqual(ops.calls, []);
  assert.doesNotMatch(JSON.stringify(proof), /channel-|fileId|digest.*rootIno|BIRCH|private\//);
});

test('spoofed IPC identity, different scope, stale binding and failed delivery yield no proof or fallback', async () => {
  const { io, state } = reader();
  const helper = grant('helper');
  const request = requestFor(grant('reader'));
  for (const bad of [
    'sample',
    `${request} admin`,
    JSON.stringify({ request, actor: 'partner-1' }),
    requestFor({ ...grant('reader'), input: sha('other') }),
  ])
    await assert.rejects(serveRead(helper, bad, pins, io));
  await assert.rejects(serveRead(helper, request, { file: control, control: file }, io));
  await assert.rejects(serveRead({ ...helper, uid: 1003 }, request, pins, io));
  assert.equal(state.requests, 0);
  await assert.rejects(serveRead(helper, request, pins, { ...io, revoke: async () => {} }));
  await assert.rejects(
    serveRead(helper, request, pins, {
      ...io,
      revoke: async () => {
        state.assigned = false;
        state.active = false;
      },
    }),
  );
  await assert.rejects(
    runHandoff(grant('reader'), { ...actions(), read: async () => 'processed:5:ALDER' }),
  );
});

test('the contributor and helper must not have direct access to the operator roots or credential directory', (t) => {
  let exposed = '';
  t.mock.method(fs, 'accessSync', (path: string) => {
    if (path !== exposed) throw Object.assign(Error('denied'), { code: 'EACCES' });
  });
  for (const role of ['reader', 'helper'] as const) {
    const run = grant(role);
    exposed = '';
    assert.doesNotThrow(() => checkIsolation(run));
    for (exposed of [run.target.root, run.target.journal, run.credentialRoot])
      assert.throws(() => checkIsolation(run));
  }
});

test('only a locked supervisor channel accepts a bounded half-closed request and response', async (t) => {
  const dir = { uid: 0, gid: 1003, mode: 0o710, isDirectory: () => true };
  const socket = { uid: 1002, gid: 1003, mode: 0o660, isSocket: () => true };
  t.mock.method(fs, 'lstatSync', (path: string) => (path === channelDir ? dir : socket));
  assert.doesNotThrow(checkSocket);
  dir.mode = 0o730;
  assert.throws(checkSocket);
  dir.mode = 0o710;
  socket.uid = 1003;
  assert.throws(checkSocket);
  socket.uid = 1002;
  socket.mode = 0o666;
  assert.throws(checkSocket);
  const [caller, helper] = duplexPair({ allowHalfOpen: true });
  const request = requestFor(grant('reader'));
  caller.write(request.slice(0, 4));
  caller.end(request.slice(4));
  assert.equal(await receive(helper), request);
  helper.end('reply');
  assert.equal(await receive(caller), 'reply');
  const [sender, receiver] = duplexPair();
  sender.end(Buffer.alloc(257));
  await assert.rejects(receive(receiver));
  sender.destroy();
});

function descriptors(t: TestContext) {
  const state = {
    owner: 1001n,
    flags: '0100000',
    ino: 43n,
    closed: [] as number[],
    credential: 'synthetic',
    bytes: 'ALDER',
  };
  const content = (fd: number) =>
    Buffer.from(fd === 3 ? state.credential : fd === 4 ? state.bytes : JSON.stringify(pins));
  t.mock.method(fs, 'readFileSync', (path: string) => {
    assert.match(path, /^\/proc\/self\/fdinfo\/[345]$/);
    return `flags:\t${state.flags}\n`;
  });
  t.mock.method(fs, 'fstatSync', (fd: number) => ({
    isFile: () => true,
    uid: fd === 3 ? 1002n : fd === 4 ? state.owner : 0n,
    dev: 2n,
    ino: state.ino,
    mode: 0o400n,
    nlink: 1n,
    size: BigInt(content(fd).length),
    ctimeNs: 400n,
  }));
  t.mock.method(fs, 'readSync', (fd: number, target: Buffer) => content(fd).copy(target));
  t.mock.method(fs, 'closeSync', (fd: number) => state.closed.push(fd));
  return state;
}

test('only helper receives the pinned read-only descriptor; every failure closes it and both input descriptors', async (t) => {
  const state = descriptors(t);
  const base = { ...state };
  for (const patch of [
    {},
    { flags: '0100002' },
    { ino: 44n },
    { owner: 1003n },
    { bytes: 'BIRCH' },
    { credential: '' },
  ]) {
    Object.assign(state, base, patch, { closed: [] });
    const attempt = usingReader(grant('helper'), async (_run, bound, read) => {
      assert.deepEqual(bound, pins);
      return read().toString('ascii');
    });
    if (Object.keys(patch).length === 0) assert.equal(await attempt, 'ALDER');
    else await assert.rejects(attempt);
    assert.deepEqual(state.closed.sort(), [3, 4, 5]);
  }
  Object.assign(state, base, { closed: [] });
  await assert.rejects(
    usingReader(grant('helper'), async () => {
      throw Error('failed delivery');
    }),
  );
  assert.deepEqual(state.closed.sort(), [3, 4, 5]);
});
