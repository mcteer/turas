import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Client } from 'pg';
import { privateDirectory } from './admission.ts';
import { type FileBinding, removeFile, verifyFile } from './files.ts';
import { assignments, samples } from './fixtures.ts';
import { verifyMigration } from './migrate.ts';
import { transaction } from './postgres.ts';
import { requireCondition as ensure, type Run, sha } from './run.ts';
import type { Decision } from './worker.ts';

export type CleanupAdapter = {
  check(): void;
  exclusive(effect: () => Promise<void>): Promise<void>;
  verifyOwners(): Promise<void>;
  journal(pending: boolean): void;
  removeRows(): Promise<void>;
  removeFiles(): void;
  verifyClean(): Promise<void>;
};

/** Quiesce first. The durable intent outlives both the transaction and any partial file removal. */
export async function cleanup(adapter: CleanupAdapter) {
  adapter.check();
  await adapter.exclusive(async () => {
    await adapter.verifyOwners();
    adapter.check();
    adapter.journal(true);
    await adapter.removeRows();
    adapter.check();
    adapter.removeFiles();
    await adapter.verifyClean();
    adapter.check();
  });
  // Only clear the journal after the database confirms commit, never on an unknown outcome.
  adapter.check();
  adapter.journal(false);
}

// The owner supplies a per-run evidence directory separate from the disposable file root.
// Write-once intents let an interrupted file removal be distinguished from a missing source.
function entry(run: Run, event: string) {
  privateDirectory(run.target.journal);
  ensure(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(run.run));
  ensure(/^[a-z0-9-]+$/.test(event));
  return join(run.target.journal, `${run.run}-${event}.json`);
}
function directoryId(path: string) {
  privateDirectory(path);
  const dir = lstatSync(path, { bigint: true });
  return { path: sha(path), dev: String(dir.dev), ino: String(dir.ino) };
}
function identity(run: Run) {
  return {
    run: run.run,
    target: run.fingerprint,
    start: run.start,
    manifest: run.manifest,
    root: directoryId(run.target.root),
    journal: directoryId(run.target.journal),
  };
}

