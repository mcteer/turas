import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { type ReadBinding, readScoped } from '../../src/server/operation.ts';
import { readFileBytes, removeFile, stageFile, verifyFile } from '../integration/files.ts';
import { readAdapter } from '../integration/store.ts';
import { syntheticCase } from './cases.ts';

const denied = { status: 'unavailable' };
const partner = {
  run: 'run-1',
  workspace: 'W1',
  sample: 'sample-1',
  generation: 1,
  actor: 'partner-1',
  assignmentRevision: 1,
  digest: syntheticCase.digest,
  fileId: '11111111-1111-4111-8111-111111111111',
} satisfies ReadBinding;
const other = {
  ...partner,
  workspace: 'W2',
  actor: 'user-2',
  digest: '5c2b9cf47ea9ea7a6abebbda0b417c4f9bbb67655e3abb8b5642f4ece898cc6b',
  fileId: '22222222-2222-4222-8222-222222222222',
};

function directory(t: TestContext) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'scope-')));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, 'run');
  mkdirSync(root, { mode: 0o700 });
  return root;
}

function fixture(t: TestContext) {
  const root = directory(t);
  const files = [
    stageFile(root, partner.fileId, syntheticCase.bytes),
    stageFile(root, other.fileId, Buffer.from('BIRCH')),
  ];
  const rows = [partner, other].map(({ actor, assignmentRevision, ...key }) => ({
    ...key,
    name: 'Same workspace',
    status: 'processed' as const,
    byteCount: 5,
    receipt: 'private',
  }));
  const assignments = new Map([
    ['admin-1', 'W1'],
    ['user-1', 'W1'],
    ['partner-1', 'W1'],
    ['user-2', 'W2'],
  ]);
  const effects = { lookups: 0, reads: 0 };
  const adapter = {
    async authorize(key: ReadBinding) {
      return (
        key.run === 'run-1' &&
        assignments.get(key.actor) === key.workspace &&
        key.assignmentRevision === 1
      );
    },
    async lookup(key: ReadBinding) {
      effects.lookups++;
      return (
        rows.find(
          (row) =>
            row.run === key.run && row.workspace === key.workspace && row.sample === key.sample,
        ) ?? null
      );
    },
    read(key: ReadBinding) {
      effects.reads++;
      return readFileBytes(root, files[key.workspace === 'W1' ? 0 : 1]);
    },
    verify(key: ReadBinding) {
      verifyFile(root, files[key.workspace === 'W1' ? 0 : 1]);
    },
  };
  return { root, assignments, rows, adapter, effects, path: join(root, partner.fileId) };
}

test('scoped Admin, User and assigned Partner get only their processed bytes despite matching names and sample IDs', async (t) => {
  const { adapter } = fixture(t);
  for (const actor of ['admin-1', 'user-1', 'partner-1']) {
    assert.deepEqual(await readScoped({ ...partner, actor }, adapter), {
      status: 'processed',
      byteCount: 5,
      bytes: Buffer.from('ALDER'),
    });
    assert.deepEqual(await readScoped({ ...other, actor }, adapter), denied);
  }
  assert.deepEqual(await readScoped(other, adapter), {
    status: 'processed',
    byteCount: 5,
    bytes: Buffer.from('BIRCH'),
  });
});

test('forbidden, unassigned, revoked and absent return the same empty result; denial precedes retrieval', async (t) => {
  const { adapter, assignments, effects } = fixture(t);
  for (const patch of [
    { actor: 'unassigned-partner' },
    { workspace: 'W2' },
    { run: 'run-2' },
    { assignmentRevision: 2 },
  ]) {
    assert.deepEqual(await readScoped({ ...partner, ...patch }, adapter), denied);
  }
  assignments.delete(partner.actor);
  assert.deepEqual(await readScoped(partner, adapter), denied);
  assert.deepEqual(effects, { lookups: 0, reads: 0 });
  assert.deepEqual(await readScoped({ ...other, sample: 'absent' }, adapter), denied);
  assert.equal(effects.reads, 0);
});

