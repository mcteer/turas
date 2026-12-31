import fs from 'node:fs';
import type { Client } from 'pg';
import { assertKnowledgeMigration } from '../../scripts/baseline/storage-manifest.ts';
import type { DataRun } from './data-run.ts';
import { inspectKnowledge } from './knowledge-storage.ts';
import { requireCondition as ensure, sha } from './run.ts';

/** Record only observed results. Outer transaction failure invalidates the grant. */
export async function installKnowledge(
  client: Client,
  run: DataRun,
  beforeRollback?: () => Promise<void>,
) {
  const bytes = fs.readFileSync(new URL('./migrations/004-knowledge.sql', import.meta.url));
  assertKnowledgeMigration({ version: 1, digest: run.storage }, bytes);
  ensure(Buffer.from(bytes.toString()).equals(bytes));
  run.check();
  await client.query('SAVEPOINT before_knowledge');
  await client.query(bytes.toString());
  const ranking = await inspectKnowledge(client, bytes.toString());
  const rollback = run.operation === 'rollback';
  if (rollback) {
    if (!beforeRollback) throw Error('missing research rollback');
    await beforeRollback();
    await client.query('ROLLBACK TO SAVEPOINT before_knowledge');
  }
  const prior = await client.query(
    `SELECT digest FROM customer_data.history WHERE revision=1
 AND to_regclass('turi_run.binding') IS NOT NULL AND (to_regnamespace('knowledge') IS NULL)=$1`,
    [rollback],
  );
  ensure(prior.rowCount === 1 && prior.rows[0].digest === run.sql);
  run.check();
  const alias = run.target.alias;
  return {
    version: 'knowledge-v1',
    alias,
    nonce: run.nonce,
    migration: sha(bytes),
    target: sha(run.target.container),
    input: run.input,
    role: 'migrator',
    priorReader: 'passed',
    transition: rollback ? 'reverted' : alias === 'b' ? 'upgrade' : 'atomic',
    duplicate: 'denied',
    ambiguousParent: 'denied',
    mixedCustomer: 'denied',
    invalidPublication: 'denied',
    duplicateHead: 'denied',
    ranking,
  };
}

export function recordUpgrade(
  run: DataRun,
  prior: Awaited<ReturnType<typeof installKnowledge>>,
  migration: string,
  delivery: string,
  concurrentClaim: 'single' | 'reverted',
) {
  run.check();
  const raw = JSON.stringify({
    ...prior,
    delivery,
    research: {
      migration,
      prior: prior.migration,
      priorReader: 'passed',
      transition: prior.transition,
      extraGrant: 'denied',
      foreignScope: 'denied',
      duplicateCharge: 'denied',
      concurrentClaim,
    },
  });
  ensure(Buffer.byteLength(raw) <= 1024);
  fs.writeFileSync(`/private/journal/${run.nonce}-knowledge`, raw, {
    flag: 'wx',
    mode: 0o400,
    flush: true,
  });
}
