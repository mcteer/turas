import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Client } from 'pg';
import { assertResearchMigration } from '../../scripts/baseline/storage-manifest.ts';
import type { DataRun } from './data-run.ts';
import { requireCondition as ensure, sha } from './run.ts';

const question =
  "INSERT INTO knowledge.research_check(workspace,chat,turn_id,scope,expires) VALUES($1,$2,$3,sha256(uuid_send($4::uuid)),clock_timestamp()+interval '60 seconds')";

/** A deferred turn parent may be absent only inside a never-committed probe. */
export async function inspectResearch(client: Client, run: DataRun) {
  const bytes = readFileSync(new URL('./migrations/005-research.sql', import.meta.url));
  assertResearchMigration({ version: 1, digest: run.storage }, bytes);
  ensure(Buffer.from(bytes.toString()).equals(bytes));
  run.check();
  // 004's synthetic source fixture has already rolled back. Read its
  // original columns on both sides of 005 and the forced rollback.
  const priorReader = async () => {
    const result = await client.query(
      'SELECT count(issue_key)::int AS issues FROM knowledge.issue',
    );
    ensure(result.rows[0].issues === 0);
  };
  await priorReader();
  await client.query('SAVEPOINT before_research');
  await client.query(bytes.toString());
  const denied = async (sql: string, args: string[], code: string) => {
    await client.query('SAVEPOINT negative');
    try {
      await client.query(sql, args);
      throw Error('missing research constraint');
    } catch (error) {
      ensure((error as { code?: string }).code === code);
    }
    await client.query('ROLLBACK TO SAVEPOINT negative');
  };
  await denied(bytes.toString(), [], '42P07');
  const tables = [
    'research_check',
    'research_attempt',
    'research_source',
    'research_issue',
    'research_observation',
    'research_outbox',
  ];
  const rows = await client.query(
    `SELECT c.relname FROM pg_class c WHERE c.relnamespace='knowledge'::regnamespace
 AND c.relname=ANY($1) AND c.relkind='r' AND c.relowner='turas_migrator'::regrole
 AND NOT EXISTS (SELECT FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a WHERE a.grantee<>c.relowner)
 AND NOT EXISTS (SELECT FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attacl IS NOT NULL)`,
    [tables],
  );
  ensure(rows.rowCount === tables.length);
  await client.query('SAVEPOINT research_probe');
  const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await client.query(question, ids);
  await denied(question, ids, '23505');
  const attempt = `INSERT INTO knowledge.research_attempt(workspace,chat,turn_id,scope,operation,provider,ceiling)
 VALUES($1,$2,$3,sha256(uuid_send($4::uuid)),$5,'exa',1)`;
  const bound = [...ids, randomUUID()];
  await denied(attempt, [...ids.slice(0, 3), randomUUID(), bound[4]], '23503');
  await client.query(attempt, bound);
  await denied(attempt, bound, '23505');
  await client.query('ROLLBACK TO SAVEPOINT research_probe');
  if (run.operation === 'rollback') await client.query('ROLLBACK TO SAVEPOINT before_research');
  await priorReader();
  ensure(
    (
      await client.query("SELECT (to_regclass('knowledge.research_check') IS NULL)=$1 AS ok", [
        run.operation === 'rollback',
      ])
    ).rows[0].ok,
  );
  run.check();
  return sha(bytes);
}

/** Hold the unique claim on one session and observe the other timing out
 * on that same key. Both sessions roll back their deferred fixture rows. */
export async function contendResearch(owner: Client, other: Client) {
  const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await owner.query('BEGIN');
  try {
    await owner.query(question, ids);
    await other.query('BEGIN');
    try {
      await other.query("SET LOCAL lock_timeout='750ms'");
      const waiter = (await other.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const result = other.query(question, ids).then(
        () => null,
        (error) => error.code,
      );
      let blocked = false;
      const deadline = Date.now() + 650;
      while (!blocked && Date.now() < deadline)
        blocked = (
          await owner.query('SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) AS blocked', [
            waiter,
          ])
        ).rows[0].blocked;
      ensure((await result) === '55P03' && blocked);
    } finally {
      await other.query('ROLLBACK');
    }
  } finally {
    await owner.query('ROLLBACK');
  }
}
