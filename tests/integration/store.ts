import type { Client } from 'pg';
import type { ProcessedSample, ReadAdapter } from '../../src/server/operation.ts';
import { type FileBinding, readFileBytes, verifyFile } from './files.ts';

/** Use the admitted reader's checked-out client with fresh statement snapshots, not a cached grant. */
export function readAdapter(
  client: Pick<Client, 'query' | 'getTransactionStatus'>,
  root: string,
  file: FileBinding,
  recheck: () => Promise<void>,
  checkGrant: () => void,
): ReadAdapter {
  const bound = Object.freeze({ ...file });
  return {
    async authorize(key) {
      if (key.fileId !== bound.fileId || key.digest !== bound.digest) return false;
      // A dedicated idle checkout gives each statement its own snapshot, including
      // under a server default of repeatable read. Do not reuse a caller transaction.
      if (client.getTransactionStatus() !== 'I') return false;
      await recheck();
      if (client.getTransactionStatus() !== 'I') return false;
      const { rows } = await client.query(
        `SELECT active FROM baseline.assignments
         WHERE run_id = $1 AND workspace = $2 AND actor = $3 AND revision = $4`,
        [key.run, key.workspace, key.actor, key.assignmentRevision],
      );
      if (client.getTransactionStatus() !== 'I' || rows.length !== 1 || rows[0].active !== true)
        return false;
      // A local grant may expire in flight. No further session query after the scope check.
      return checkGrant() === undefined;
    },
    async lookup(key) {
      // A reader need not be the job actor. Only the primary job identifies the delivered result;
      // recovery jobs may legitimately process the same sample again under separate operation keys.
      const { rows } = await client.query<ProcessedSample>(
        `SELECT s.run_id AS run, s.workspace, s.sample, s.generation, s.file_id AS "fileId",
                s.byte_count AS "byteCount", s.digest, j.output AS status
           FROM baseline.samples s JOIN baseline.jobs j
             ON j.run_id = s.run_id AND j.workspace = s.workspace AND j.sample = s.sample
            AND j.generation = s.generation AND j.revision = s.revision AND j.input_digest = s.digest
          WHERE s.run_id = $1 AND s.workspace = $2 AND s.sample = $3 AND s.generation = $4
            AND s.file_id = $5 AND s.digest = $6 AND s.byte_count = $7
            AND j.operation_key = 'primary' AND j.status = 'completed' AND j.receipt IS NOT NULL
            AND j.output = 'processed' AND j.output = s.expected`,
        [
          key.run,
          key.workspace,
          key.sample,
          key.generation,
          key.fileId,
          key.digest,
          bound.byteCount,
        ],
      );
      return rows.length === 1 ? rows[0] : null;
    },
    read: () => readFileBytes(root, bound),
    verify() {
      verifyFile(root, bound);
      return checkGrant();
    },
  };
}
