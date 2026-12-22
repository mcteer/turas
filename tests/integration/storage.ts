import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import type { Client } from 'pg';
import { guardMutation } from '../../scripts/baseline/storage-manifest.ts';
import { type ReadBinding, readScoped } from '../../src/server/operation.ts';
import { beginRun, record, removeOwned, retained, retainedFiles, verifyRun } from './cleanup.ts';
import { type FileBinding, stageFile } from './files.ts';
import { assignments, jobFor, samples, seedDigest } from './fixtures.ts';
import { migrate, verifyMigration } from './migrate.ts';
import { open, recheck, transaction } from './postgres.ts';
import { requireCondition as ensure, type Job, type Run } from './run.ts';
import { readAdapter } from './store.ts';
import { type Decision, decision, launchWorker } from './worker.ts';

export async function repeatSample<T>(
  check: () => void,
  reset: () => Promise<void>,
  reseed: () => Promise<T>,
): Promise<T> {
  await guardMutation(check, reset);
  return guardMutation(check, reseed);
}

async function enqueue(client: Client, run: Run, job: Job) {
  run.check();
  await client.query(
    `INSERT INTO baseline.jobs (run_id,workspace,sample,generation,operation_key,actor,action,revision,input_digest,assignment_revision,status)
    VALUES ($1,$2,$3,$4,$5,$6,'process',$7,$8,$9,'queued')`,
    [
      run.run,
      job.workspace,
      job.sample,
      job.generation,
      job.key,
      job.actor,
      job.revision,
      job.digest,
      job.assignmentRevision,
    ],
  );
}
async function result(client: Client, run: Run, job: Job, issued: Decision, queued = false) {
  await recheck(client, run, 'worker');
  const { rows } = await client.query(
    `SELECT j.status,j.receipt,j.output,j.audit FROM baseline.jobs j
    JOIN baseline.assignments a ON a.run_id=j.run_id AND a.workspace=j.workspace AND a.actor=j.actor AND a.revision=j.assignment_revision
    WHERE j.run_id=$1 AND j.workspace=$2 AND j.operation_key=$3 AND j.input_digest=$4 AND j.generation=$5 AND j.assignment_revision=$6 AND a.active`,
    [run.run, job.workspace, job.key, job.digest, job.generation, job.assignmentRevision],
  );
  run.check();
  ensure(rows.length === 1);
  const row = rows[0];
  if (queued)
    ensure(
      row.status === 'queued' && row.receipt === null && row.output === null && row.audit === null,
    );
  else
    ensure(
      row.status === 'completed' &&
        row.receipt === issued.receipt &&
        row.audit === issued.audit &&
        row.output === 'processed',
    );
  return { receipt: row.receipt as string, count: rows.length };
}

