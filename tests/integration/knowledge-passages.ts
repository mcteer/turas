import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import {
  hydrate,
  persistProjection,
  project,
  type Source,
} from '../../src/server/knowledge-passages.ts';
import { purgeRetired } from '../../src/server/knowledge-withdraw.ts';
import { countTokens } from '../../src/worker/knowledge-tokenizer.ts';
import { inspectGeneration } from './knowledge-generation.ts';
import { inspectRestart } from './knowledge-restart.ts';
import { inspectConsumers } from './knowledge-withdraw.ts';
import { requireCondition as ensure } from './run.ts';

/** Migrator-only savepoint, before any real service or user role has access. */
export async function inspectPassages(
  client: Client,
  workspace: string,
  customer: string,
  revision: string,
) {
  const id = randomUUID(),
    generation = randomUUID();
  await client.query(
    "INSERT INTO knowledge.generation(workspace,id,model,width,metric,tokenizer,parser,ranking,floor,watermark,state) VALUES($1,$2,'openai/text-embedding-3-small',1536,'cosine','cl100k_base','unit-v1','rrf',0.25,1,'active')",
    [workspace, generation],
  );
  await client.query(
    "INSERT INTO knowledge.source(workspace,id,customer,audience,revision,active) VALUES($1,$2,$3,'delivery',$4,true)",
    [workspace, id, customer, revision],
  );
  const source: Source = {
    id,
    workspace,
    customer,
    generation,
    epoch: 1,
    policy: 1,
    audience: 'delivery',
    active: true,
    expires: null,
    supported: true,
    permitted: ['original'],
    units: [{ id: 'original', path: [], text: 'Cafe\u0301', kind: 'text' }],
  };
  const passages = project(source, Date.now(), countTokens);
  await persistProjection(client, source, passages, Date.now());
  const rows = await client.query(
    "SELECT p.body,p.locators,encode(p.digest,'hex') AS digest FROM knowledge.passage p JOIN knowledge.job j USING(workspace,generation,source,epoch,digest) WHERE p.source=$1 AND j.state='queued'",
    [id],
  );
  ensure(rows.rowCount === 1);
  const loaded = {
    ...passages[0],
    text: rows.rows[0].body,
    locations: rows.rows[0].locators,
    digest: rows.rows[0].digest,
  };
  ensure(loaded.text === 'Café' && hydrate(loaded, source, Date.now())?.[0].text === 'Cafe\u0301');
  ensure(!hydrate(loaded, { ...source, supported: false }, Date.now()));
  ensure(!hydrate(loaded, { ...source, permitted: [] }, Date.now()));
  const ranking = await inspectRestart(client, workspace);
  await inspectGeneration(client, workspace, generation, id);
  await inspectConsumers(client, workspace, id);
  await client.query('SELECT knowledge.retire($1,$2)', [workspace, id]);
  ensure(
    (await client.query('SELECT FROM knowledge.passage WHERE source=$1', [id])).rowCount === 1,
  );
  ensure((await purgeRetired((work) => work(client), workspace)) === 1);
  ensure((await purgeRetired((work) => work(client), workspace)) === 0);
  ensure(
    (await client.query('SELECT FROM knowledge.passage WHERE source=$1', [id])).rowCount === 0,
  );
  let denied = false;
  try {
    await persistProjection(client, source, passages, Date.now());
  } catch (error) {
    denied = error instanceof Error && error.message === 'obsolete source';
  }
  ensure(denied);
  return ranking;
}
