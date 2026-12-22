import { readFileSync } from 'node:fs';
import type { Client } from 'pg';
import { transaction } from './postgres.ts';
import { requireCondition as ensure, type Run, sha } from './run.ts';

const file = new URL('./migrations/001-baseline.sql', import.meta.url);

// No application schema or relation is acceptable, even if empty. Inspect dependencies
// rather than information_schema views, which can hide objects from restricted roles.
export const freshness = `SELECT
  NOT EXISTS (SELECT FROM pg_namespace WHERE nspname NOT IN ('public','pg_catalog','pg_toast','information_schema'))
  AND NOT EXISTS (SELECT FROM pg_extension WHERE extname NOT IN ('plpgsql','vector'))
  AND NOT EXISTS (SELECT FROM pg_class WHERE relnamespace = 'public'::regnamespace)
  AND NOT EXISTS (SELECT FROM pg_largeobject_metadata)
  AND NOT EXISTS (SELECT FROM pg_event_trigger)
  AND NOT EXISTS (SELECT FROM pg_default_acl WHERE defaclrole = current_user::regrole)
  AND NOT EXISTS (
    SELECT FROM pg_depend d
    WHERE d.refclassid = 'pg_namespace'::regclass AND d.refobjid = 'public'::regnamespace
      AND NOT EXISTS (
        SELECT FROM pg_extension e WHERE e.extname = 'vector'
        AND ((d.classid = 'pg_extension'::regclass AND d.objid = e.oid) OR EXISTS (
          SELECT FROM pg_depend x WHERE x.classid = d.classid AND x.objid = d.objid
            AND x.refclassid = 'pg_extension'::regclass AND x.refobjid = e.oid AND x.deptype = 'e'
        ))
      )
  ) AS fresh`;

/** Both adapters invoke this gate inside their own transaction. */
export async function initialize(
  checkEmpty: () => Promise<void>,
  apply: () => Promise<void>,
): Promise<void> {
  await checkEmpty();
  await apply();
}

export async function installed(client: Client) {
  const { rows } = await client.query(`SELECT e.extversion AS version, n.nspname AS schema
    FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'vector'`);
  if (!rows.length) return false;
  ensure(rows.length === 1 && rows[0].version === '0.8.7' && rows[0].schema === 'public');
  return true;
}

async function verifyHistory(client: Client, expected: string): Promise<void> {
  const { rows } = await client.query('SELECT digest FROM baseline.history WHERE migration = 1');
  ensure(rows.length === 1 && rows[0].digest === expected);
}

export async function verifyMigration(client: Client): Promise<void> {
  await verifyHistory(client, sha(readFileSync(file)));
}

// GRANT cannot bind identifiers. Use only the admitted roles, with no truncation or keywords.
function identifier(role: string) {
  ensure(/^[a-z_][a-z0-9_]{0,62}$/.test(role));
  return `"${role}"`;
}

export async function migrate(
  client: Client,
  run: Run,
  record: (digest: string) => void,
): Promise<{ migration: string; vector: number[] }> {
  return transaction(client, run, 'migrator', async () => {
    ensure(
      (run.name === 'fresh-a' || run.name === 'fresh-b') && run.operations.includes('migrate'),
    );
    ensure(typeof record === 'function');
    const { assertMigration } = await import('../../scripts/baseline/storage-manifest.ts');
    const bytes = readFileSync(file);
    assertMigration(run.manifest, bytes);
    const sql = bytes.toString('utf8');
    ensure(Buffer.from(sql).equals(bytes));
    const migration = sha(bytes);
    const worker = identifier(run.target.roles.worker);
    const reader = identifier(run.target.roles.reader);
    await initialize(
      async () => {
        const empty = await client.query(freshness);
        ensure(empty.rows[0]?.fresh === true);
        const versions =
          await client.query(`SELECT EXISTS (SELECT FROM pg_available_extension_versions
        WHERE name = 'vector' AND version = '0.8.7') AS available`);
        ensure(versions.rows[0]?.available === true);
      },
      async () => {
        const present = await installed(client);
        ensure(present || run.operations.includes('extension'));
        run.check();
        await record(migration);
        if (!present) {
          run.check();
          await client.query("CREATE EXTENSION vector WITH SCHEMA public VERSION '0.8.7'");
          ensure(await installed(client));
        }
        run.check();
        await client.query(sql);
        await client.query('INSERT INTO baseline.history (migration,digest) VALUES (1,$1)', [
          migration,
        ]);
        await client.query(`GRANT USAGE ON SCHEMA baseline TO ${worker}, ${reader}`);
        await client.query(`GRANT SELECT ON baseline.history TO ${worker}, ${reader}`);
        const tables = 'baseline.samples, baseline.jobs, baseline.assignments';
        await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${tables} TO ${worker}`);
        await client.query(`GRANT SELECT ON ${tables} TO ${reader}`);
        await verifyHistory(client, migration);
      },
    );
    const { rows } = await client.query('SELECT $1::public.vector(3)::text AS vector', ['[1,2,3]']);
    ensure(rows.length === 1 && rows[0].vector === '[1,2,3]');
    return { migration, vector: JSON.parse(rows[0].vector) };
  });
}
