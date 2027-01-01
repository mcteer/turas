import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Client } from 'pg';
import { assertResearchMigration } from '../../scripts/baseline/storage-manifest.ts';
import { chargeResearch, chargeTurn, turnStore } from '../../src/server/run-store.ts';
import type { DataRun } from './data-run.ts';
import { exerciseFollowups, inspectFollowups } from './followups-postgres.ts';
import { requireCondition as ensure, sha } from './run.ts';

const question =
  "INSERT INTO knowledge.research_check(workspace,chat,turn_id,scope,expires) VALUES($1,$2,$3,sha256(uuid_send($4::uuid)),clock_timestamp()+interval '60 seconds')";

/** A deferred turn parent may be absent only inside a never-committed probe. */
export async function inspectResearch(
  client: Client,
  run: DataRun,
  afterUpgrade?: () => Promise<void>,
) {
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
  // A reserved operation is insufficient even when the passage and
  // content digest look valid. A different settled receipt is also invalid.
  const source = `INSERT INTO knowledge.research_source(workspace,chat,turn_id,scope,operation,revision,origin,passage,digest,checked,expires)
   VALUES($1,$2,$3,sha256(uuid_send($4::uuid)),$5,$6,$7,$8,sha256(uuid_send($9::uuid)),clock_timestamp(),clock_timestamp()+interval '10 seconds')`;
  const refs = [...bound, randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await denied(source, refs, '23503');
  await client.query(
    "UPDATE knowledge.research_attempt SET status='settled',actual=1,confirmed=sha256(uuid_send(operation)) WHERE operation=$1",
    [bound[4]],
  );
  await denied(source, refs, '23503');
  await client.query('ROLLBACK TO SAVEPOINT research_probe');
  const extra = await inspectFollowups(client, run, question, attempt, denied);
  await afterUpgrade?.();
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
  return sha(Buffer.from(sha(bytes) + sha(extra), 'hex'));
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

/** Use real service sessions and replace the worker after a lost acknowledgement. */
export async function inspectReservations(a: Client, b: Client, owner: string, foreign: string) {
  const chat = randomUUID(),
    turn = randomUUID();
  const scope = createHash('sha256').update(randomUUID()).digest('hex');
  // Owning an ordinary chat is insufficient authority for the isolated
  // public evidence ledger, even with an otherwise valid scope digest.
  const ordinary = turnStore(b, foreign);
  const ownChat = randomUUID(),
    ownTurn = randomUUID();
  ensure(
    (
      await ordinary(ownChat, ownTurn, {
        action: 'start',
        canonicalRequest: `research-v1:${scope}`,
      })
    ).outcome === 'started',
  );
  ensure(
    !(await chargeResearch(
      b,
      foreign,
      ownChat,
      ownTurn,
      1,
      scope,
      randomUUID(),
      'context',
      1,
      sha('unauthorized'),
    ).reserve()),
  );
  ensure(
    (await ordinary(ownChat, ownTurn, { action: 'cancel', expected: 1 })).outcome === 'cancelled',
  );
  const ask = turnStore(a, owner);
  ensure(
    (await ask(chat, turn, { action: 'start', canonicalRequest: `research-v1:${scope}` }))
      .outcome === 'started',
  );
  const request = (client: Client, key: string, generation = 1, token = owner, digest = scope) =>
    chargeResearch(client, token, chat, turn, generation, digest, key, 'context', 200000, sha(key));
  const first = randomUUID();
  ensure(!(await request(a, first, 1, foreign).reserve()));
  ensure(!(await request(a, first, 1, owner, '0'.repeat(64)).reserve()));
  const won = await Promise.all([a, b].map((c) => request(c, first).reserve()));
  ensure(won.filter(Boolean).length === 1);
  ensure(
    !(await chargeResearch(
      b,
      owner,
      chat,
      turn,
      1,
      scope,
      randomUUID(),
      'context',
      200000,
      sha(first),
    ).reserve()),
  );
  ensure(!(await chargeTurn(a, owner, chat, turn, 1, 'extra').reserve([1])));
  ensure(!(await request(a, first).settle(0)));
  ensure(await request(a, first).dispatch());
  ensure(!(await request(b, first).dispatch()));
  ensure(await request(a, first).settle('unknown'));
  ensure((await ask(chat, turn, { action: 'interrupt', expected: 1 })).outcome === 'interrupted');
  ensure(!(await request(b, first).settle(0)));
  ensure((await ask(chat, turn, { action: 'resume', expected: 1 })).outcome === 'resumed');
  ensure(!(await request(a, first).settle(0)));
  const retry = request(b, first, 2);
  ensure(!(await retry.reserve()) && !(await retry.dispatch()));
  const billingOnly = randomUUID();
  ensure(await request(a, billingOnly, 2).reserve());
  for (let i = 0; i < 7; i++) ensure(await request(a, randomUUID(), 2).reserve());
  ensure(
    !(await chargeResearch(
      b,
      owner,
      chat,
      turn,
      2,
      scope,
      randomUUID(),
      'model',
      200001,
    ).reserve()),
  );
  const last = await Promise.all([a, b].map((c) => request(c, randomUUID(), 2).reserve()));
  ensure(last.filter(Boolean).length === 1);
  const skipped = request(a, billingOnly, 2);
  ensure((await skipped.dispatch()) && (await skipped.settle(0)));
  const source = {
    operation: first,
    revision: randomUUID(),
    passage: randomUUID(),
    origin: randomUUID(),
    digest: createHash('sha256').update('Synthetic report').digest('hex'),
  };
  ensure(!(await retry.confirm(100, { ...source, operation: randomUUID() })));
  ensure(await retry.confirm(100, source));
  ensure(!(await retry.settle(0)));
  const event = await inspectPublic(a, b, owner, foreign, chat, turn, scope, source);
  ensure(
    !(await recordPublicFinding(a, owner, {
      ...event,
      operation: billingOnly,
      passage: randomUUID(),
    })),
  );
  ensure(!(await request(a, randomUUID(), 2).reserve()));
  ensure((await ask(chat, turn, { action: 'cancel', expected: 2 })).outcome === 'cancelled');
  ensure(!(await recordPublicFinding(a, owner, event)));
  ensure(
    !(await chargeResearch(b, owner, chat, turn, 2, scope, randomUUID(), 'model', 1).reserve()),
  );
  const next = randomUUID();
  ensure(
    (await ask(chat, next, { action: 'start', canonicalRequest: `research-v1:${scope}` }))
      .outcome === 'started',
  );
  const lookup = (token = owner, digest = scope) =>
    publicHistory(b, token, chat, next, 1, digest, event.identity);
  ensure(!(await lookup(foreign)).length && !(await lookup(owner, '0'.repeat(64))).length);
  const prior = await lookup();
  ensure(
    prior.length === 1 &&
      prior[0].revision === source.revision &&
      prior[0].passage === source.passage,
  );
  const fresh = {
    ...source,
    operation: randomUUID(),
    revision: randomUUID(),
    passage: randomUUID(),
  };
  // The issue is the public subject. Each worker starts with a fresh
  // coordinator, so only PostgreSQL can prevent the second dispatch.
  const grant = {
    root: next,
    actor: tenants[0].admin.actor,
    workspace: tenants[0].admin.workspace,
    subject: prior[0].issue,
    revision: prior[0].revision,
    generation: 1,
    purpose: 'fixture',
    audience: 'internal',
    expires: Date.now() + 10000,
  } as const;
  const order = {
    ...grant,
    owner: 'product-capabilities',
    intent: 'verify',
    tools: ['read'],
    output: 'coverage',
    attempts: 1,
  };
  let effects = 0;
  const dispatch = (client: Client) =>
    coordinate(
      grant,
      Date.now,
      () => Date.now() < grant.expires,
      async (work) => {
        const followup = chargeResearch(
          client,
          owner,
          chat,
          next,
          1,
          scope,
          fresh.operation,
          'context',
          200000,
          sha('verify current version'),
        );
        if (!(await followup.reserve()) || !(await followup.dispatch())) return null;
        effects++;
        if (!(await followup.confirm(100, fresh))) return null;
        return {
          owner: work.owner,
          revision: work.revision,
          coverage: 'fixture',
          outcome: 'complete',
        };
      },
    )(order, []);
  const workers = await Promise.all([dispatch(a), dispatch(b)]);
  ensure(
    workers.filter(Boolean).length === 1 && effects === 1 && !(await dispatch(b)) && effects === 1,
  );
  const change = await recordPublicFinding(a, owner, {
    ...event,
    ...fresh,
    turn: next,
    generation: 1,
    status: 'fixed',
  });
  ensure(change && change.issue === prior[0].issue && change.observation !== prior[0].observation);
  ensure((await releasePublicFinding(change, lookup))?.status === 'fixed');
  ensure(!(await releasePublicFinding(prior[0], lookup)));
  const updated = await lookup();
  ensure(
    updated.length === 2 && updated[0].status === 'fixed' && updated[1].status === event.status,
  );
  await exerciseFollowups(a, owner, chat, next, scope, fresh);
  // Resolve permitted observations before local lexical scoring. There is
  // no embedding receipt, so the index must remain explicitly incomplete.
  const findFixed = async () =>
    rankFixture(
      (await lookup()).map((row) => ({
        id: row.observation,
        scope,
        eligible: row.issue === grant.subject,
        text: row.status,
        keys: [row.issue],
      })),
      {
        workspace: grant.workspace,
        generation: next,
        scopes: [scope],
        keys: [change.issue],
        query: 'fixed',
        floor: 0.5,
      },
    );
  const pendingIndex = await findFixed();
  ensure(
    pendingIndex.keyed.length === 2 &&
      pendingIndex.passages.length === 1 &&
      pendingIndex.passages[0].id === change.observation &&
      pendingIndex.gaps.includes('semantic coverage'),
  );
  const withdraw = async (token: string, identity = event.identity) =>
    (
      await a.query(
        "SELECT turi_run.withdraw_public($1,$2,$3,1,decode($4,'hex'),decode($5,'hex'),$6) AS ok",
        [token, chat, next, scope, identity, fresh.revision],
      )
    ).rows[0].ok;
  ensure(!(await withdraw(foreign)));
  ensure(!(await withdraw(owner, '0'.repeat(64))));
  ensure((await lookup()).length === 2);
  ensure(await withdraw(owner));
  ensure(!(await withdraw(owner)));
  ensure(
    !(await recordPublicFinding(a, owner, {
      ...event,
      ...fresh,
      turn: next,
      generation: 1,
      status: 'fixed',
    })),
  );

  ensure(!(await releasePublicFinding(change, lookup)));
  const rechecked = await findFixed();
  ensure(
    rechecked.keyed.length === 1 &&
      rechecked.keyed[0].id === prior[0].observation &&
      !rechecked.passages.length,
  );
  const remaining = await lookup();
  ensure(remaining.length === 1 && remaining[0].observation === prior[0].observation);
  ensure((await ask(chat, next, { action: 'cancel', expected: 1 })).outcome === 'cancelled');
  ensure(!(await lookup()).length);
}

import { releasePublicFinding } from '../../src/server/knowledge-delivery.ts';
import { publicHistory, rankFixture } from '../../src/server/knowledge-search.ts';
import { recordPublicFinding } from '../../src/server/research-risk.ts';
import { coordinate } from '../../src/server/run-children.ts';
import { tenants } from './data-fixtures.ts';

async function inspectPublic(
  a: Client,
  b: Client,
  owner: string,
  foreign: string,
  chat: string,
  turn: string,
  scope: string,
  source: { operation: string; revision: string; passage: string; origin: string; digest: string },
) {
  const event = {
    chat,
    turn,
    scope,
    ...source,
    generation: 2,
    identity: createHash('sha256').update('Example advisory 1.2.0').digest('hex'),
    status: 'affected' as const,
  };
  ensure(!(await recordPublicFinding(a, foreign, event)));
  ensure(!(await recordPublicFinding(a, owner, { ...event, generation: 1 })));
  ensure(!(await recordPublicFinding(a, owner, { ...event, operation: randomUUID() })));
  const [one, two] = await Promise.all(
    [a, b].map((client) => recordPublicFinding(client, owner, event)),
  );
  ensure(one && two && one.issue === two.issue && one.observation === two.observation);
  ensure(!(await recordPublicFinding(a, owner, { ...event, status: 'fixed' })));
  ensure(!(await recordPublicFinding(a, owner, { ...event, origin: randomUUID() })));
  const second = await recordPublicFinding(b, owner, {
    ...event,
    identity: createHash('sha256').update('Different issue').digest('hex'),
  });
  ensure(second && second.issue !== one.issue && second.observation !== one.observation);
  return event;
}
