import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { Client } from 'pg';
import { createRunHandle } from '../../src/server/operation.ts';
import { runWorker } from '../../src/worker/main.ts';
import { authenticate, roleFile } from './admission.ts';
import { type FileBinding, verifyFile } from './files.ts';
import { jobFor, samples } from './fixtures.ts';
import { verifyMigration } from './migrate.ts';
import { open, recheck, transaction } from './postgres.ts';
import { requireCondition as ensure, type Job, type Run } from './run.ts';

class Interrupted extends Error {}

export type Fault = 'before-commit' | 'after-commit';
export type Decision = { receipt: string; audit: string };
export function decision(): Decision {
  return { receipt: randomUUID(), audit: randomUUID() };
}
export type JobStore = {
  prepare(job: Job): Promise<void>;
  locked(
    job: Job,
    effect: (
      row: { job: Job; status: string; receipt: string | null },
      complete: (receipt: string) => Promise<void>,
    ) => Promise<string>,
  ): Promise<string>;
  authorize(job: Job): Promise<void>;
};

/** A committed receipt is returned only after reauthorization. Mutation and receipt share a lock. */
export async function processJob(
  store: JobStore,
  job: Job,
  fault?: Fault,
  issued?: Decision,
): Promise<string> {
  await store.authorize(job);
  await store.prepare(job);
  const receipt = await store.locked(job, async (row, complete) => {
    await store.authorize(job);
    ensure(isDeepStrictEqual(row.job, job));
    if (row.status === 'completed') {
      ensure(row.receipt && (!issued || row.receipt === issued.receipt));
      return row.receipt;
    }
    ensure(row.status === 'queued' && row.receipt === null);
    const id = issued?.receipt ?? randomUUID();
    await complete(id);
    await store.authorize(job);
    if (fault === 'before-commit') throw new Interrupted('rollback');
    return id;
  });
  if (fault === 'after-commit') throw new Interrupted('lost acknowledgement');
  await store.authorize(job);
  return receipt;
}

function postgresStore(client: Client, run: Run, file: FileBinding, issued: Decision): JobStore {
  return {
    async authorize(job) {
      await recheck(client, run, 'worker');
      const result = await client.query(
        `SELECT 1 FROM baseline.assignments WHERE run_id=$1 AND workspace=$2 AND actor=$3 AND revision=$4 AND active`,
        [run.run, job.workspace, job.actor, job.assignmentRevision],
      );
      ensure(result.rowCount === 1);
    },
    async prepare(job) {
      ensure(job.fileId === file.fileId && job.digest === file.digest);
      verifyFile(run.target.root, file);
    },
    locked(job, effect) {
      return transaction(client, run, 'worker', async () => {
        const keys = [run.run, job.workspace, job.key];
        const { rows } = await client.query(
          `SELECT j.status,j.receipt,j.audit,j.output,j.run_id AS run,j.workspace,j.sample,j.generation,
            j.actor,j.operation_key AS key,j.revision,j.input_digest AS digest,j.assignment_revision AS "assignmentRevision",s.file_id AS "fileId"
          FROM baseline.jobs j JOIN baseline.samples s USING (run_id,workspace,sample,generation,revision)
          JOIN baseline.assignments a ON a.run_id=j.run_id AND a.workspace=j.workspace AND a.actor=j.actor
          WHERE j.run_id=$1 AND j.workspace=$2 AND j.operation_key=$3 AND j.action='process' AND a.active
            AND s.digest=j.input_digest AND s.byte_count=$4 AND a.revision=j.assignment_revision FOR UPDATE OF j,a,s`,
          [...keys, file.byteCount],
        );
        ensure(rows.length === 1);
        const { status, receipt, audit, output, ...bound } = rows[0];
        if (status === 'completed') ensure(audit === issued.audit && output === 'processed');
        return effect({ job: bound, status, receipt }, async (id) => {
          run.check();
          const update = await client.query(
            `UPDATE baseline.jobs SET status='completed', receipt=$4, output='processed', audit=$5
            WHERE run_id=$1 AND workspace=$2 AND operation_key=$3 AND status='queued'`,
            [...keys, id, issued.audit],
          );
          ensure(update.rowCount === 1);
        });
      });
    },
  };
}

type Work = { job: Job; file: FileBinding; issued: Decision; fault?: Fault };
export function workerPermissions(root: string, local = false) {
  // Node interprets '*' as a wildcard even in an absolute allowlist entry.
  ensure(!root.includes('*') && !process.cwd().includes('*'));
  return [
    '--permission',
    `--allow-fs-read=${process.cwd()}`,
    `--allow-fs-read=${root}`,
    ...(local ? ['--allow-fs-read=/etc/turas/server.crt'] : []),
  ];
}
// Only a fixed worker program and one already selected file/job are passed to the child.
// No URL, secret, environment or caller-supplied path is ever put on its command line.
export async function launchWorker(run: Run, work: Work): Promise<void> {
  run.check();
  const fd = roleFile(run.credentialRoot, 'worker');
  try {
    const args = [
      ...workerPermissions(run.target.root, run.target.project === 'orbstack'),
      fileURLToPath(import.meta.url),
      run.name,
    ];
    const child = spawn(process.execPath, args, {
      env: Object.create(null),
      stdio: [0, 'ignore', 'ignore', fd, 'ipc'],
      timeout: 35_000,
      killSignal: 'SIGKILL',
    });
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) =>
        code === (work.fault ? 3 : 0) ? resolve() : reject(Error('worker attempt unresolved')),
      );
      child.send(work, (error) => {
        if (error) child.kill('SIGKILL');
      });
    });
  } finally {
    closeSync(fd);
  }
  run.check();
}

async function childAttempt(work: Work) {
  const { assertFrozen } = await import('../../scripts/baseline/storage-manifest.ts');
  const grant = authenticate(process.argv[2] as Run['name'], assertFrozen, true);
  const { job, file, fault } = work;
  const recovery = grant.name === 'recovery-a';
  const repeat = recovery && job.generation === 2;
  const revision = repeat ? grant.nextAssignmentRevision : grant.assignmentRevision;
  ensure(revision && (!repeat || revision > grant.assignmentRevision));
  ensure(
    !fault || (recovery && !repeat && (fault === 'before-commit' || fault === 'after-commit')),
  );
  const fixture = samples.find((item) => item.workspace === job.workspace);
  ensure(fixture && (!recovery || repeat || fixture.workspace === 'W1'));
  ensure(
    isDeepStrictEqual(
      job,
      jobFor(
        grant.run,
        file.fileId,
        repeat ? 2 : 1,
        revision,
        recovery && !repeat ? 'recovery' : 'primary',
        fixture,
      ),
    ),
  );
  let interrupted = false;
  const result = await runWorker(
    createRunHandle(async (signal) => {
      const run = {
        ...grant,
        check: () => {
          signal.throwIfAborted();
          grant.check();
        },
      };
      const client = await open(run, 'worker');
      try {
        await verifyMigration(client);
        await processJob(postgresStore(client, run, file, work.issued), job, fault, work.issued);
        verifyFile(run.target.root, file);
        run.check();
      } catch (error) {
        interrupted = error instanceof Interrupted;
        throw error;
      } finally {
        await client.end();
      }
    }),
  );
  // Distinguish the deliberate interruption from a timeout, SQL failure or unexpected death.
  return result.status === 'completed' ? 0 : interrupted ? 3 : 1;
}
if (import.meta.main) {
  process.exitCode = 2;
  if (process.connected)
    process.once('message', async (message: Work) => {
      process.disconnect();
      process.exitCode = await childAttempt(message).catch(() => 1);
    });
}
