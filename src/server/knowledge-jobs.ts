export const model = 'openai/text-embedding-3-small';
export function vectorOK(input: unknown): input is number[] {
  if (!Array.isArray(input) || input.length !== 1536) return false;
  let norm = 0;
  for (const n of input) {
    if (typeof n !== 'number' || !Number.isFinite(Math.fround(n))) return false;
    norm += Math.fround(n) ** 2;
  }
  return Math.fround(norm) > 0 && Number.isFinite(Math.fround(norm));
}

export function retryAt(now: number, attempt: number, jitter: number) {
  const wait = [60000, 300000, 1800000][attempt - 1];
  if (!wait || !Number.isSafeInteger(now) || !Number.isFinite(jitter) || jitter < 0 || jitter > 1)
    return null;
  return now + Math.round(wait * (0.9 + jitter * 0.2));
}
type Reading = { time: number; age: number };
export function backlogAlert(prior: Reading | null, current: Reading) {
  return (
    !!prior &&
    current.time - prior.time === 60000 &&
    [prior.age, current.age].every((a) => Number.isSafeInteger(a) && a > 900000)
  );
}

import { createHash, randomUUID } from 'node:crypto';
import type { Job, Outcome, Port } from '../worker/knowledge.ts';
import type { Writer } from './data-command.ts';
import { lockWorkspace } from './knowledge-generation.ts';

/** Each method gets its own trusted transaction. Only the isolated writer
 * owns these tables. No worker credential or provider is installed on the web host. */
