import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { jobPort } from '../../src/server/knowledge-jobs.ts';
import { inspectEmbedding } from './knowledge-embedding.ts';
import { inspectWorkerLoss } from './knowledge-loss.ts';
import { inspectRanking } from './knowledge-ranking.ts';
import { requireCondition as ensure } from './run.ts';

/** Use savepoints around each interruption to leave the migration fixture intact. */
export async function inspectRestart(client: Client, workspace: string) {
  await inspectEmbedding(client, workspace);
  await inspectWorkerLoss(client, workspace);
  const worker = () =>
    jobPort(
      (work) => work(client),
      workspace,
      1,
      async () => {
        throw Error('offline');
      },
    );
  await client.query('SAVEPOINT before_dispatch');
  const first = worker(),
    second = worker();
  const lost = await first.claim();
  ensure(lost && !(await second.claim()));
  await client.query('UPDATE knowledge.job SET lease_until=clock_timestamp() WHERE workspace=$1', [
    workspace,
  ]);
  const next = await second.claim();
  ensure(next && next.fence === lost.fence + 1 && !(await first.intent(lost)));
  const id = await second.intent(next);
  ensure(id && !(await first.claim()) && !(await first.intent(next)));
  const outcome = {
    kind: 'success' as const,
    receipt: randomUUID(),
    vector: Array(1536).fill(0.25),
    micros: 1,
  };
  await client.query('SAVEPOINT after_dispatch');
  ensure(await second.settle(next, id, outcome));
  ensure(await first.settle(next, id, outcome));
  ensure(!(await first.settle(next, id, { ...outcome, receipt: randomUUID() })));
  ensure(!(await first.settle(next, id, { ...outcome, vector: Array(1536).fill(1) })));
  ensure(
    (await client.query('SELECT FROM knowledge.embedding WHERE workspace=$1', [workspace]))
      .rowCount === 1,
  );
  const ranking = await inspectRanking(client, workspace);
  await client.query('ROLLBACK TO SAVEPOINT after_dispatch');
  ensure(!(await first.settle(next, id, { kind: 'unknown' })));
  ensure(!(await second.claim()));
  await client.query('ROLLBACK TO SAVEPOINT after_dispatch');
  await client.query('UPDATE knowledge.source SET epoch=epoch+1,active=false WHERE workspace=$1', [
    workspace,
  ]);
  ensure(!(await second.settle(next, id, outcome)));
  ensure(
    (await client.query('SELECT FROM knowledge.embedding WHERE workspace=$1', [workspace]))
      .rowCount === 0,
  );
  await client.query('ROLLBACK TO SAVEPOINT before_dispatch');
  return ranking;
}
