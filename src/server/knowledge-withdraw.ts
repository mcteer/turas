import type { Writer } from './data-command.ts';
import { validId } from './data-policy.ts';

/** Run only from a privileged isolated processing transaction. Removal already
 * denies reads. Job attempts remain auditable after derived content is erased. */
export async function purgeRetired(write: Writer, workspace: string) {
  if (!validId(workspace)) throw Error('missing workspace');
  return write(async (client) => {
    const { rows } = await client.query<{ source: string; epoch: string }>(
      `SELECT p.source,p.epoch
 FROM knowledge.purge p JOIN knowledge.source s ON (s.workspace,s.id)=(p.workspace,p.source)
 WHERE p.workspace=$1 AND NOT s.active AND s.epoch=p.epoch AND p.due<=clock_timestamp()
 ORDER BY p.due,p.source LIMIT 32 FOR UPDATE OF p SKIP LOCKED FOR SHARE OF s`,
      [workspace],
    );
    for (const { source, epoch } of rows) {
      await client.query(
        'DELETE FROM knowledge.passage WHERE workspace=$1 AND source=$2 AND epoch<$3',
        [workspace, source, epoch],
      );
      await client.query(
        'DELETE FROM knowledge.purge WHERE workspace=$1 AND source=$2 AND epoch=$3',
        [workspace, source, epoch],
      );
    }
    return rows.length;
  });
}
