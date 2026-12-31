import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Client } from 'pg';
import { assertFollowupsMigration } from '../../scripts/baseline/storage-manifest.ts';
import { chargeResearch } from '../../src/server/run-store.ts';
import type { DataRun } from './data-run.ts';
import { requireCondition as ensure, sha } from './run.ts';

export async function inspectFollowups(
  client: Client,
  run: DataRun,
  question: string,
  attempt: string,
  denied: (sql: string, args: string[], code: string) => Promise<void>,
) {
  const bytes = readFileSync(new URL('./migrations/006-research-followups.sql', import.meta.url));
  assertFollowupsMigration({ version: 1, digest: run.storage }, bytes);
  ensure(Buffer.from(bytes.toString()).equals(bytes));
  const ids = Array.from({ length: 5 }, () => randomUUID());
  await client.query('SAVEPOINT legacy');
  await client.query(question, ids.slice(0, 4));
  await client.query(attempt, ids);
  await client.query(
    "UPDATE knowledge.research_attempt SET actual=0,status='settled' WHERE operation=$1",
    [ids[4]],
  );
  const pending = randomUUID();
  await client.query(attempt, [...ids.slice(0, 4), pending]);
  await client.query(bytes.toString());
  await denied(
    "UPDATE knowledge.research_attempt SET status='dispatched' WHERE operation=$1",
    [pending],
    '23514',
  );
  ensure(
    (
      await client.query(
        "SELECT FROM knowledge.research_attempt WHERE operation=$1 AND status='settled' AND provider='exa'",
        [ids[4]],
      )
    ).rowCount === 1,
  );
  await denied(attempt, [...ids.slice(0, 4), randomUUID()], '23514');
  await client.query('ROLLBACK TO SAVEPOINT legacy');
  await client.query(bytes.toString());
  return bytes;
}

export async function exerciseFollowups(
  client: Client,
  token: string,
  chat: string,
  turn: string,
  scope: string,
  source: { operation: string; revision: string; passage: string },
) {
  ensure(
    (
      await client.query(
        "SELECT turi_run.research_charge($1,$2,$3,1,$4,$5,'exa',1,'reserve',NULL) AS ok",
        [token, chat, turn, Buffer.from(scope, 'hex'), randomUUID()],
      )
    ).rows[0].ok === false,
  );
  const key = sha('read verified source');
  const attempt = (parent: typeof source, retry?: string) =>
    chargeResearch(
      client,
      token,
      chat,
      turn,
      1,
      scope,
      randomUUID(),
      'context',
      10,
      key,
      parent,
      retry,
    );
  ensure(
    !(await chargeResearch(client, token, chat, turn, 1, scope, randomUUID(), 'exa', 10).reserve()),
  );
  for (const field of ['operation', 'revision', 'passage'])
    ensure(!(await attempt({ ...source, [field]: randomUUID() }).reserve()));
  const op = randomUUID();
  const first = chargeResearch(client, token, chat, turn, 1, scope, op, 'context', 10, key, source);
  ensure(await first.reserve());
  ensure(!(await attempt(source).reserve()));
  ensure(await first.dispatch());
  ensure(!(await attempt(source, op).reserve()));
  ensure(
    (
      await client.query(
        "SELECT turi_run.research_charge($1,$2,$3,1,$4,$5,'context',10,'settle',1,$6,$7,$8,$9,NULL,$10) AS ok",
        [
          token,
          chat,
          turn,
          Buffer.from(scope, 'hex'),
          op,
          Buffer.alloc(32),
          source.operation,
          source.revision,
          source.passage,
          Buffer.from(key, 'hex'),
        ],
      )
    ).rows[0].ok === false,
  );
  ensure(await first.transient(1));
  const retry = attempt(source, op);
  ensure(await retry.reserve());
  ensure(!(await attempt(source, op).reserve()));
  ensure(await retry.dispatch());
  ensure(await retry.settle('unknown'));
  ensure(!(await attempt(source, op).reserve()));
}
