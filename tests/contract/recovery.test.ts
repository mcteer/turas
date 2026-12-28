import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import type { Client } from 'pg';
import { beginRun, cleanup, record, removeOwned, retained } from '../integration/cleanup.ts';
import { stageFile } from '../integration/files.ts';
import { assignments, samples } from '../integration/fixtures.ts';
import { type Run, sha } from '../integration/run.ts';
import { seed } from '../integration/storage.ts';
import { decision, processJob, workerPermissions } from '../integration/worker.ts';
import { offline } from './offline.ts';

// The adapter owns only synthetic state and fault injection. The runner's job and cleanup
// algorithms must enforce the same invariants here as in the separately approved rehearsal.
test('concurrent deliveries commit one receipt and reject changed input or revision', async () => {
  const h = offline();
  const first = await h.seed();
  const results = await Promise.all([processJob(h.store, first), processJob(h.store, first)]);
  assert.match(results[0], /\S/);
  assert.equal(results[1], results[0]);
  for (const change of [
    { digest: '0'.repeat(64) },
    { revision: first.revision + 1 },
    { workspace: 'W2' },
  ]) {
    await assert.rejects(processJob(h.store, { ...first, ...change }));
  }
  assert.deepEqual(h.receipts(), [results[0]]);
  assert.equal(h.commits, 1);
});

test('rollback leaves the original key queued; a lost acknowledgement is reconciled without a second write', async () => {
  const h = offline();
  const job = await h.seed();
  await assert.rejects(processJob(h.store, job, 'before-commit'));
  assert.equal(h.status(job), 'queued');
  assert.deepEqual(h.receipts(), []);
  await assert.rejects(processJob(h.store, job, 'after-commit'));
  assert.equal(h.status(job), 'completed');
  const [receipt] = h.receipts();
  assert.ok(receipt);
  h.fault = 'receipt-unavailable';
  await assert.rejects(processJob(h.store, job));
  assert.equal(h.commits, 1);
  h.fault = undefined;
  assert.equal(await processJob(h.store, job), receipt);
  assert.deepEqual(h.receipts(), [receipt]);
  assert.equal(h.commits, 1);
});

test('revocation prevents both new effects and disclosure of completed receipts', async () => {
  for (const completed of [false, true]) {
    const h = offline();
    const job = await h.seed();
    if (completed) await processJob(h.store, job);
    h.revoke();
    await assert.rejects(processJob(h.store, job));
    assert.equal(h.commits, completed ? 1 : 0);
  }
});

test('failed migration and interrupted insert never expose a readable result', async () => {
  const h = offline();
  h.fault = 'migration';
  await assert.rejects(h.migrate());
  assert.equal(h.initialized, false);
  assert.equal(h.files.size, 0);
  h.fault = 'insert';
  await assert.rejects(h.seed());
  assert.equal(h.files.size, 1);
  assert.equal(h.rows.size, 0);
  assert.deepEqual(h.receipts(), []);
  await cleanup(h.cleanup);
  assert.equal(h.files.size, 0);
});

test('partial cleanup journals intent and stops on expiry; a fresh grant completes only owned cleanup', async () => {
  const h = offline();
  const job = await h.seed();
  await processJob(h.store, job);
  const controls = structuredClone(h.controls);
  h.fault = 'partial-cleanup';
  await assert.rejects(cleanup(h.cleanup));
  assert.equal(h.pending, true);
  assert.deepEqual(h.controls, controls);
  const before = structuredClone(h.effects);
  h.fault = undefined;
  h.expire();
  await assert.rejects(cleanup(h.cleanup));
  assert.deepEqual(h.effects, before);
  assert.equal(h.pending, true);
  h.renewCleanup();
  await cleanup(h.cleanup);
  assert.equal(h.pending, false);
  assert.equal(h.rows.size + h.files.size, 0);
  assert.equal(h.initialized, true);
  assert.deepEqual(h.controls, controls);
  await assert.rejects(h.migrate());
});

