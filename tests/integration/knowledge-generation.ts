import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { rebuild } from '../../src/server/knowledge-generation.ts';
import { requireCondition as ensure } from './run.ts';

export async function inspectGeneration(
  client: Client,
  workspace: string,
  current: string,
  source: string,
) {
  await client.query('SAVEPOINT rebuilding');
  const target = randomUUID();
  const swap = (action: 'prepare' | 'switch' | 'rollback', policy = 1) =>
    rebuild(
      (work) => work(client),
      {
        workspace,
        current: action === 'rollback' ? target : current,
        target: action === 'rollback' ? current : target,
        action,
        policy,
      },
      async (tx, id, expected) => {
        // Migration fixtures have deferred parents. Exercise the real shadow
        // protocol with an isolated policy reader, without using the control run.
        return tx === client && id === workspace && expected === 1;
      },
    );
  ensure((await swap('prepare')) === 1);
  await client.query('SAVEPOINT before_switch');
  const refuse = async (action: 'switch' | 'rollback', reason: string, policy = 1) => {
    let denied = false;
    try {
      await swap(action, policy);
    } catch (error) {
      denied = error instanceof Error && error.message === reason;
    }
    ensure(denied);
  };
  await refuse('switch', 'policy drift', 2);
  // A withdrawal between preparation and switch must be replayed even
  // when the prepared copy was complete at its original watermark.
  await client.query('SELECT knowledge.retire($1,$2)', [workspace, source]);
  ensure((await swap('switch')) === 2);
  ensure(
    (
      await client.query('SELECT FROM knowledge.passage WHERE workspace=$1 AND generation=$2', [
        workspace,
        target,
      ])
    ).rowCount === 0,
  );
  await client.query('ROLLBACK TO SAVEPOINT before_switch');
  await client.query('DELETE FROM knowledge.passage WHERE workspace=$1 AND generation=$2', [
    workspace,
    target,
  ]);
  await refuse('switch', 'generation mismatch');
  await client.query('ROLLBACK TO SAVEPOINT before_switch');
  ensure((await swap('switch')) === 1);
  await client.query('SELECT knowledge.retire($1,$2)', [workspace, source]);
  await client.query('SAVEPOINT missing_change');
  await client.query('DELETE FROM knowledge.change WHERE workspace=$1 AND position=2', [workspace]);
  await refuse('rollback', 'missing generation event');
  await client.query('ROLLBACK TO SAVEPOINT missing_change');
  ensure((await swap('rollback')) === 2);
  ensure(
    (
      await client.query('SELECT FROM knowledge.passage WHERE workspace=$1 AND generation=$2', [
        workspace,
        current,
      ])
    ).rowCount === 0,
  );
  await client.query('ROLLBACK TO SAVEPOINT rebuilding');
}