test('no file retrieval for a mismatched result, stale generation or staged orphan', async (t) => {
  const { adapter, rows, effects } = fixture(t);
  for (const patch of [
    { run: 'run-2' },
    { workspace: 'W2' },
    { sample: 'different' },
    { generation: 2 },
    { fileId: other.fileId },
    { digest: other.digest },
  ]) {
    assert.deepEqual(
      await readScoped(partner, { ...adapter, lookup: async () => ({ ...rows[0], ...patch }) }),
      denied,
    );
  }
  rows.shift();
  assert.deepEqual(await readScoped(partner, adapter), denied);
  assert.equal(effects.reads, 0);
});

test('revocation after the file read suppresses delivery and replay', async (t) => {
  const { adapter, assignments, effects } = fixture(t);
  const delayed = readScoped(partner, {
    ...adapter,
    read(key) {
      const bytes = adapter.read(key);
      assignments.delete(key.actor);
      return bytes;
    },
  });
  assert.deepEqual(await delayed, denied);
  assert.equal(effects.reads, 1);
  assert.deepEqual(await readScoped(partner, adapter), denied);
  assert.equal(effects.reads, 1);
});

test('same-byte replacement after retrieval is not the staged identity', async (t) => {
  const { adapter, path } = fixture(t);
  assert.deepEqual(
    await readScoped(partner, {
      ...adapter,
      read(key) {
        const bytes = adapter.read(key);
        renameSync(path, `${path}-old`);
        writeFileSync(path, bytes, { mode: 0o400 });
        return bytes;
      },
    }),
    denied,
  );
  assert.ok(existsSync(`${path}-old`));
});

test('reject equal-length substitution, altered count and storage exceptions without disclosing details', async (t) => {
  const { adapter, rows, path } = fixture(t);
  assert.deepEqual(
    await readScoped(partner, { ...adapter, read: () => Buffer.from('BIRCH') }),
    denied,
  );
  assert.deepEqual(
    await readScoped(partner, { ...adapter, lookup: async () => ({ ...rows[0], byteCount: 4 }) }),
    denied,
  );
  assert.deepEqual(
    await readScoped(partner, {
      ...adapter,
      authorize: async () => {
        throw new Error(path);
      },
    }),
    denied,
  );
  chmodSync(path, 0o600);
  writeFileSync(path, 'BIRCH');
  chmodSync(path, 0o400);
  assert.deepEqual(await readScoped(partner, adapter), denied);
});

test('exclusive owner-only files refuse traversal, duplicate writes, non-private and linked roots', (t) => {
  const root = directory(t);
  const alias = join(root, '..', 'alias');
  symlinkSync(root, alias);
  const stage = (dir: string, id: string) => stageFile(dir, id, syntheticCase.bytes);
  for (const id of ['../escape', join(root, '..', 'escape'), 'nested/name', '.', '..'])
    assert.throws(() => stage(root, id));
  assert.equal(existsSync(join(root, '..', 'escape')), false);
  assert.throws(() => stage(alias, partner.fileId));
  chmodSync(root, 0o755);
  assert.throws(() => stage(root, partner.fileId));
  chmodSync(root, 0o700);
  const file = stage(root, partner.fileId);
  const path = join(root, partner.fileId);
  assert.equal(file.digest, syntheticCase.digest);
  assert.equal(file.byteCount, 5);
  assert.equal(statSync(path).mode & 0o777, 0o400);
  assert.throws(() => stageFile(root, partner.fileId, Buffer.from('BIRCH')));
  assert.equal(readFileSync(path, 'ascii'), 'ALDER');
});

test('hard links and symlinks to an original file fail closed even with unchanged content', async (t) => {
  const { adapter, path } = fixture(t);
  const link = `${path}-link`;
  linkSync(path, link);
  assert.deepEqual(await readScoped(partner, adapter), denied);
  rmSync(path);
  symlinkSync(link, path);
  assert.deepEqual(await readScoped(partner, adapter), denied);
});