test('uncertain ownership prevents deletion rather than widening the cleanup scope', async () => {
  const h = offline();
  await h.seed();
  h.fault = 'foreign-file';
  const before = structuredClone(h.controls);
  await assert.rejects(cleanup(h.cleanup));
  assert.equal(h.files.size, 1);
  assert.deepEqual(h.controls, before);
});

function roots(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cleanup-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'files'),
    journal = join(dir, 'journal');
  for (const path of [root, journal]) mkdirSync(path, { mode: 0o700 });
  return { root, journal };
}

test('cleanup journal refuses a run ID that could escape its private directory', (t) => {
  const { journal } = roots(t);
  const run = { run: '../escape', target: { journal } } as unknown as Run;
  assert.throws(() => record(run, 'empty', {}));
  assert.deepEqual(readdirSync(journal), []);
});

test('restricted worker loads reviewed code and pg, can read only an inherited synthetic descriptor outside its mounts', (t) => {
  const { root, journal } = roots(t);
  const cert = '--allow-fs-read=/etc/turas/server.crt';
  assert.ok(workerPermissions(root, true).includes(cert));
  assert.ok(!workerPermissions(root).includes(cert));
  const marker = join(journal, 'marker');
  writeFileSync(marker, 'synthetic', { mode: 0o400 });
  const fd = openSync(marker, 'r');
  try {
    const child = spawnSync(
      process.execPath,
      [
        ...workerPermissions(root),
        '--input-type=module',
        '-e',
        `
      import assert from 'node:assert/strict';
      import {fstatSync,readSync,readFileSync} from 'node:fs';
      import {Client} from 'pg';
      import './tests/integration/worker.ts';
      import {storageManifest} from './scripts/baseline/storage-manifest.ts';
      assert.equal(storageManifest().version,1);
      assert.equal(typeof Client,'function');
      assert.equal(fstatSync(3).size,9);
      assert.equal(readSync(3,Buffer.alloc(9),0,9,0),9);
      assert.throws(()=>readFileSync(process.argv[1]),{code:'ERR_ACCESS_DENIED'});
    `,
        marker,
      ],
      {
        stdio: [fd, 'pipe', 'pipe', fd],
        env: Object.create(null),
        timeout: 5000,
        killSignal: 'SIGKILL',
      },
    );
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr.toString());
  } finally {
    closeSync(fd);
  }
});