export function jobPort(
  write: Writer,
  workspace: string,
  policy: number,
  send: Port['send'],
  jitter: () => number = Math.random,
  lockPolicy = lockWorkspace,
): Port {
  const eligible = ` FROM knowledge.job j
 JOIN knowledge.generation g ON (g.workspace,g.id)=(j.workspace,j.generation)
 JOIN knowledge.source s ON (s.workspace,s.id,s.epoch)=(j.workspace,j.source,j.epoch)
 JOIN knowledge.passage p ON (p.workspace,p.generation,p.id,p.digest)=(j.workspace,j.generation,j.passage,j.digest)
 WHERE j.workspace=$1 AND j.policy=$2 AND j.destination='isolated' AND s.active
 AND g.state IN ('active','building') AND g.model='openai/text-embedding-3-small'
 AND g.width=1536 AND g.tokenizer='cl100k_base' AND g.parser='unit-v1'
 AND NOT EXISTS(SELECT FROM knowledge.dependency d LEFT JOIN knowledge.source parent
 ON (parent.workspace,parent.id,parent.epoch)=(d.workspace,d.source,d.epoch)
 LEFT JOIN knowledge.revision original ON (original.workspace,original.id)=(parent.workspace,parent.revision)
 WHERE d.workspace=s.workspace AND d.consumer=s.id AND (d.stale OR parent.active IS DISTINCT FROM true
 OR original.state IS DISTINCT FROM 'active' OR original.expires<=clock_timestamp()))
 AND (EXISTS(SELECT FROM knowledge.revision r WHERE (r.workspace,r.id)=(s.workspace,s.revision)
 AND r.state='active' AND (r.expires IS NULL OR r.expires>clock_timestamp()))
 OR EXISTS(SELECT FROM knowledge.observation o WHERE (o.workspace,o.id)=(s.workspace,s.observation)
 AND o.status<>'withdrawn' AND knowledge.supported(o.workspace,o.customer,o.support,o.support_digest,o.audience)))`;
  const params = (j: Job) => [
    workspace,
    policy,
    j.generation,
    j.passage,
    j.fence,
    j.source,
    j.epoch,
    j.digest,
  ];
  const match = ` AND (j.generation,j.passage,j.fence,j.source,j.epoch,j.digest)=($3,$4,$5,$6,$7,decode($8,'hex'))`;
  const lock = ' FOR UPDATE OF j FOR SHARE OF s,g,p';
  const claim = () =>
    write(async (c) => {
      // A saved job policy is only a ceiling. Re-lock the current workspace
      // before releasing text, authorizing egress or storing a delayed result.
      if (!(await lockPolicy(c, workspace, policy))) return null;
      const result = await c.query<Job>(
        `WITH candidate AS (SELECT j.*,p.body ${eligible}
 AND ((j.state='queued' AND j.due<=clock_timestamp()) OR (j.state='leased' AND j.lease_until<=clock_timestamp()))
 ORDER BY j.due,j.passage LIMIT 1 FOR UPDATE OF j SKIP LOCKED FOR SHARE OF s,g,p)
 UPDATE knowledge.job j SET state='leased',fence=j.fence+1,lease_until=clock_timestamp()+interval '20 seconds'
 FROM candidate q WHERE (j.workspace,j.generation,j.passage)=(q.workspace,q.generation,q.passage)
 RETURNING j.workspace,j.generation,j.passage,j.source,j.policy,j.destination,j.epoch::int,j.fence::int,
 encode(j.digest,'hex') AS digest,q.body AS text,floor(extract(epoch from j.lease_until)*1000)::float8 AS until`,
        [workspace, policy],
      );
      return result.rows[0] ?? null;
    });
  const intent = (job: Job) =>
    write(async (c) => {
      if (job.workspace !== workspace || job.policy !== policy || job.destination !== 'isolated')
        return null;
      if (
        createHash('sha256').update(job.text).digest('hex') !== job.digest ||
        !(await lockPolicy(c, workspace, policy))
      )
        return null;
      const id = randomUUID();
      const result = await c.query(
        `WITH live AS (SELECT j.* ${eligible} ${match}
 AND j.state='leased' AND j.lease_until>clock_timestamp() AND j.dispatches<4 ${lock}),
 dispatched AS (UPDATE knowledge.job j SET state='sent',dispatches=j.dispatches+1
 FROM live l WHERE (j.workspace,j.generation,j.passage)=(l.workspace,l.generation,l.passage) RETURNING j.*)
 INSERT INTO knowledge.attempt(workspace,generation,passage,fence,intent)
 SELECT workspace,generation,passage,fence,$9 FROM dispatched`,
        [...params(job), id],
      );
      return result.rowCount === 1 ? id : null;
    });
  const settle = (job: Job, id: string, result: Outcome) =>
    write(async (c) => {
      if (job.workspace !== workspace || job.policy !== policy || job.destination !== 'isolated')
        return false;
      if (!(await lockPolicy(c, workspace, policy))) return false;
      const args = params(job);
      const current = await c.query(
        `SELECT j.state,j.dispatches,j.lease_until>clock_timestamp() AS fresh ${eligible} ${match} ${lock}`,
        args,
      );
      if (current.rowCount !== 1) return false;
      const row = current.rows[0];
      const attempt = await c.query(
        `SELECT receipt,outcome,usage_micros FROM knowledge.attempt WHERE
 (workspace,generation,passage,fence,intent)=($1,$2,$3,$4,$5) FOR UPDATE`,
        [workspace, job.generation, job.passage, job.fence, id],
      );
      if (attempt.rowCount !== 1) return false;
      const prior = attempt.rows[0];
      if (row.state === 'done')
        return (
          result.kind === 'success' &&
          prior.receipt === result.receipt &&
          String(prior.usage_micros) === String(result.micros) &&
          vectorOK(result.vector) &&
          (
            await c.query(
              `SELECT FROM knowledge.embedding WHERE (workspace,generation,passage)=($1,$2,$3)
            AND value OPERATOR(public.=) $4::public.vector`,
              [workspace, job.generation, job.passage, JSON.stringify(result.vector)],
            )
          ).rowCount === 1
        );
      if (row.state !== 'sent') return false;
      const outcome = row.fresh ? result.kind : 'unknown';
      const wait = outcome === 'transient' ? retryAt(0, row.dispatches, jitter()) : null;
      const state =
        outcome === 'success'
          ? 'done'
          : outcome === 'unknown'
            ? 'unknown'
            : wait === null
              ? 'quarantined'
              : 'queued';
      if (result.kind === 'success' && outcome === 'success') {
        if (!vectorOK(result.vector)) throw Error('invalid embedding');
        await c.query(
          `INSERT INTO knowledge.embedding(workspace,generation,passage,source,epoch,digest,value)
 VALUES($1,$2,$3,$4,$5,decode($6,'hex'),$7::public.vector)`,
          [
            workspace,
            job.generation,
            job.passage,
            job.source,
            job.epoch,
            job.digest,
            JSON.stringify(result.vector),
          ],
        );
      }
      await c.query(
        `UPDATE knowledge.attempt SET finished=clock_timestamp(),outcome=$2,receipt=$3,usage_micros=$4 WHERE intent=$1`,
        [
          id,
          outcome,
          result.kind === 'success' ? result.receipt : null,
          result.kind === 'success' ? result.micros : null,
        ],
      );
      await c.query(
        `UPDATE knowledge.job SET state=$4,due=clock_timestamp()+$5*interval '1 millisecond'
 WHERE (workspace,generation,passage)=($1,$2,$3)`,
        [workspace, job.generation, job.passage, state, wait ?? 0],
      );
      return state !== 'unknown';
    });
  return { claim, intent, settle, send };
}
