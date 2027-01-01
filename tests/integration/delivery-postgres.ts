import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Client } from 'pg';
import { assertDeliveryMigration } from '../../scripts/baseline/storage-manifest.ts';
import type { DataRun } from './data-run.ts';
import { requireCondition as ensure, sha } from './run.ts';

/** The rollback target must still support the 006 reader after reverting delivery. */
export async function inspectDelivery(client: Client, run: DataRun) {
  const bytes = readFileSync(new URL('./migrations/007-delivery.sql', import.meta.url));
  assertDeliveryMigration({ version: 1, digest: run.storage }, bytes);
  ensure(Buffer.from(bytes.toString()).equals(bytes));
  run.check();
  await client.query('SAVEPOINT before_delivery');
  await client.query(bytes.toString());
  const deny = async (sql: string, args: string[], code: string) => {
    await client.query('SAVEPOINT delivery_negative');
    try {
      await client.query(sql, args);
      throw Error('delivery constraint missing');
    } catch (error) {
      ensure((error as { code?: string }).code === code);
    }
    await client.query('ROLLBACK TO SAVEPOINT delivery_negative');
  };
  await deny(bytes.toString(), [], '42P07');
  const tables = [
    'engagement',
    'engagement_workload',
    'engagement_assignment',
    'engagement_baseline',
    'engagement_objective',
    'engagement_report',
    'engagement_entry',
    'engagement_effort',
    'engagement_transfer',
    'engagement_window',
    'engagement_decision',
    'engagement_operation',
  ];
  const rows = await client.query(
    `SELECT relname FROM pg_class WHERE relnamespace='customer_data'::regnamespace
 AND relname=ANY($1) AND relkind='r' AND relrowsecurity AND relforcerowsecurity AND relowner='turas_migrator'::regrole
 AND NOT has_table_privilege('turas_service',oid,'SELECT,INSERT,UPDATE,DELETE')`,
    [tables],
  );
  ensure(rows.rowCount === tables.length);
  await deny(
    `INSERT INTO customer_data.engagement(workspace_id,customer_id,id,external_ref,title,kind,starts,zone,commercial,delivery)
 VALUES($1,$2,$3,'ref','Example','FDE',CURRENT_DATE,'UTC','sold','active')`,
    [randomUUID(), randomUUID(), randomUUID()],
    '23503',
  );
  if (run.operation === 'rollback') await client.query('ROLLBACK TO SAVEPOINT before_delivery');
  ensure(
    (
      await client.query("SELECT (to_regclass('customer_data.engagement') IS NULL)=$1 AS ok", [
        run.operation === 'rollback',
      ])
    ).rows[0].ok,
  );
  await client.query('SELECT request_key FROM knowledge.research_attempt LIMIT 0');
  run.check();
  return sha(bytes);
}