// Exercise the real transaction, journal and file adapter. Only the SQL session is simulated;
// these checks neither open a connection nor emit a protected observation.
function cleanupFixture(t: TestContext) {
  const { root, journal } = roots(t);
  const { session, request, grant } = offline();
  const digest = sha(
    readFileSync(new URL('../integration/migrations/001-baseline.sql', import.meta.url)),
  );
  const run = {
    ...grant,
    ...request,
    name: 'cleanup-a',
    operations: ['cleanup'],
    clock: '2026-12-21T12:00:00Z',
    target: { ...request.target, root, journal },
    fingerprint: sha('fixture'),
    check() {},
  } as Run;
  beginRun({ ...run, name: 'fresh-a' }, digest);
  const tables: Record<string, Record<string, unknown>[]> = {
    samples: [],
    assignments: [],
    jobs: [],
  };
  const counters = {
    deletes: 0,
    controlReads: 0,
    drift: false,
    missingControl: false,
    replacedControl: false,
    onLock: () => {},
  };
  const client = {
    connection: { stream: { servername: session.host, authorized: true, encrypted: true } },
    async end() {},
    async query(sql: string, args?: unknown[]) {
      if (sql.includes('pg_advisory_xact_lock')) counters.onLock();
      if (sql.includes('current_database()')) return { rows: [session] };
      if (sql.includes('FROM baseline.history')) return { rows: [{ digest }] };
      if (sql.includes('FROM pg_extension')) {
        counters.controlReads++;
        if (sql.includes('baseline.assignments') && counters.missingControl) return { rows: [] };
        return {
          rows: [
            {
              oid: counters.drift && counters.controlReads > 1 ? 102 : 101,
              creation: '1',
              control: counters.replacedControl && counters.controlReads > 1 ? '2' : '1',
              digest,
              nspname: 'public',
              extversion: '0.8.7',
            },
          ],
        };
      }
      const table = /FROM baseline\.(samples|assignments|jobs)/.exec(sql)?.[1];
      if (table) {
        assert.equal(args?.[0], run.run);
        if (sql.startsWith('DELETE')) {
          const rows = tables[table];
          const index = rows.findIndex(
            (row) =>
              row.workspace === args?.[1] &&
              (row.operation_key ?? row.actor ?? row.sample) === args?.[2],
          );
          assert.ok(index >= 0);
          counters.deletes++;
          rows.splice(index, 1);
          return { rowCount: 1 };
        }
        assert.match(sql, /FOR UPDATE/);
        return { rows: structuredClone(tables[table]) };
      }
      assert.match(sql, /^(BEGIN|COMMIT|ROLLBACK|SELECT pg_advisory_xact_lock)/);
      return { command: sql };
    },
  } as unknown as Client;
  function populate(generation: number, revision: number, inserted = true) {
    const ids = [randomUUID(), randomUUID()];
    const issued = [decision(), decision()];
    record(run, `seed-${generation}`, { ids, revision });
    for (const [i, item] of samples.entries()) {
      const pin = stageFile(root, ids[i], item.bytes);
      record(run, `file-${generation}-${i}`, pin);
      const base = {
        run_id: run.run,
        workspace: item.workspace,
        sample: 'sample-1',
        generation,
        revision: 1,
      };
      tables.samples.push({
        ...base,
        file_id: ids[i],
        byte_count: 5,
        digest: item.digest,
        input: JSON.stringify({ clock: run.clock, name: 'Same workspace' }),
        expected: 'processed',
      });
      tables.jobs.push({
        ...base,
        operation_key: 'primary',
        action: 'process',
        actor: item.actor.id,
        assignment_revision: revision,
        input_digest: item.digest,
        status: 'completed',
        output: 'processed',
        ...issued[i],
      });
    }
    for (const [workspace, actor, role] of assignments)
      tables.assignments.push({
        run_id: run.run,
        workspace,
        actor,
        role,
        revision,
        active: actor !== 'delayed-partner',
      });
    if (inserted) {
      record(run, `inserted-${generation}`, issued);
      record(run, `seeded-${generation}`, true);
      record(run, `revoking-${generation}-delayed-partner`, revision);
      record(run, `revoked-${generation}-delayed-partner`, true);
      for (const [i, value] of issued.entries()) record(run, `completed-${generation}-${i}`, value);
    }
  }
  return { run, client, tables, counters, populate, root, journal };
}

test('real cleanup adapter reconciles recovery, resets only generation one, then cleans the replacement revision', async (t) => {
  const h = cleanupFixture(t);
  h.populate(1, 1);
  const recovery = decision();
  h.tables.jobs.push({ ...h.tables.jobs[0], operation_key: 'recovery', ...recovery });
  h.tables.assignments[0].active = false;
  record(h.run, 'recovery', [recovery]);
  record(h.run, 'recovery-ready', true);
  record(h.run, 'completed-recovery', recovery);
  record(h.run, 'revoking-1-partner-1', 1);
  record(h.run, 'revoked-1-partner-1', true);
  assert.equal(
    await removeOwned({ ...h.run, name: 'recovery-a', operations: ['reset'] }, h.client),
    true,
  );
  assert.equal(h.counters.deletes, 10);
  assert.deepEqual(readdirSync(h.root), []);
  h.populate(2, 19);
  assert.equal(await removeOwned(h.run, h.client), true);
  assert.equal(h.counters.deletes, 19);
  assert.equal(h.counters.controlReads, 4);
  assert.deepEqual(readdirSync(h.root), []);
  assert.equal(retained(h.run, 'cleaned-2'), true);
  assert.equal(await removeOwned(h.run, h.client), true);
  assert.equal(h.counters.deletes, 19);
});

