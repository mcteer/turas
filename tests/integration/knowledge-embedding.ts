import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { jobPort, model } from '../../src/server/knowledge-jobs.ts';
import { dispatch } from '../../src/worker/knowledge.ts';
import { requireCondition as ensure } from './run.ts';

/** Use the real claim, intent and settlement SQL. Only transport and time
 * are synthetic. Restore the queued row before each independent scenario. */
export async function inspectEmbedding(client: Client, workspace: string) {
  for (const mode of ['success', 'outage', 'malformed', 'late', 'revoked'] as const) {
    await client.query('SAVEPOINT transport');
    let calls = 0;
    let clock = Date.now();
    const port = jobPort(
      (work) => work(client),
      workspace,
      1,
      async (text, signal) => {
        ensure(text === 'Café' && !signal.aborted);
        calls++;
        if (mode === 'outage') return { kind: 'transient' };
        if (mode === 'late') clock += 30000;
        if (mode === 'revoked')
          await client.query(
            'UPDATE knowledge.source SET active=false,epoch=epoch+1 WHERE workspace=$1',
            [workspace],
          );
        return {
          kind: 'success',
          model,
          receipt: randomUUID(),
          micros: null,
          vector: Array(mode === 'malformed' ? 1 : 1536).fill(0.1),
        };
      },
      () => 0.5,
      async (tx, id, policy) => tx === client && id === workspace && policy === 1,
    );
    await dispatch(port, () => clock, AbortSignal.timeout(5000), 1);
    const result = await client.query(
      `SELECT j.state,j.dispatches,a.outcome,a.usage_micros,e.passage IS NOT NULL AS stored
 FROM knowledge.job j JOIN knowledge.attempt a USING(workspace,generation,passage,fence)
 LEFT JOIN knowledge.embedding e USING(workspace,generation,passage)
 WHERE j.workspace=$1`,
      [workspace],
    );
    const r = result.rows[0];
    ensure(calls === 1 && result.rowCount === 1 && r.dispatches === 1 && r.usage_micros === null);
    ensure(r.stored === (mode === 'success'));
    if (mode === 'success') ensure(r.state === 'done' && r.outcome === 'success');
    else if (mode === 'outage') ensure(r.state === 'queued' && r.outcome === 'transient');
    else if (mode === 'revoked') ensure(r.state === 'sent' && r.outcome === null);
    else ensure(r.state === 'unknown' && r.outcome === 'unknown');
    ensure(!(await port.claim()));
    await client.query('ROLLBACK TO SAVEPOINT transport');
  }
}
