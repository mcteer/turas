import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { inspectPassages } from './knowledge-passages.ts';
import { requireCondition as ensure } from './run.ts';

/** Use deferred workspace fixtures inside a never-committed savepoint. Each
 * negative assertion must reach its intended constraint, not a missing parent. */
export async function inspectKnowledge(client: Client, sql: string) {
  const w = randomUUID(),
    c = randomUUID(),
    other = randomUUID(),
    id = randomUUID(),
    r = randomUUID();
  const denied = async (statement: string, values: string[], expected: string) => {
    await client.query('SAVEPOINT negative');
    try {
      await client.query(statement, values);
      throw Error('knowledge invariant missing');
    } catch (error) {
      ensure((error as { code?: string }).code === expected);
    }
    await client.query('ROLLBACK TO SAVEPOINT negative');
  };
  await denied(sql, [], '42P06');
  await client.query('SAVEPOINT isolated_sources');
  const series =
    "INSERT INTO knowledge.series(workspace,id,customer,audience) VALUES($1,$2,$3,'delivery')";
  await client.query(series, [w, id, c]);
  const revision =
    "INSERT INTO knowledge.revision(workspace,id,series,customer,audience,author,body,state,digest,number) VALUES($1,$2,$3,$4,'delivery',$5,'Cafe\u0301','active',sha256(convert_to('Cafe\u0301','UTF8')),$6)";
  await denied(revision, [w, r, id, other, randomUUID(), '1'], '23503');
  await client.query(revision, [w, r, id, c, randomUUID(), '1']);
  await denied(revision, [w, randomUUID(), id, c, randomUUID(), '2'], '23505');
  await denied(
    "INSERT INTO knowledge.source(workspace,customer,audience,revision,observation) VALUES($1,$2,'delivery',$3,$4)",
    [w, c, r, randomUUID()],
    '23514',
  );
  await denied(
    "INSERT INTO knowledge.source(workspace,audience,revision) VALUES($1,'shared',$2)",
    [w, r],
    '23514',
  );
  const ranking = await inspectPassages(client, w, c, r);
  await client.query('ROLLBACK TO SAVEPOINT isolated_sources');
  return ranking;
}
