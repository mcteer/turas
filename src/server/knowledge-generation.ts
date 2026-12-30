import type { Client } from 'pg';
import type { Writer } from './data-command.ts';
import { validId } from './data-policy.ts';

export function verifyReplay(
  from: number,
  to: number,
  events: { sequence: number; source: string }[],
) {
  if (
    !Number.isSafeInteger(from) ||
    from < 0 ||
    !Number.isSafeInteger(to) ||
    to - from !== events.length ||
    events.some((event, i) => event.sequence !== from + i + 1)
  )
    throw Error('missing generation event');
  return [...new Set(events.map((e) => e.source))];
}
type Request = {
  workspace: string;
  current: string;
  target: string;
  policy: number;
  action: 'prepare' | 'switch' | 'rollback';
};

export async function lockWorkspace(client: Client, workspace: string, policy: number) {
  const auth = await client.query(
    "SELECT FROM customer_data.workspace WHERE id=$1 AND state='active' AND policy_revision=$2 FOR SHARE",
    [workspace, policy],
  );
  return auth.rowCount === 1;
}

/** The only supported rebuild reuses identical vector space and parser settings.
 * Each operation runs in a separate trusted transaction. No provider work here. */
export function rebuild(write: Writer, request: Request, lockPolicy = lockWorkspace) {
  const { workspace, current, target, policy, action } = request;
  if (
    ![workspace, current, target].every(validId) ||
    current === target ||
    !['prepare', 'switch', 'rollback'].includes(action)
  )
    throw Error('invalid generation request');
  return write(async (client) => {
    const args = [workspace, current, target];
    if (!(await lockPolicy(client, workspace, policy))) throw Error('policy drift');
    const lock = await client.query(
      'SELECT position::int FROM knowledge.checkpoint WHERE workspace=$1 FOR UPDATE',
      [workspace],
    );
    if (lock.rowCount !== 1) throw Error('missing checkpoint');
    const position = lock.rows[0].position;
    if (action === 'prepare') {
      await client.query(
        `INSERT INTO knowledge.generation(workspace,id,model,width,metric,tokenizer,parser,ranking,floor,watermark,state)
 SELECT workspace,$3,model,width,metric,tokenizer,parser,ranking,floor,0,'building'
 FROM knowledge.generation WHERE workspace=$1 AND id=$2 AND state='active'`,
        args,
      );
    }
    const pair = await client.query(
      `SELECT b.watermark::int FROM knowledge.generation a JOIN knowledge.generation b USING(workspace)
 WHERE a.workspace=$1 AND a.id=$2 AND b.id=$3 AND a.state='active' AND b.state=$4
 AND (a.model,a.width,a.metric,a.tokenizer,a.parser,a.ranking,a.floor)=
 (b.model,b.width,b.metric,b.tokenizer,b.parser,b.ranking,b.floor)
 FOR UPDATE OF a,b`,
      [...args, action === 'rollback' ? 'retired' : 'building'],
    );
    if (pair.rowCount !== 1) throw Error('incompatible generation');
    const from = pair.rows[0].watermark;
    const events = await client.query(
      'SELECT position::int AS sequence,source FROM knowledge.change WHERE workspace=$1 AND position>$2 ORDER BY position LIMIT 10001',
      [workspace, from],
    );
    if (events.rows.length > 10000) throw Error('rebuild limit');
    const ids = verifyReplay(from, position, events.rows);
    await replay(client, args, ids, policy);
    if (action !== 'prepare') {
      // Transfer pending dispatches exactly once. Completed vector receipts retain
      // their original generation, unresolved attempts prevent the switch above.
      await client.query(
        `UPDATE knowledge.job j SET generation=$3,fence=fence+1
 FROM knowledge.passage p WHERE j.workspace=$1 AND j.generation=$2
 AND (p.workspace,p.generation,p.id)=(j.workspace,$3,j.passage)
 AND j.state='queued'`,
        args,
      );
    }
    await client.query(
      'UPDATE knowledge.generation SET watermark=$3 WHERE workspace=$1 AND id=$2',
      [workspace, target, position],
    );
    if (action !== 'prepare') {
      await client.query(
        "UPDATE knowledge.generation SET state='retired',watermark=$3 WHERE workspace=$1 AND id=$2",
        [workspace, current, position],
      );
      await client.query(
        "UPDATE knowledge.generation SET state='active' WHERE workspace=$1 AND id=$2",
        [workspace, target],
      );
    }
    return position;
  });
}