/** Pin both directories and explicit no-stage evidence before the first DDL. */
export function beginRun(run: Run, digest: string) {
  ensure(run.name === 'fresh-a' || run.name === 'fresh-b');
  ensure(readdirSync(run.target.root).length === 0 && readdirSync(run.target.journal).length === 0);
  record(run, 'empty', {
    empty: true,
    postgres: 18,
    extension: '0.8.7',
    role: 'migrator',
    digest,
    stage: 'not-started',
    revision: run.assignmentRevision,
  });
}
export function verifyRun(run: Run) {
  const start = retained(run, 'empty') as { digest: string } | undefined;
  ensure(
    start &&
      isDeepStrictEqual(start, {
        empty: true,
        postgres: 18,
        extension: '0.8.7',
        role: 'migrator',
        digest: sha(readFileSync(new URL('./migrations/001-baseline.sql', import.meta.url))),
        stage: 'not-started',
        revision: run.assignmentRevision,
      }),
  );
  return start.digest;
}
export function record(run: Run, event: string, value: unknown) {
  const path = entry(run, event);
  run.check();
  writeFileSync(path, JSON.stringify({ ...identity(run), value }), {
    flag: 'wx',
    mode: 0o400,
    flush: true,
  });
  const fd = openSync(
    run.target.journal,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
export function retained(run: Run, event: string) {
  const path = entry(run, event);
  if (!lstatSync(path, { throwIfNoEntry: false })) return undefined;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    ensure(
      st.isFile() &&
        st.uid === process.getuid?.() &&
        st.nlink === 1 &&
        (st.mode & 0o7777) === 0o400 &&
        st.size < 8192,
    );
    const data = JSON.parse(readFileSync(fd, 'utf8'));
    const { value, ...owner } = data;
    ensure(value !== undefined && isDeepStrictEqual(owner, identity(run)));
    return value as unknown;
  } finally {
    closeSync(fd);
  }
}
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
function staging(run: Run, generation: number) {
  const intent = retained(run, `seed-${generation}`) as
    | { ids: string[]; revision: number }
    | undefined;
  if (intent === undefined) return undefined;
  const { ids, revision } = intent;
  ensure(
    Array.isArray(ids) &&
      new Set(ids).size === samples.length &&
      ids.length === samples.length &&
      ids.every((id) => typeof id === 'string' && uuid.test(id)),
  );
  ensure(
    generation === 1
      ? revision === run.assignmentRevision
      : generation === 2 &&
          run.name === 'cleanup-a' &&
          Number.isInteger(revision) &&
          revision > run.assignmentRevision &&
          retained(run, 'cleaned-1') === true,
  );
  return intent;
}
export function retainedFiles(run: Run, generation: number) {
  verifyRun(run);
  const intent = staging(run, generation);
  const files: FileBinding[] = [];
  for (const [i, item] of samples.entries()) {
    const pin = retained(run, `file-${generation}-${i}`) as FileBinding | undefined;
    if (pin !== undefined) {
      ensure(
        i === files.length &&
          intent &&
          pin.fileId === intent.ids[i] &&
          pin.digest === item.digest &&
          pin.byteCount === 5,
      );
      files.push(pin);
    }
  }
  return files;
}

// Lock every row in this run, including unexpected workspaces. Never delete a partial or
// foreign inventory. Successful INSERTs leave private ownership pins before COMMIT.
async function inventory(client: Client, run: Run) {
  const { rows: sampleRows } = await client.query(
    'SELECT * FROM baseline.samples WHERE run_id=$1 FOR UPDATE',
    [run.run],
  );
  const { rows: assignmentRows } = await client.query(
    'SELECT * FROM baseline.assignments WHERE run_id=$1 FOR UPDATE',
    [run.run],
  );
  const { rows: jobs } = await client.query(
    'SELECT * FROM baseline.jobs WHERE run_id=$1 FOR UPDATE',
    [run.run],
  );
  return {
    sampleRows,
    assignmentRows,
    jobs,
    count: sampleRows.length + assignmentRows.length + jobs.length,
  };
}
function decisions(value: unknown, count: number): asserts value is Decision[] {
  ensure(Array.isArray(value) && value.length === count);
  const ids = value.flatMap((item) => [item.receipt, item.audit]);
  ensure(
    ids.every((id) => typeof id === 'string' && uuid.test(id)) && new Set(ids).size === ids.length,
  );
}
function reconcile(
  run: Run,
  generation: number,
  files: FileBinding[],
  rows: Awaited<ReturnType<typeof inventory>>,
  pending: boolean,
) {
  const stage = staging(run, generation);
  const issued = retained(run, `inserted-${generation}`);
  const committed = retained(run, `seeded-${generation}`) === true;
  const recovery = generation === 1 ? retained(run, 'recovery') : undefined;
  const confirmed = generation === 1 && retained(run, 'recovery-ready') === true;
  if (!rows.count) {
    ensure(!committed || pending);
    ensure(!recovery || pending);
    return;
  }
  const extra = rows.jobs.find((row) => row.operation_key === 'recovery');
  // An unacknowledged INSERT may have rolled back or committed as queued. The worker
  // cannot have completed an operation until its enqueue acknowledgement is durable.
  if (confirmed) ensure(recovery && extra);
  if (extra)
    ensure(recovery && extra.workspace === 'W1' && (confirmed || extra.status === 'queued'));
  if (!committed) ensure(rows.jobs.every((row) => row.status === 'queued') && !recovery);
  ensure(
    stage &&
      files.length === samples.length &&
      rows.sampleRows.length === samples.length &&
      rows.assignmentRows.length === assignments.length,
  );
  decisions(issued, samples.length);
  const revision = stage.revision;
  for (const [workspace, actor, role] of assignments) {
    const intent = retained(run, `revoking-${generation}-${actor}`);
    const revoked = retained(run, `revoked-${generation}-${actor}`) === true;
    if (intent !== undefined)
      ensure(
        intent === revision &&
          committed &&
          workspace === 'W1' &&
          (actor === 'delayed-partner' || (actor === 'partner-1' && confirmed)),
      );
    if (revoked) ensure(intent === revision);
    const expected = { run_id: run.run, workspace, actor, role, revision };
    ensure(
      rows.assignmentRows.some(
        (row) =>
          (!revoked && isDeepStrictEqual(row, { ...expected, active: true })) ||
          (intent === revision && isDeepStrictEqual(row, { ...expected, active: false })),
      ),
    );
  }
  ensure(rows.jobs.length === samples.length + (extra ? 1 : 0));
  for (const [i, item] of samples.entries()) {
    const { workspace, sample, digest, expected } = item;
    const base = { run_id: run.run, workspace, sample, generation, revision: item.revision };
    const sampleRow = {
      ...base,
      file_id: files[i].fileId,
      byte_count: 5,
      digest,
      input: JSON.stringify({ clock: run.clock, name: item.workspaceName }),
      expected,
    };
    ensure(rows.sampleRows.some((row) => isDeepStrictEqual(row, sampleRow)));
    const checkJob = (key: string, ids: Decision) => {
      const row = rows.jobs.find((row) => row.workspace === workspace && row.operation_key === key);
      const observed = retained(
        run,
        key === 'primary' ? `completed-${generation}-${i}` : 'completed-recovery',
      );
      if (observed !== undefined)
        ensure(row?.status === 'completed' && isDeepStrictEqual(observed, ids));
      const status =
        row?.status === 'queued'
          ? { status: 'queued', receipt: null, audit: null, output: null }
          : { status: 'completed', ...ids, output: 'processed' };
      ensure(
        isDeepStrictEqual(row, {
          ...base,
          operation_key: key,
          actor: item.actor.id,
          action: 'process',
          assignment_revision: revision,
          input_digest: digest,
          ...status,
        }),
      );
    };
    checkJob('primary', issued[i]);
    if (extra && workspace === 'W1') {
      ensure(run.name === 'cleanup-a' || run.name === 'recovery-a');
      decisions(recovery, 1);
      checkJob('recovery', recovery[0]);
    }
  }
}

// Independent controls live outside the disposable inventory. Check actual identities as well
// as values so that recreating the same extension, migration row or file cannot pass.
async function controls(run: Run, client: Client) {
  const digest = verifyRun(run);
  await verifyMigration(client);
  const { rows } =
    await client.query(`SELECT e.oid, e.extversion, n.nspname, h.xmin::text AS creation, h.digest,
           a.xmin::text AS control
    FROM pg_extension e JOIN pg_namespace n ON e.extnamespace=n.oid CROSS JOIN baseline.history h
    CROSS JOIN baseline.assignments a
    WHERE e.extname='vector' AND h.migration=1
      AND a.run_id='control:baseline' AND a.workspace='control' AND a.actor='nobody'
      AND a.role='none' AND a.revision=1 AND NOT a.active`);
  ensure(
    rows.length === 1 &&
      rows[0].extversion === '0.8.7' &&
      rows[0].nspname === 'public' &&
      typeof rows[0].control === 'string' &&
      /^\d+$/.test(rows[0].control) &&
      rows[0].digest === digest,
  );
  const fd = openSync(
    entry(run, 'empty'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const st = fstatSync(fd, { bigint: true });
    ensure(st.isFile() && st.nlink === 1n && st.size < 8192n);
    return sha(
      JSON.stringify([
        rows[0],
        String(st.dev),
        String(st.ino),
        String(st.ctimeNs),
        sha(readFileSync(fd)),
      ]),
    );
  } finally {
    closeSync(fd);
  }
}

export async function removeOwned(run: Run, client: Client) {
  run.check();
  const reset = run.name === 'recovery-a';
  ensure(run.operations.includes(reset ? 'reset' : 'cleanup'));
  const { root } = run.target;
  let generation: number;
  let files: FileBinding[];
  let intent: string;
  let done: string;
  let pending: boolean;
  let before: string;
  let unchanged = false;
  let rows: Awaited<ReturnType<typeof inventory>>;
  await cleanup({
    check: run.check,
    exclusive: (effect) => transaction(client, run, 'worker', effect),
    async verifyOwners() {
      // The supervisor first quiesces workers. Read the ownership snapshot only after
      // taking the same advisory lock as the seed, worker and recovery writers.
      generation = retained(run, 'seed-2') !== undefined ? 2 : 1;
      if (reset)
        ensure(
          generation === 1 &&
            retained(run, 'finalizing') === undefined &&
            retained(run, 'recovery-ready') === true &&
            retained(run, 'revoked-1-partner-1') === true,
        );
      files = retainedFiles(run, generation);
      intent = `removing-${generation}`;
      done = `cleaned-${generation}`;
      const previous = retained(run, intent);
      pending = previous !== undefined;
      before = await controls(run, client);
      if (pending) ensure(previous === before);
      const present = readdirSync(root);
      ensure(present.every((id) => files.some((file) => file.fileId === id)));
      for (const file of files) {
        if (pending && !present.includes(file.fileId)) continue;
        verifyFile(root, file);
      }
      rows = await inventory(client, run);
      reconcile(run, generation, files, rows, pending);
      if (retained(run, done) !== undefined) ensure(pending && !rows.count && !present.length);
    },
    journal(active) {
      if (active && !reset && retained(run, 'finalizing') === undefined)
        record(run, 'finalizing', true);
      if (active && !pending) record(run, intent, before);
      if (!active && retained(run, done) !== true) record(run, done, true);
    },
    async removeRows() {
      // Only locked, independently reconstructed rows qualify for these exact-key deletes.
      for (const row of rows.jobs) {
        run.check();
        const deleted = await client.query(
          `DELETE FROM baseline.jobs WHERE run_id=$1 AND workspace=$2 AND operation_key=$3 AND generation=$4 AND assignment_revision=$5 AND receipt IS NOT DISTINCT FROM $6`,
          [
            run.run,
            row.workspace,
            row.operation_key,
            generation,
            row.assignment_revision,
            row.receipt,
          ],
        );
        ensure(deleted.rowCount === 1);
      }
      for (const row of rows.sampleRows) {
        run.check();
        const deleted = await client.query(
          `DELETE FROM baseline.samples WHERE run_id=$1 AND workspace=$2 AND sample=$3 AND generation=$4 AND file_id=$5`,
          [run.run, row.workspace, row.sample, generation, row.file_id],
        );
        ensure(deleted.rowCount === 1);
      }
      for (const row of rows.assignmentRows) {
        run.check();
        const deleted = await client.query(
          `DELETE FROM baseline.assignments WHERE run_id=$1 AND workspace=$2 AND actor=$3 AND revision=$4`,
          [run.run, row.workspace, row.actor, row.revision],
        );
        ensure(deleted.rowCount === 1);
      }
      ensure((await inventory(client, run)).count === 0);
    },
    removeFiles() {
      for (const file of files) {
        if (pending && !readdirSync(root).includes(file.fileId)) continue;
        run.check();
        removeFile(root, file);
      }
    },
    async verifyClean() {
      ensure(readdirSync(root).length === 0 && (await inventory(client, run)).count === 0);
      unchanged = (await controls(run, client)) === before;
      ensure(unchanged);
    },
  });
  return unchanged;
}