/** Stage under durable ownership before any row references the bytes. No reader may seed. */
export async function seed(
  run: Run,
  client: Client,
  generation = 1,
  revision = run.assignmentRevision,
) {
  ensure(run.operations.includes('seed') && run.operations.includes('worker'));
  const { files, jobs, issued } = await transaction(client, run, 'worker', async () => {
    await verifyMigration(client);
    ensure(
      retained(run, 'finalizing') === undefined &&
        retained(run, `removing-${generation}`) === undefined &&
        retained(run, `cleaned-${generation}`) === undefined,
    );
    // A competing final cleanup may have completed between reset and reseed.
    if (generation === 2)
      ensure(
        retained(run, 'recovery-ready') === true &&
          retained(run, 'revoked-1-partner-1') === true &&
          retained(run, 'removing-1') !== undefined,
      );
    ensure(readdirSync(run.target.root).length === 0);
    verifyRun(run);
    ensure(
      generation === 1
        ? revision === run.assignmentRevision
        : generation === 2 &&
            run.name === 'recovery-a' &&
            revision === run.nextAssignmentRevision &&
            retained(run, 'cleaned-1') === true,
    );
    const ids = samples.map(() => randomUUID());
    const issued = samples.map(() => decision());
    record(run, `seed-${generation}`, { ids, revision });
    const files = samples.map((item, i) => {
      run.check();
      const file = stageFile(run.target.root, ids[i], item.bytes);
      record(run, `file-${generation}-${i}`, file);
      ensure(file.digest === item.digest && file.byteCount === 5);
      return file;
    });
    const jobs = samples.map((item, i) =>
      jobFor(run.run, ids[i], generation, revision, 'primary', item),
    );
    for (const [workspace, actor, role] of assignments) {
      run.check();
      await client.query(
        `INSERT INTO baseline.assignments(run_id,workspace,actor,role,revision,active) VALUES ($1,$2,$3,$4,$5,true)`,
        [run.run, workspace, actor, role, revision],
      );
    }
    for (const [i, item] of samples.entries()) {
      run.check();
      await client.query(
        `INSERT INTO baseline.samples (run_id,workspace,sample,generation,revision,file_id,byte_count,digest,input,expected)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          run.run,
          item.workspace,
          item.sample,
          generation,
          item.revision,
          ids[i],
          files[i].byteCount,
          item.digest,
          JSON.stringify({ clock: run.clock, name: item.workspaceName }),
          item.expected,
        ],
      );
      await enqueue(client, run, jobs[i]);
    }
    record(run, `inserted-${generation}`, issued);
    return { files, jobs, issued };
  });
  record(run, `seeded-${generation}`, true);
  for (const [i, job] of jobs.entries()) {
    await launchWorker(run, { job, file: files[i], issued: issued[i] });
    await result(client, run, job, issued[i]);
    record(run, `completed-${generation}-${i}`, issued[i]);
  }
  return { files, jobs, issued };
}

async function revoke(run: Run, writer: Client, actor: string, revision = run.assignmentRevision) {
  ensure(run.operations.includes('revoke'));
  const generation = revision === run.assignmentRevision ? 1 : 2;
  const key = `${generation}-${actor}`;
  await transaction(writer, run, 'worker', async () => {
    ensure(
      retained(run, 'finalizing') === undefined &&
        retained(run, `removing-${generation}`) === undefined &&
        retained(run, `cleaned-${generation}`) === undefined,
    );
    run.check();
    const change = await writer.query(
      `UPDATE baseline.assignments SET active=false WHERE run_id=$1 AND workspace='W1' AND actor=$2 AND revision=$3 AND active`,
      [run.run, actor, revision],
    );
    ensure(change.rowCount === 1);
    // Record the exact locked transition before COMMIT, then confirm only on acknowledgement.
    record(run, `revoking-${key}`, revision);
  });
  record(run, `revoked-${key}`, true);
}
function binding(job: Job): ReadBinding {
  const { run, workspace, sample, generation, fileId, digest, actor, assignmentRevision } = job;
  return { run, workspace, sample, generation, fileId, digest, actor, assignmentRevision };
}
async function verifyReads(
  run: Run,
  client: Client,
  reader: Client,
  data: Awaited<ReturnType<typeof seed>>,
) {
  const { jobs, files } = data;
  const read = async (key: ReadBinding, file: FileBinding, delayed = false) => {
    const adapter = readAdapter(
      reader,
      run.target.root,
      file,
      () => recheck(reader, run, 'reader'),
      run.check,
    );
    let fetched = false,
      revoked = false,
      error = false;
    const response = await readScoped(key, {
      ...adapter,
      async authorize(scope) {
        try {
          if (delayed && fetched) {
            await revoke(run, client, key.actor, key.assignmentRevision);
            revoked = true;
          }
          return await adapter.authorize(scope);
        } catch {
          error = true;
          return false;
        }
      },
      read(scope) {
        const bytes = adapter.read(scope);
        fetched = true;
        return bytes;
      },
    });
    ensure(!error && (!delayed || revoked));
    run.check();
    return response;
  };
  const key = binding(jobs[0]);
  const allowed: string[] = [];
  for (const [workspace, actor, role] of assignments.slice(0, 3)) {
    const value = await read({ ...key, workspace, actor }, files[0]);
    ensure(
      isDeepStrictEqual(value, { status: 'processed', byteCount: 5, bytes: Buffer.from('ALDER') }),
    );
    allowed.push(role);
  }
  const other = binding(jobs[1]);
  ensure(
    isDeepStrictEqual(await read(other, files[1]), {
      status: 'processed',
      byteCount: 5,
      bytes: Buffer.from('BIRCH'),
    }),
  );
  const denials = [];
  for (const [scenario, request, pin] of [
    ['cross-workspace', { ...other, actor: key.actor }, files[1]],
    ['unassigned', { ...key, actor: 'unassigned-partner' }, files[0]],
    ['absent', { ...key, sample: 'absent' }, files[0]],
    ['delayed', { ...key, actor: 'delayed-partner' }, files[0]],
    ['revoked', { ...key, actor: 'delayed-partner' }, files[0]],
  ] as const) {
    const denied = await read(request, pin, scenario === 'delayed');
    ensure(isDeepStrictEqual(denied, { status: 'unavailable' }));
    denials.push({ scenario, response: denied.status });
  }
  const value = await read(key, files[0]);
  ensure(
    value.status === 'processed' &&
      value.byteCount === 5 &&
      value.bytes.equals(Buffer.from('ALDER')),
  );
  return {
    allowed,
    denials,
    result: value.status,
    bytes: value.bytes.toString('ascii'),
    length: value.byteCount,
  };
}

async function recovery(run: Run, client: Client, reader: Client) {
  const issued = decision();
  const { file, job } = await transaction(client, run, 'worker', async () => {
    const pins = retainedFiles(run, 1);
    ensure(
      pins.length === 2 &&
        retained(run, 'seeded-1') === true &&
        retained(run, 'finalizing') === undefined &&
        retained(run, 'removing-1') === undefined &&
        retained(run, 'cleaned-1') === undefined,
    );
    const file = pins[0];
    const job = jobFor(run.run, file.fileId, 1, run.assignmentRevision, 'recovery');
    await enqueue(client, run, job);
    // A successful INSERT is ours, but not necessarily committed until confirmed below.
    record(run, 'recovery', [issued]);
    return { file, job };
  });
  record(run, 'recovery-ready', true);
  await launchWorker(run, { job, file, issued, fault: 'before-commit' });
  await result(client, run, job, issued, true);
  await launchWorker(run, { job, file, issued, fault: 'after-commit' });
  const original = await result(client, run, job, issued);
  record(run, 'completed-recovery', issued);
  await launchWorker(run, { job, file, issued });
  const replay = await result(client, run, job, issued);
  ensure(original.receipt === replay.receipt);
  await revoke(run, client, job.actor);
  const rejectOld = async (key: ReadBinding, pin: FileBinding) => {
    const adapter = readAdapter(
      reader,
      run.target.root,
      pin,
      () => recheck(reader, run, 'reader'),
      run.check,
    );
    ensure((await adapter.authorize(key)) === false);
    const response = await readScoped(key, adapter);
    ensure(isDeepStrictEqual(response, { status: 'unavailable' }));
    run.check();
    return response.status;
  };
  await rejectOld(binding(job), file);
  const next = run.nextAssignmentRevision;
  const repeated = await repeatSample(
    run.check,
    async () => {
      ensure(await removeOwned(run, client));
    },
    async () => {
      ensure(next && Number.isSafeInteger(next) && next > run.assignmentRevision);
      return seed(run, client, 2, next);
    },
  );
  const read = await verifyReads(run, client, reader, repeated);
  const revokedResult = await rejectOld(
    { ...binding(repeated.jobs[0]), assignmentRevision: job.assignmentRevision },
    repeated.files[0],
  );
  return {
    rolledBack: true,
    reconciled: true,
    receiptCount: replay.count,
    revoked: true,
    reset: true,
    repeated: true,
    key: job.key,
    replayKey: job.key,
    generation: job.generation,
    nextGeneration: repeated.jobs[0].generation,
    assignmentRevision: job.assignmentRevision,
    nextAssignmentRevision: repeated.jobs[0].assignmentRevision,
    repeatedResult: `${read.result}:${read.length}:${read.bytes}`,
    revokedResult,
  };
}

/** Only the authenticated dispatcher reaches this entry. The single worker connection is never the migrator. */
export async function storage(run: Run) {
  run.check();
  const common = {
    case: run.name,
    mode: run.mode,
    grant: run.grant,
    manifest: run.manifest,
    input: run.input,
    run: run.run,
    target: run.fingerprint,
  };
  const fresh = run.name === 'fresh-a' || run.name === 'fresh-b';
  let migration: Awaited<ReturnType<typeof migrate>> | undefined;
  if (fresh) {
    const migrator = await open(run, 'migrator');
    try {
      migration = await migrate(migrator, run, (digest) => beginRun(run, digest));
    } finally {
      await migrator.end();
    }
  }
  verifyRun(run);
  const client = await open(run, 'worker');
  try {
    await verifyMigration(client);
    if (run.name === 'cleanup-a' || run.name === 'cleanup-b') {
      const controls = await removeOwned(run, client);
      return {
        ...common,
        id: randomUUID(),
        start: run.start,
        verified: true,
        controls,
        remaining: 0,
      };
    }
    const reader = await open(run, 'reader');
    try {
      await verifyMigration(reader);
      if (run.name === 'recovery-a')
        return { ...common, id: randomUUID(), ...(await recovery(run, client, reader)) };
      ensure(fresh && migration);
      const data = await seed(run, client);
      const reads = await verifyReads(run, client, reader, data);
      const receipt = await result(client, run, data.jobs[0], data.issued[0]);
      return {
        ...common,
        id: run.start,
        empty: true,
        roles: true,
        postgres: 18,
        extension: '0.8.7',
        ...migration,
        workerProcess: true,
        seed: seedDigest,
        ...receipt,
        ...reads,
      };
    } finally {
      await reader.end();
    }
  } finally {
    await client.end();
  }
}