async function replay(c: Client, args: string[], ids: string[], policy: number) {
  const [workspace, , target] = args;
  // Cleanup can lag withdrawal, but never copy expired or unverified parents.
  const inconsistent = await c.query(
    `SELECT FROM knowledge.source s
 LEFT JOIN knowledge.revision r ON (r.workspace,r.id)=(s.workspace,s.revision)
 LEFT JOIN knowledge.observation o ON (o.workspace,o.customer,o.id,o.audience)=(s.workspace,s.customer,s.observation,s.audience)
 WHERE s.workspace=$1 AND s.active AND (
 NOT EXISTS(SELECT FROM knowledge.passage p WHERE (p.workspace,p.source,p.epoch,p.generation)=(s.workspace,s.id,s.epoch,$2))
 OR NOT (coalesce(r.state='active' AND (r.expires IS NULL OR r.expires>clock_timestamp()),false)
 OR coalesce(o.status<>'withdrawn' AND knowledge.supported(s.workspace,s.customer,o.support,o.support_digest,s.audience),false))
 OR EXISTS (SELECT FROM knowledge.dependency d LEFT JOIN knowledge.source parent
 ON (parent.workspace,parent.id,parent.epoch)=(d.workspace,d.source,d.epoch)
 WHERE d.workspace=s.workspace AND d.consumer=s.id AND (d.stale OR parent.active IS DISTINCT FROM true)))
 LIMIT 1`,
    args.slice(0, 2),
  );
  if (inconsistent.rowCount) throw Error('unavailable rebuild source');
  const unsafe = await c.query(
    `SELECT FROM knowledge.job WHERE workspace=$1 AND generation=ANY($2::uuid[])
 AND (state IN ('leased','sent','unknown') OR policy<>$3 OR (state='queued' AND dispatches>0)) LIMIT 1`,
    [workspace, args.slice(1), policy],
  );
  if (unsafe.rowCount) throw Error('unresolved processing');
  await c.query(
    'DELETE FROM knowledge.passage WHERE workspace=$1 AND generation=$2 AND source=ANY($3::uuid[])',
    [workspace, target, ids],
  );
  await c.query(
    `INSERT INTO knowledge.passage(workspace,generation,id,source,epoch,ordinal,body,digest,basis,locators)
 SELECT p.workspace,$3,p.id,p.source,p.epoch,p.ordinal,p.body,p.digest,p.basis,p.locators
 FROM knowledge.passage p JOIN knowledge.source s ON (s.workspace,s.id,s.epoch)=(p.workspace,p.source,p.epoch)
 WHERE p.workspace=$1 AND p.generation=$2 AND s.active AND p.source=ANY($4::uuid[])`,
    [...args, ids],
  );
  const representations = (
    g: string,
  ) => `SELECT p.id,p.source,p.epoch,p.ordinal,p.digest,p.basis,p.locators
 FROM knowledge.passage p JOIN knowledge.source s ON (s.workspace,s.id,s.epoch)=(p.workspace,p.source,p.epoch)
 WHERE p.workspace=$1 AND p.generation=${g} AND s.active`;
  const original = representations('$2'),
    shadow = representations('$3');
  const delta = await c.query(
    `(${original} EXCEPT ${shadow}) UNION ALL (${shadow} EXCEPT ${original}) LIMIT 1`,
    args,
  );
  if (delta.rowCount) throw Error('generation mismatch');
  // Refresh vectors at the fence as an active generation can finish work
  // without changing the underlying source epoch.
  await c.query('DELETE FROM knowledge.embedding WHERE workspace=$1 AND generation=$2', [
    workspace,
    target,
  ]);
  await c.query(
    `INSERT INTO knowledge.embedding(workspace,generation,passage,source,epoch,digest,value)
 SELECT e.workspace,$3,e.passage,e.source,e.epoch,e.digest,e.value FROM knowledge.embedding e
 JOIN knowledge.passage p ON (p.workspace,p.generation,p.id)=(e.workspace,$3,e.passage)
 WHERE e.workspace=$1 AND e.generation=$2`,
    args,
  );
}