test('only the retained file identity permits cleanup, including after manifest serialization', (t) => {
  const root = directory(t);
  const file = stageFile(root, partner.fileId, syntheticCase.bytes);
  const path = join(root, partner.fileId);
  assert.throws(() => removeFile(root, { ...file, fileId: `../run/${file.fileId}` }));
  assert.throws(() => removeFile(root, { ...file, digest: other.digest }));
  assert.equal(readFileSync(path, 'ascii'), 'ALDER');
  removeFile(root, JSON.parse(JSON.stringify(file)));
  assert.equal(existsSync(path), false);
  const previous = stageFile(root, partner.fileId, syntheticCase.bytes);
  renameSync(path, `${path}-retained`);
  stageFile(root, partner.fileId, syntheticCase.bytes);
  assert.throws(() => removeFile(root, previous));
  assert.equal(readFileSync(path, 'ascii'), 'ALDER');
});

test('database reader rechecks session expiry during a delayed assignment query before release', async (t) => {
  const root = directory(t);
  const file = stageFile(root, partner.fileId, syntheticCase.bytes);
  let expired = false;
  let deliveredToService = false;
  let inTransaction = false;
  let active = true;
  let failure: 'expiry' | 'revocation' | 'none' = 'none';
  const delivery: string[] = [];
  const client = {
    getTransactionStatus: () => (inTransaction ? 'T' : 'I'),
    async query(sql: string, params: unknown[]) {
      if (sql.includes('baseline.assignments')) {
        assert.deepEqual(params, ['run-1', 'W1', 'partner-1', 1]);
        if (deliveredToService) {
          delivery.push('assignment');
          if (failure === 'expiry') expired = true;
        }
        return { rows: [{ active }] };
      }
      assert.deepEqual(params, ['run-1', 'W1', 'sample-1', 1, partner.fileId, partner.digest, 5]);
      return { rows: [{ ...partner, status: 'processed', byteCount: 5 }] };
    },
  } as unknown as Parameters<typeof readAdapter>[0];
  const check = () => {
    if (expired) throw new Error('expired');
  };
  const adapter = readAdapter(
    client,
    root,
    file,
    async () => {
      if (deliveredToService) {
        delivery.push('session');
        if (failure === 'revocation') active = false;
      }
      check();
    },
    check,
  );
  async function read() {
    deliveredToService = false;
    delivery.length = 0;
    return readScoped(partner, {
      ...adapter,
      read(key) {
        const bytes = adapter.read(key);
        deliveredToService = true;
        return bytes;
      },
    });
  }
  assert.deepEqual(await read(), {
    status: 'processed',
    byteCount: 5,
    bytes: Buffer.from('ALDER'),
  });
  // No network wait after the last assignment snapshot: an intervening session
  // query would open a window for revocation after the delivery decision.
  assert.equal(delivery.at(-1), 'assignment');
  inTransaction = true;
  assert.deepEqual(await read(), denied);
  assert.equal(deliveredToService, false);
  inTransaction = false;
  failure = 'revocation';
  assert.deepEqual(await read(), denied);
  assert.equal(active, false);
  active = true;
  failure = 'expiry';
  assert.deepEqual(await read(), denied);
  assert.ok(expired);
});

test('a refused session check blocks even the assignment lookup', async (t) => {
  const root = directory(t);
  const file = stageFile(root, partner.fileId, syntheticCase.bytes);
  let queries = 0;
  let checked = false;
  const client = {
    getTransactionStatus: () => 'I' as const,
    query(): never {
      queries++;
      throw new Error('unexpected query');
    },
  };
  const adapter = readAdapter(
    client,
    root,
    file,
    async () => {
      checked = true;
      throw new Error('expired');
    },
    () => {},
  );
  assert.deepEqual(await readScoped(partner, adapter), denied);
  assert.ok(checked);
  assert.equal(queries, 0);
});
