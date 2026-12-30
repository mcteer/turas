import type { Client } from 'pg';
import { requireCondition as ensure } from './run.ts';

/** Benchmark only the exact-distance SQL path in the disposable migration
 * transaction. Roll the entire comparison set back before the next assertion. */
export async function inspectRanking(client: Client, workspace: string) {
  await client.query('SAVEPOINT rank_fixture');
  const vector = JSON.stringify(Array(1536).fill(0.25));
  await client.query(
    `WITH samples AS (
 INSERT INTO knowledge.passage(workspace,generation,id,source,epoch,ordinal,body,digest,basis,locators)
 SELECT p.workspace,p.generation,gen_random_uuid(),p.source,p.epoch,n,p.body,p.digest,p.basis,p.locators
 FROM knowledge.passage p CROSS JOIN generate_series(2,512) n WHERE p.workspace=$1 AND p.ordinal=1
 RETURNING workspace,generation,id,source,epoch,digest)
 INSERT INTO knowledge.embedding(workspace,generation,passage,source,epoch,digest,value)
 SELECT workspace,generation,id,source,epoch,digest,$2::public.vector FROM samples`,
    [workspace, vector],
  );
  await client.query('ANALYZE knowledge.embedding');
  const sql = `SELECT e.passage FROM knowledge.embedding e
 JOIN knowledge.source s ON (e.workspace,e.source,e.epoch)=(s.workspace,s.id,s.epoch)
 JOIN knowledge.generation g ON (g.workspace,g.id)=(e.workspace,e.generation)
 WHERE e.workspace=$1 AND s.active AND s.audience='delivery' AND g.state='active'
 ORDER BY e.value OPERATOR(public.<=>) $2::public.vector,e.passage LIMIT 30`;
  const count = await client.query(
    'SELECT count(*)::int AS total FROM knowledge.embedding WHERE workspace=$1',
    [workspace],
  );
  const rows = count.rows[0].total;
  ensure(rows === 512);
  const plan = await client.query('EXPLAIN (FORMAT JSON) ' + sql, [workspace, vector]);
  const diagnostic = JSON.stringify(plan.rows);
  ensure(
    diagnostic.includes('embedding') && diagnostic.includes('Sort') && !diagnostic.includes('hnsw'),
  );
  const samples: number[] = [];
  for (let n = 0; n < 100; n++) {
    const start = performance.now();
    const result = await client.query(sql, [workspace, vector]);
    samples.push(performance.now() - start);
    ensure(result.rowCount === 30);
  }
  const cold = samples[0];
  samples.sort((a, b) => a - b);
  await client.query('ROLLBACK TO SAVEPOINT rank_fixture');
  return {
    rows,
    queries: 100,
    coldUs: Math.ceil(cold * 1000),
    medianUs: Math.ceil((samples[49] + samples[50]) * 500),
    p95Us: Math.ceil(samples[94] * 1000),
  };
}