test('unconfirmed recovery enqueue and revoke accept only locked before/after states', async (t) => {
  for (const committed of [false, true]) {
    const h = cleanupFixture(t);
    h.populate(1, 1);
    record(h.run, 'recovery', [decision()]);
    if (committed)
      h.tables.jobs.push({
        ...h.tables.jobs[0],
        operation_key: 'recovery',
        status: 'queued',
        receipt: null,
        audit: null,
        output: null,
      });
    assert.equal(await removeOwned(h.run, h.client), true);
    assert.equal(h.counters.deletes, committed ? 10 : 9);
    const revoke = cleanupFixture(t);
    revoke.populate(1, 1);
    rmSync(join(revoke.journal, 'run-a-revoked-1-delayed-partner.json'));
    const delayed = revoke.tables.assignments.find((row) => row.actor === 'delayed-partner');
    assert.ok(delayed);
    delayed.active = !committed;
    assert.equal(await removeOwned(revoke.run, revoke.client), true);
    assert.equal(revoke.counters.deletes, 9);
  }
});

test('seed waits for the lock and refuses an intervening cleanup before staging files', async (t) => {
  const h = cleanupFixture(t);
  h.counters.onLock = () => record(h.run, 'finalizing', true);
  await assert.rejects(
    seed({ ...h.run, name: 'fresh-a', operations: ['worker', 'seed'] }, h.client),
  );
  assert.equal(retained(h.run, 'finalizing'), true);
  assert.equal(retained(h.run, 'seed-1'), undefined);
  assert.deepEqual(readdirSync(h.root), []);
});

test('cleanup takes its file and generation snapshot only after the run lock', async (t) => {
  const h = cleanupFixture(t);
  h.counters.onLock = () => h.populate(1, 1);
  assert.equal(await removeOwned(h.run, h.client), true);
  assert.equal(h.counters.deletes, 9);
  assert.deepEqual(readdirSync(h.root), []);
});

test('foreign, preexisting, partial and altered inventories stop before any delete', async (t) => {
  for (const defect of [
    'partial',
    'preexisting',
    'receipt',
    'revision',
    'audit',
    'generation',
    'scope',
    'W2 recovery',
    'unexplained absence',
  ]) {
    const h = cleanupFixture(t);
    h.populate(1, 1, defect !== 'preexisting');
    const { jobs, assignments, samples } = h.tables;
    if (defect === 'partial') jobs.pop();
    if (defect === 'receipt') jobs[0].receipt = randomUUID();
    if (defect === 'audit') jobs[1].audit = randomUUID();
    if (defect === 'revision') assignments[0].revision = 2;
    if (defect === 'generation') samples[0].generation = 2;
    if (defect === 'scope') jobs[0].actor = 'user-2';
    if (defect === 'W2 recovery') {
      const ids = decision();
      record(h.run, 'recovery', [ids]);
      jobs.push({ ...jobs[1], operation_key: 'recovery', ...ids });
    }
    if (defect === 'unexplained absence') jobs.length = assignments.length = samples.length = 0;
    await assert.rejects(removeOwned(h.run, h.client), defect);
    assert.equal(h.counters.deletes, 0, defect);
    assert.equal(readdirSync(h.root).length, 2, defect);
    assert.equal(retained(h.run, 'removing-1'), undefined);
  }
});

test('empty admission is explicit; replaced roots, lost proof and control drift cannot certify cleanup', async (t) => {
  const initial = cleanupFixture(t);
  assert.equal(await removeOwned(initial.run, initial.client), true);
  for (const fault of [
    'root',
    'journal',
    'missing',
    'drift',
    'missingControl',
    'replacedControl',
  ] as const) {
    const h = cleanupFixture(t);
    if (fault === 'missingControl' || fault === 'replacedControl') h.counters[fault] = true;
    else if (fault === 'drift') h.counters.drift = true;
    else if (fault === 'missing') rmSync(join(h.journal, 'run-a-empty.json'));
    else {
      renameSync(h[fault], `${h[fault]}-original`);
      mkdirSync(h[fault], { mode: 0o700 });
    }
    await assert.rejects(removeOwned(h.run, h.client), fault);
    assert.equal(h.counters.deletes, 0);
    assert.equal(retained(h.run, 'cleaned-1'), undefined);
  }
});
