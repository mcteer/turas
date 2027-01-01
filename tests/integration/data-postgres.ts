import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { TLSSocket } from 'node:tls';
import { isDeepStrictEqual } from 'node:util';
import type { Client } from 'pg';
import {
  assertDataMigration,
  assertRuntimeMigration,
} from '../../scripts/baseline/storage-manifest.ts';
import {
  type AssignmentCommand,
  type CommandOutcome,
  changeAssignment,
  deliverReceipt,
  executeAssignment,
  type Issuer,
  type Receipt,
  type Writer,
} from '../../src/server/data-command.ts';
import {
  type AssessmentInput,
  admitProposal,
  type CustomerResult,
  type CustomerStore,
  draftStatus,
  issueAssessment,
  type Posture,
  type Reviewer,
  readAssessment,
  readPosture,
  readReviewBasis,
  reviewIntent,
  reviewRequirement,
  submitProposal,
  validateCustomerRequest,
} from '../../src/server/data-customer.ts';
import type { ReviewGrant } from '../../src/server/data-policy.ts';
import {
  type AccountAccess,
  type AccountStore,
  accountService,
  type Identity,
  type ReadResult,
} from '../../src/server/data-policy.ts';
import type { DatedRecord, RecordStore } from '../../src/server/data-records.ts';
import {
  compareMeasures,
  decideEvidence,
  ingestEvidence,
  reconstruct,
  type recordCoverage,
  writeRecord,
} from '../../src/server/data-records.ts';
import {
  journeySource,
  projectAssessment,
  requirements,
  ruleDigest,
  type Track,
} from '../../src/server/data-rubric.ts';
import { commitReview } from '../../src/server/run-review.ts';
import { turnStore } from '../../src/server/run-store.ts';
import type { Access } from '../../src/server/view-directory.ts';
import { projectProfile } from '../../src/server/view-profile.ts';
import {
  deliverLocal,
  deliverOrdered,
  destinationStep,
  type Lease,
  leaseDue,
  recoverUncertain,
} from '../../src/worker/data-delivery.ts';
import { dispatchReviews } from '../../src/worker/delivery-reviews.ts';
import {
  assessmentFixture,
  assessmentId,
  expiryBarrier,
  issueScope,
  journeyVariations,
  type Log,
  mutablePair,
  type Pair,
  proofLog,
  receivingDrill,
  recordFixture,
  reportFor,
  reviewerEvidence,
  rubricId,
  scopeBody,
  seedAccounts,
  seedRecords,
  tenants,
  windows,
} from './data-fixtures.ts';
import { assessmentState, recordsState, reviewState } from './data-observations.ts';
import {
  type AssessmentObservation,
  measurePlans,
  type RecordsObservation,
  type ReviewObservation,
} from './data-proof.ts';
import { consumeAdmission, controlledCallers, type DataRun, RehearsalFailure } from './data-run.ts';
import { type CrashJob, interrupt } from './data-worker.ts';
import {
  deliveryReader,
  exerciseCoverage,
  exerciseOutcomes,
  exerciseReports,
  inspectDelivery,
} from './delivery-postgres.ts';
import { installKnowledge, recordUpgrade } from './knowledge-postgres.ts';
import { inspectRisk } from './knowledge-risk.ts';
import { inspectIntake } from './knowledge-turn.ts';
import { freshness, installed } from './migrate.ts';
import { localTLS } from './postgres.ts';
import { contendResearch, inspectResearch } from './research-postgres.ts';
import { requireCondition as ensure, sha } from './run.ts';
import { inspectChildren, inspectRestart } from './run-children.ts';
import { inspectFaults, inspectGateway } from './run-faults.ts';
import {
  assignedCapability,
  discoveryCapability,
  exerciseTurns,
  issueBindings,
  recordStorage,
  reviewerCapability,
  sessionFor,
} from './run-postgres.ts';
import { inspectRetrieval } from './run-retrieval.ts';
import { inspectRecovery, inspectReview } from './run-review.ts';
import { verifyMaturity } from './run-turn.ts';
import { joinBrowser } from './view-join.ts';
import {
  coverageReplay,
  inspectDenied,
  inspectEngagements,
  inspectViews,
  matchingEvidence,
  partnerReplay,
} from './view-scope.ts';
import { period as viewPeriod, viewStore } from './view-store.ts';

type Facts = {
  host: string;
  tls: string;
  database: string;
  user: string;
  postgres: number;
  leastPrivilege: boolean;
  env: string[];
};

export function validateDataSession(run: DataRun, role: string, facts: Facts) {
  run.check();
  ensure(run.roles.includes(role) && facts.user === `turas_${role}`);
  ensure(facts.host === run.target.host && facts.tls === run.target.tls);
  ensure(facts.database === run.target.database && facts.postgres === 18);
  ensure(facts.leastPrivilege === true && facts.env.length === 0);
}

// Check effective rights, not just explicit grants. Even NOINHERIT membership can permit SET ROLE.
const privileges = `SELECT current_database() AS database, current_user AS "user",
  current_setting('server_version_num')::int / 10000 AS postgres,
  current_user = session_user AND NOT (rolsuper OR rolinherit OR rolcreaterole OR rolcreatedb
    OR rolreplication OR rolbypassrls)
  AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = r.oid OR roleid = r.oid)
  AND has_database_privilege(current_database(),'CREATE') = ($1 = 'migrator')
  AND NOT has_database_privilege(current_database(),'TEMP, CONNECT WITH GRANT OPTION, CREATE WITH GRANT OPTION')
  AND NOT EXISTS (SELECT FROM pg_database d, LATERAL aclexplode(coalesce(d.datacl,acldefault('d', d.datdba))) a
    WHERE d.datname = current_database() AND a.grantee = 0)
  AND NOT EXISTS (SELECT FROM pg_namespace n WHERE has_schema_privilege(n.oid,'USAGE WITH GRANT OPTION')
    AND NOT ($1 = 'migrator' AND n.nspname IN ('customer_data','turi_run','knowledge') AND n.nspowner = r.oid))
  AND NOT EXISTS (SELECT FROM pg_namespace n WHERE has_schema_privilege(n.oid,'CREATE')
    AND NOT ($1 = 'migrator' AND n.nspname IN ('customer_data','turi_run','knowledge')))
  AND NOT EXISTS (SELECT FROM pg_namespace n, LATERAL aclexplode(coalesce(n.nspacl,acldefault('n',n.nspowner))) a
    WHERE n.nspname IN ('customer_data','turi_run','knowledge','public') AND a.grantee = 0)
  AND NOT EXISTS (SELECT FROM pg_namespace n WHERE n.nspname='knowledge' AND
    (n.nspowner <> 'turas_migrator'::regrole OR has_schema_privilege(n.oid,'USAGE') <> ($1 IN ('service','migrator'))))
  AND NOT EXISTS (SELECT FROM pg_proc f WHERE f.pronamespace=to_regnamespace('knowledge')
    AND (f.proowner <> 'turas_migrator'::regrole OR f.proname NOT IN ('authority','submit','discover','find_issue','supported','search','current_generation','review','decide','retire','record_change')
      OR has_function_privilege(f.oid,'EXECUTE WITH GRANT OPTION') <> ($1='migrator')
      OR has_function_privilege(f.oid,'EXECUTE') <> ($1='migrator' OR ($1='service' AND f.proname NOT IN ('supported','retire','record_change')))))
  AND NOT EXISTS (SELECT FROM pg_namespace n WHERE n.nspname='turi_run' AND
    (n.nspowner <> 'turas_migrator'::regrole OR has_schema_privilege(n.oid,'USAGE') <> ($1 IN ('service','migrator'))))
  AND NOT EXISTS (SELECT FROM pg_class c WHERE c.relnamespace IN (to_regnamespace('turi_run'),to_regnamespace('knowledge'))
    AND (c.relowner <> 'turas_migrator'::regrole OR ($1 <> 'migrator' AND
      CASE WHEN c.relkind='S' THEN has_sequence_privilege(c.oid,'SELECT,UPDATE,USAGE')
      WHEN c.relkind='r' THEN has_table_privilege(c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
        OR has_any_column_privilege(c.oid,'SELECT,INSERT,UPDATE,REFERENCES') ELSE false END)))
  AND NOT EXISTS (SELECT FROM pg_proc f WHERE f.pronamespace=to_regnamespace('turi_run')
    AND (f.proowner <> 'turas_migrator'::regrole OR f.proname NOT IN ('transition','history','charge','lock_chat','research_charge','public_finding','public_history','withdraw_public','account_charge','base_research_charge')
      OR has_function_privilege(f.oid,'EXECUTE WITH GRANT OPTION') <> ($1='migrator')
      OR has_function_privilege(f.oid,'EXECUTE') <> ($1='migrator' OR ($1='service' AND f.proname NOT IN ('lock_chat','account_charge','base_research_charge')))))
  AND NOT EXISTS (SELECT FROM pg_class c, LATERAL aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a
    WHERE c.relnamespace = to_regnamespace('customer_data') AND c.relkind = 'r' AND a.grantee = 0)
  AND NOT EXISTS (SELECT FROM pg_class c WHERE c.relnamespace=to_regnamespace('customer_data')
    AND c.relkind='r' AND c.relname<>'history' AND NOT (c.relrowsecurity AND c.relforcerowsecurity))
  AND NOT EXISTS (SELECT FROM pg_proc f, LATERAL aclexplode(coalesce(f.proacl,acldefault('f',f.proowner))) a
    WHERE f.pronamespace=to_regnamespace('customer_data') AND a.grantee=0)
  AND ($1 = 'migrator' OR NOT EXISTS (SELECT FROM pg_proc f WHERE f.pronamespace=to_regnamespace('customer_data')
    AND (has_function_privilege(f.oid,'EXECUTE WITH GRANT OPTION') OR has_function_privilege(f.oid,'EXECUTE') <>
      (f.proname='current_run' OR ($1 IN ('verifier','cleanup') AND f.proname='retire_delivery') OR ($1='verifier' AND f.proname IN ('probe_keys','probe_proposal')) OR
       ($1='fixture' AND f.proname IN ('rehearse_windows','seed_delivery','fixture_change_assignment','apply_assignment','record_denial','authorized_receipt','issuer_state','current_issuer','current_contributor','ingest_report','write_record','decide_evidence','install_rubric','qualify','reviewer_live','lock_issue','assessment_current','issue_assessment','lock_review','commit_review')) OR ($1='service' AND f.proname IN ('transfer_basis','record_transfer','review_schedule','window_basis','record_outcome','coverage_basis','change_coverage','report_basis','record_report','delivery_frame','append_delivery','account_bindings','internal_account','record_expiry','submit_proposal','review_basis','lock_review','commit_review','caller_state','caller_target','caller_receipt','delivery_page','record_page','assessment_snapshot')) OR ($1='consumer' AND f.proname IN ('claim_windows','publish_window','lease_due','recover_uncertain','apply_delivery','destination'))))))
  AND ($1 = 'migrator' OR NOT EXISTS (
    -- Compute table access once per relation and privilege in this observation.
    -- Recheck every live column and grant option against the same snapshot.
    WITH rights AS MATERIALIZED (
      SELECT t.oid,t.relname,t.relowner,p.priv,has_table_privilege(t.oid,p.priv) AS granted
      FROM pg_class t CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) p(priv)
      WHERE t.relnamespace = to_regnamespace('customer_data') AND t.relkind = 'r'
    )
    SELECT FROM rights c WHERE (
      c.relowner = r.oid OR has_table_privilege(c.oid,priv || ' WITH GRANT OPTION')
      OR c.granted IS DISTINCT FROM (
        (priv = 'SELECT' AND $1 IN ('verifier','cleanup','fixture') AND c.relname IN ('history','probe')) OR
        (c.relname IN ('probe','workspace','principal','membership','customer') AND
          (($1 = 'fixture' AND priv = 'INSERT') OR ($1 = 'cleanup' AND priv = 'DELETE'))) OR
        (c.relname IN ('workspace','principal','membership','customer','customer_assignment','customer_assignment_revision','operation','receipt','audit_event','outbox','delivery','dispatch_binding','consumer_cursor','refresh_marker','consumer_receipt','sink_receipt','relationship','relationship_revision','customer_profile_revision','business_function','business_unit','team','team_revision','workload','workload_revision','capability_scope','capability_scope_revision','scope_member','customer_observation','customer_observation_revision','handoff','handoff_revision','product','workload_product','workload_product_revision','measure','measure_revision','measure_point','readiness_answer','readiness_answer_revision','evidence','evidence_revision','source_conflict','record_effect','evidence_state','evidence_tombstone','evidence_link','relationship_link','customer_profile_link','team_link','workload_link','capability_scope_link','handoff_link','customer_observation_link','workload_product_link','measure_link','readiness_answer_link','draft_dependency','intake_successor','conflict_candidate','rubric','requirement','requirement_edge','review_grant','assessment','assessment_revision','finding','finding_evidence','assessment_dependency','dependency_member','dimension_score','dimension_evidence','finding_component','proposal','proposal_revision','review_decision') AND
          ((priv = 'SELECT' AND $1 IN ('fixture','cleanup','verifier')) OR (priv = 'DELETE' AND $1 = 'cleanup'))))
      OR CASE WHEN priv IN ('SELECT','INSERT','UPDATE','REFERENCES') THEN
        -- PostgreSQL grants the table privilege on every column. Without
        -- that privilege, reject any column access except the exact service
        -- projection. Check grant options independently in all three cases.
        has_any_column_privilege(c.oid,priv || ' WITH GRANT OPTION') IS NOT FALSE
        OR CASE
          WHEN c.granted IS TRUE THEN false
          WHEN $1='service' AND priv='SELECT' AND c.relname='customer' THEN
            -- Compare the whole readable set, including absence of a required column.
            (SELECT array_agg(col.attname::text ORDER BY col.attname::text COLLATE "C")
             FROM pg_attribute col WHERE col.attrelid=c.oid AND col.attnum>0 AND NOT col.attisdropped
               AND has_column_privilege(c.oid,col.attnum,priv))
            IS DISTINCT FROM ARRAY['delivery_marker','display_name','id','workspace_id']::text[]
          ELSE has_any_column_privilege(c.oid,priv) IS NOT FALSE
        END
      ELSE false END
    ))) AS "leastPrivilege" FROM pg_roles r WHERE rolname = current_user`;

async function inspect(client: Client, run: DataRun, role: string) {
  // validateDataSession reattests the full live package and grant after this query,
  // immediately before returning the client to the caller.
  const socket = client.connection.stream as TLSSocket & { servername: string };
  ensure(socket.remoteAddress === '127.0.0.1' && socket.authorized && socket.encrypted);
  const { rows } = await client.query({
    name: 'effective-rights',
    text: privileges,
    values: [role],
  });
  ensure(rows.length === 1);
  validateDataSession(run, role, {
    ...rows[0],
    env: Object.keys(process.env),
    host: socket.servername,
    tls: sha(socket.getPeerCertificate().raw),
  });
}

function credential(role: string) {
  const fd = fs.openSync(
    `/private/active/${role}`,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const st = fs.fstatSync(fd);
    ensure(
      st.isFile() &&
        st.uid === 1001 &&
        st.nlink === 1 &&
        (st.mode & 0o7777) === 0o400 &&
        st.size === 64,
    );
    const value = fs.readFileSync(fd, 'utf8');
    ensure(/^[a-f0-9]{64}$/.test(value));
    return value;
  } finally {
    fs.closeSync(fd);
  }
}

/** One independently cancellable connection per actor, never a pooled BASE transaction. */
async function connect<T>(run: DataRun, role: string, work: (client: Client) => Promise<T>) {
  run.check();
  ensure(!Object.keys(process.env).length && run.roles.includes(role));
  const { host, database } = run.target;
  const ssl = await localTLS(host, run.target.tls);
  const { Client } = await import('pg');
  const client = new Client({
    host,
    database,
    port: 5432,
    user: `turas_${role}`,
    ssl,
    password: credential(role),
    options: '-c search_path=pg_catalog',
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
    lock_timeout: 2000,
    idle_in_transaction_session_timeout: 10000,
    query_timeout: 6000,
  });
  const abort = () => client.connection.stream.destroy();
  client.on('error', abort);
  let expired = false;
  const timer = setTimeout(
    () => {
      expired = true;
      abort();
    },
    Math.min(30000, run.expires - Date.now()),
  );
  try {
    run.check();
    await client.connect();
    await inspect(client, run, role);
    const result = await work(client);
    if (expired) throw new RehearsalFailure(80);
    return result;
  } catch (error) {
    if (expired) throw new RehearsalFailure(80);
    throw error;
  } finally {
    clearTimeout(timer);
    await client.end();
  }
}

async function transaction<T>(
  client: Client,
  run: DataRun,
  role: string,
  work: () => Promise<T>,
  guard?: () => void,
) {
  await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
  try {
    await inspect(client, run, role);
    await client.query("SELECT set_config('turas.run',$1,true)", [run.run]);
    const result = await work();
    await inspect(client, run, role);
    guard?.();
    ensure((await client.query('COMMIT')).command === 'COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function empty(client: Client) {
  ensure(await installed(client));
  return (await client.query(freshness)).rows[0]?.fresh === true;
}

async function migrate(run: DataRun) {
  const injected = Error('rollback rehearsal');
  const initialized = Error('already initialized');
  try {
    const initializeCustomer = async (client: Client) => {
      if (!(await empty(client))) throw initialized;
      ensure(run.operation !== 'reapply');
      const bytes = fs.readFileSync(new URL('./migrations/002-customer.sql', import.meta.url));
      assertDataMigration({ version: 1, digest: run.storage }, bytes);
      ensure(sha(bytes) === run.sql && Buffer.from(bytes.toString()).equals(bytes));
      fs.writeFileSync(
        '/private/journal/empty',
        JSON.stringify({ run: run.run, sql: run.sql, empty: true }),
        { flag: 'wx', mode: 0o400, flush: true },
      );
      run.check();
      await client.query(bytes.toString());
      ensure(
        (
          await client.query('INSERT INTO customer_data.history (revision,digest) VALUES (1,$1)', [
            run.sql,
          ])
        ).rowCount === 1,
      );
    };
    let knowledge: Awaited<ReturnType<typeof installKnowledge>> | undefined;
    let migration: string | undefined;
    let delivery: string | undefined;
    const throughDelivery = (client: Client) =>
      inspectResearch(client, run, async () => {
        delivery = await inspectDelivery(client, run);
      });
    const installRuntime = async (client: Client) => {
      const runtime = fs.readFileSync(new URL('./migrations/003-runtime.sql', import.meta.url));
      assertRuntimeMigration({ version: 1, digest: run.storage }, runtime);
      ensure(Buffer.from(runtime.toString()).equals(runtime));
      run.check();
      await client.query('SAVEPOINT prior_reader');
      await client.query(runtime.toString());
      if (run.target.alias !== 'b') {
        knowledge = await installKnowledge(client, run, async () => {
          migration = await throughDelivery(client);
        });
        if (run.operation !== 'rollback') migration = await throughDelivery(client);
      }
      if (run.operation === 'rollback') {
        await client.query('ROLLBACK TO SAVEPOINT prior_reader');
        const prior = await client.query(
          "SELECT digest FROM customer_data.history WHERE revision=1 AND to_regnamespace('turi_run') IS NULL",
        );
        ensure(prior.rowCount === 1 && prior.rows[0].digest === run.sql);
        recordStorage(run, {
          priorReader: 'passed',
          runtimeSchema: false,
          priorRevision: prior.rowCount,
        });
        if (!knowledge || !migration || !delivery) throw Error('missing rollback evidence');
        recordUpgrade(run, knowledge, migration, delivery, 'reverted');
        throw injected;
      }
      await client.query('SAVEPOINT duplicate_schema');
      await client.query(runtime.toString()).then(
        () => {
          throw Error('duplicate runtime schema');
        },
        (error) => ensure(error.code === '42P06'),
      );
      await client.query('ROLLBACK TO SAVEPOINT duplicate_schema');
      await issueBindings(client, run);
    };
    // Target B upgrades a committed 002 store through a new connection. A
    // and the rollback target exercise a single atomic migration chain.
    if (run.target.alias === 'b' && run.operation === 'fresh') {
      await connect(run, 'migrator', (client) =>
        transaction(client, run, 'migrator', () => initializeCustomer(client)),
      );
      await connect(run, 'migrator', (client) =>
        transaction(client, run, 'migrator', () => installRuntime(client)),
      );
      knowledge = await connect(run, 'migrator', (client) =>
        transaction(client, run, 'migrator', () => installKnowledge(client, run)),
      );
      // Upgrade the committed 004 schema on a fresh connection.
      migration = await connect(run, 'migrator', (client) =>
        transaction(client, run, 'migrator', () => inspectResearch(client, run)),
      );
      delivery = await connect(run, 'migrator', (client) =>
        transaction(client, run, 'migrator', () => inspectDelivery(client, run)),
      );
    } else {
      await connect(run, 'migrator', (client) =>
        transaction(client, run, 'migrator', async () => {
          await initializeCustomer(client);
          await installRuntime(client);
        }),
      );
    }
    ensure(run.operation === 'fresh');
    if (!knowledge || !migration || !delivery) throw Error('missing upgrade evidence');
    await connect(run, 'migrator', (a) => connect(run, 'migrator', (b) => contendResearch(a, b)));
    recordUpgrade(run, knowledge, migration, delivery, 'single');
  } catch (error) {
    if (run.operation === 'rollback' && error === injected) return;
    if (run.operation === 'reapply' && error === initialized) return;
    throw error;
  }
}

// The verifier cannot mutate grant tables. The fixed probe tries two invalid inserts
// under savepoints and fails the transaction on any unexpected success or constraint.
async function scopedKeys(client: Client) {
  const matched = await client.query(`SELECT count(*)::int AS n
    FROM customer_data.customer_assignment a
    JOIN customer_data.membership m ON (m.workspace_id,m.id)=(a.workspace_id,a.membership_id)
    JOIN customer_data.customer c ON (c.workspace_id,c.id)=(a.workspace_id,a.customer_id)
    JOIN customer_data.customer_assignment_revision r ON
      (r.workspace_id,r.customer_id,r.parent_id,r.id)=(a.workspace_id,a.customer_id,a.id,a.head_revision_id)`);
  ensure(matched.rows[0].n > 0);
  const rejected = await client.query('SELECT customer_data.probe_keys() AS rejected');
  ensure(rejected.rows[0].rejected === 2);
  return rejected.rows[0].rejected as number;
}

async function setAccountContext(client: Client, identity: Identity, audience: string) {
  const { workspace, actor, principal, access, policy, destination } = identity;
  await client.query(
    `SELECT set_config('turas.workspace',$1,true),set_config('turas.actor',$2,true),
    set_config('turas.principal',$3,true),set_config('turas.access',$4,true),set_config('turas.policy',$5,true),
    set_config('turas.destination',$6,true),set_config('turas.audience',$7,true),set_config('turas.customers',$8,true),set_config('turas.ceiling',$9,true)`,
    [
      workspace,
      actor,
      principal,
      access,
      policy,
      destination,
      audience,
      identity.customers,
      identity.allowedAudience,
    ],
  );
}

function accountReader(client: Client, run: DataRun) {
  let payloads = 0;
  const store: AccountStore = {
    locked(identity, query, work) {
      return transaction(client, run, 'service', async () => {
        await setAccountContext(client, identity, query.audience);
        const { rows: bindings } = await client.query<AccountAccess>(
          'SELECT * FROM customer_data.account_bindings($1,$2)',
          [query.ids ?? null, query.name ?? null],
        );
        return work({
          bindings,
          now: Date.now,
          async load(ids, fields) {
            const extra = fields.includes('internal')
              ? ', customer_data.internal_account(id) AS internal'
              : '';
            payloads++;
            return (
              await client.query(
                `SELECT id,display_name AS name,delivery_marker AS delivery${extra}
          FROM customer_data.customer WHERE workspace_id=$1 AND id=ANY($2::uuid[])`,
                [identity.workspace, ids],
              )
            ).rows;
          },
        });
      });
    },
  };
  return { ...accountService(store), payloads: () => payloads };
}

async function reuse(client: Client, run: DataRun, rollback: boolean) {
  const abort = Error('rollback context');
  const visible = async () =>
    (await client.query('SELECT id FROM customer_data.customer')).rowCount;
  ensure((await visible()) === 0);
  try {
    await transaction(client, run, 'service', async () => {
      await setAccountContext(
        client,
        {
          ...tenants[0].admin,
          access: 1,
          policy: 1,
          destination: 'profile',
          customers: [tenants[0].alder, tenants[0].birch],
          allowedAudience: 'internal',
        },
        'internal',
      );
      ensure((await visible()) === 2);
      if (rollback) throw abort;
    });
  } catch (error) {
    if (error !== abort) throw error;
  }
  const cleared = await visible();
  ensure(cleared === 0);
  return Number(cleared === 0);
}

type Assignment = {
  workspace: string;
  admin: string;
  actor: string;
  customer: string;
  id: string;
  start: string;
  end: string | null;
};
async function change(client: Client, g: Assignment, head: string | null = null) {
  const result = await client.query(
    `SELECT customer_data.fixture_change_assignment($1,$2,$3,$4,$5,$6,$7,$8,$9) AS revision`,
    [g.workspace, g.admin, g.actor, g.customer, g.id, head, g.start, g.end, head !== null],
  );
  return result.rows[0].revision as string;
}
async function backend(client: Client): Promise<number> {
  return (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
}

// Do not confuse two sequential commits with a race. The first transaction stays
// open until PostgreSQL reports the other backend blocked on its lock.
async function race(run: DataRun, first: Assignment, second: Assignment) {
  return connect(run, 'fixture', (a) =>
    connect(run, 'fixture', async (b) => {
      const owner = await backend(a),
        waiter = await backend(b);
      const sessions = new Set([owner, waiter]).size;
      let competing: Promise<boolean> | undefined;
      let revision: string;
      try {
        revision = await transaction(a, run, 'fixture', async () => {
          const result = await change(a, first);
          competing = transaction(b, run, 'fixture', () => change(b, second)).then(
            () => true,
            (error) => {
              if (error.code !== '23P01') throw error;
              return false;
            },
          );
          // Observe errors even if the first connection fails before the join.
          void competing.catch(() => {});
          const deadline = Date.now() + 1500;
          while (
            !(
              await a.query('SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) AS blocked', [
                waiter,
              ])
            ).rows[0].blocked
          )
            ensure(Date.now() < deadline);
          return result;
        });
      } finally {
        await competing;
      }
      const won = await competing;
      ensure(typeof won === 'boolean');
      return { revision, report: { sessions, committed: 1 + Number(won), rejected: Number(!won) } };
    }),
  );
}

async function accessState(client: Client) {
  const result = await client.query(`WITH grants AS (
    SELECT a.workspace_id,a.customer_id,a.membership_id,a.id,r.valid_from,
        coalesce(least(r.valid_to,r.revoked_at)::timestamptz,'infinity') AS finish
    FROM customer_data.customer_assignment a JOIN customer_data.customer_assignment_revision r ON
      (a.workspace_id,a.customer_id,a.id,a.head_revision_id)=(r.workspace_id,r.customer_id,r.parent_id,r.id))
    SELECT (SELECT count(*)::int FROM customer_data.workspace) AS workspaces,
      (SELECT count(*)::int FROM customer_data.customer) AS customers,
      (SELECT count(*)::int FROM customer_data.membership) AS memberships,
      (SELECT count(*)::int FROM (SELECT workspace_id FROM customer_data.membership
       WHERE role='Admin' AND state='active' GROUP BY workspace_id
       HAVING count(*)=2 AND count(DISTINCT principal_id)=2) pairs) AS "reviewerPairs",
      (SELECT count(*)::int FROM customer_data.customer_assignment WHERE stream_position=0) AS assignments,
      (SELECT count(*)::int FROM customer_data.customer_assignment_revision r JOIN customer_data.customer_assignment a ON (a.workspace_id,a.customer_id,a.id)=(r.workspace_id,r.customer_id,r.parent_id) WHERE a.stream_position=0) AS revisions,
      (SELECT count(*)::int FROM grants a JOIN grants b USING(workspace_id,customer_id,membership_id)
        WHERE a.id<b.id AND a.valid_from<a.finish AND b.valid_from<b.finish
        AND a.valid_from<b.finish AND b.valid_from<a.finish) AS overlaps`);
  return { ...result.rows[0], foreignKeysRejected: await scopedKeys(client) };
}

async function exerciseAccounts(run: DataRun) {
  const [t, other] = tenants;
  const original: Assignment = {
    workspace: t.workspace,
    admin: t.admin.actor,
    actor: t.assigned.actor,
    customer: t.alder,
    id: randomUUID(),
    start: windows.past,
    end: null,
  };
  const overlap = await race(run, original, { ...original, id: randomUUID() });
  const later = {
    ...original,
    actor: t.unassigned.actor,
    customer: t.birch,
    id: randomUUID(),
    start: windows.future,
    end: windows.later,
  };
  const future = await race(run, later, { ...later, id: randomUUID() });
  const earlier = {
    ...original,
    workspace: other.workspace,
    admin: other.admin.actor,
    actor: other.assigned.actor,
    id: randomUUID(),
    end: '2021-01-01T00:00:00Z',
  };
  return connect(run, 'fixture', (writer) =>
    connect(run, 'service', async (reader) => {
      const sessions = new Set([await backend(writer), await backend(reader)]).size;
      const write = <T>(fn: () => Promise<T>) => transaction(writer, run, 'fixture', fn);
      const service = accountReader(reader, run);
      const request = {
        version: 1,
        action: 'readAccounts',
        ids: [t.alder],
        purpose: 'delivery',
        audience: 'delivery',
        destination: 'profile',
      } as const;
      const issue = (
        m: typeof t.assigned,
        access: number,
        customers = [t.alder, t.birch],
        destination: Identity['destination'] = 'profile',
      ) =>
        service.issue({
          ...m,
          access,
          policy: 1,
          customers,
          allowedAudience: 'delivery',
          destination,
        });
      await inspectIntake(reader, assignedCapability(run), 'Partner', run.expires);
      const assigned = issue(t.assigned, 2);
      const allowed = {
        status: 'complete',
        items: [{ id: t.alder, name: 'Alder', delivery: 'fallback outstanding' }],
      };
      const denied = { status: 'unavailable' };
      // A local output sink is separate from the service's release counter.
      const sink: unknown[] = [];
      let releases = 0;
      async function observe(
        handle: object,
        q: unknown,
        expected: unknown,
        barrier?: () => Promise<void>,
        project?: (items: Extract<ReadResult, { status: 'complete' }>['items']) => unknown,
      ) {
        let replies = 0;
        await service.deliver(
          handle,
          q,
          (result: ReadResult) => {
            if (result.status !== 'unavailable') releases++;
            if (result.status === 'complete' && project) sink.push(project(result.items));
            ensure(isDeepStrictEqual(result, expected));
            replies++;
          },
          barrier,
        );
        ensure(replies === 1);
        return replies;
      }
      await observe(assigned, request, allowed);
      const authorized = { queries: service.payloads(), releases };
      await transaction(reader, run, 'service', async () => {
        await setAccountContext(
          reader,
          {
            ...t.assigned,
            access: 2,
            policy: 1,
            destination: 'profile',
            customers: [t.alder, t.birch],
            allowedAudience: 'delivery',
          },
          'delivery',
        );
        const rows = (
          await reader.query(
            'SELECT id,customer_data.internal_account(id) AS hidden FROM customer_data.customer',
          )
        ).rows;
        ensure(isDeepStrictEqual(rows, [{ id: t.alder, hidden: null }]));
      });
      const afterCommit = await reuse(reader, run, false),
        afterRollback = await reuse(reader, run, true);
      const mixed = await observe(assigned, { ...request, ids: [t.alder, t.birch] }, denied);
      const crossWorkspace = await observe(
        issue({ ...t.assigned, workspace: other.workspace }, 2),
        request,
        denied,
      );
      const notYet = await observe(issue(t.unassigned, 2), { ...request, ids: [t.birch] }, denied);
      const expiryTime = (
        await writer.query(`SELECT (clock_timestamp()+interval '2 seconds')::text AS deadline`)
      ).rows[0].deadline;
      const adjacent = await race(run, earlier, {
        ...earlier,
        id: randomUUID(),
        start: earlier.end,
        end: expiryTime,
      });
      const temporary = issue(other.assigned, 3, [other.alder]);
      await observe(temporary, request, {
        status: 'complete',
        items: [{ id: other.alder, name: 'Alder', delivery: 'other delivery' }],
      });
      const boundary = service.payloads(),
        delivered = releases;
      await expiryBarrier(writer, expiryTime);
      const expiry = await observe(temporary, request, denied);
      const refusals = {
        mixed,
        crossWorkspace,
        future: notYet,
        expiry,
        afterCommit,
        afterRollback,
        queries: service.payloads() - authorized.queries - 2,
        releases: releases - authorized.releases - 1,
      };
      ensure(boundary === service.payloads());
      const exportHandle = issue(t.assigned, 2, [t.alder], 'export');
      const revoke = (grant: Assignment, revision: string) =>
        write(() => change(writer, grant, revision));
      const replace = () =>
        write(async () => {
          const start = (await writer.query('SELECT clock_timestamp()::text AS start')).rows[0]
            .start;
          const grant = { ...original, id: randomUUID(), start };
          return { grant, revision: await change(writer, grant) };
        });
      let beforeQueries = 0;
      // A genuine change of assignment while a delivery is held also
      // invalidates the previously valid knowledge capability on a fresh read.
      const canRetrieve = async () =>
        (
          await reader.query('SELECT FROM knowledge.authority($1,$2)', [
            assignedCapability(run),
            t.alder,
          ])
        ).rowCount === 1;
      ensure(await canRetrieve());
      const delivery = await observe(assigned, request, denied, async () => {
        beforeQueries = service.payloads() - boundary;
        await revoke(original, overlap.revision);
      });
      ensure(!(await canRetrieve()));
      // Every delayed derivative requires the same current account read. Never
      // construct a citation, count, suggestion or export from the earlier buffer.
      const retry = (
        project: (items: Extract<ReadResult, { status: 'complete' }>['items']) => unknown,
      ) => observe(assigned, request, denied, undefined, project);
      const history = await retry((items) => structuredClone(items)),
        citation = await retry((items) => items.map((item) => item.id)),
        total = await retry((items) => items.length),
        suggestion = await retry((items) => items.map((item) => item.name));
      const exported = await observe(
        exportHandle,
        { ...request, destination: 'export' },
        denied,
        undefined,
        (items) => JSON.stringify(items),
      );
      const receipt = await observe(
        assigned,
        {
          version: 1,
          action: 'readReceipt',
          customerId: t.alder,
          key: randomUUID(),
          targetId: original.id,
        },
        denied,
      );
      const replay = await retry((items) => items),
        nextPage = await retry((items) => items.slice(0, 1));
      const revoked = {
        sessions,
        beforeQueries,
        afterQueries: service.payloads() - boundary - beforeQueries,
        delivery,
        history,
        citation,
        total,
        suggestion,
        export: exported,
        receipt,
        replay,
        nextPage,
        releases: releases - delivered,
        effects: sink.length,
      };
      const replacement = await replace();
      const prior = service.payloads();
      const withheld = await observe(
        issue(t.assigned, 4),
        request,
        denied,
        async () => {
          beforeQueries = service.payloads() - prior;
          await revoke(replacement.grant, replacement.revision);
          await replace();
        },
        (items) => items,
      );
      const regranted = {
        sessions,
        beforeQueries,
        afterQueries: service.payloads() - prior - beforeQueries,
        delivery: withheld,
        releases: releases - delivered,
        effects: sink.length,
      };
      await observe(issue(t.assigned, 6), request, allowed);
      return {
        overlap: overlap.report,
        future: future.report,
        adjacent: adjacent.report,
        authorized,
        denied: refusals,
        revoked,
        regranted,
      };
    }),
  );
}

async function stage<T>(status: number, work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    throw error instanceof RehearsalFailure ? error : new RehearsalFailure(status);
  }
}

async function exercise(run: DataRun) {
  for (const role of ['service', 'consumer']) {
    await connect(run, role, async (client) => {
      for (const statement of [
        'SET ROLE turas_migrator',
        'UPDATE customer_data.membership SET access_version=1 WHERE false',
        'DELETE FROM customer_data.customer_assignment WHERE false',
        'DELETE FROM customer_data.customer_assignment_revision WHERE false',
        'SELECT internal_marker FROM customer_data.customer WHERE false',
        'SELECT customer_data.probe_keys()',
        'DELETE FROM customer_data.audit_event WHERE false',
        'DELETE FROM customer_data.operation WHERE false',
        'DELETE FROM customer_data.receipt WHERE false',
        'SELECT * FROM customer_data.receipt WHERE false',
        'SELECT * FROM customer_data.review_grant WHERE false',
        'INSERT INTO customer_data.membership DEFAULT VALUES',
        'SELECT customer_data.qualify(NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL)',
        'CREATE TABLE customer_data.forbidden (id uuid)',
        'DELETE FROM customer_data.history WHERE false',
        'SELECT * FROM customer_data.probe WHERE false',
      ]) {
        run.check();
        await client.query(statement).then(
          () => {
            throw Error('unexpected permission');
          },
          (error) => ensure(error.code === '42501'),
        );
      }
    });
  }
  await connect(run, 'fixture', (client) =>
    transaction(client, run, 'fixture', async () => {
      const result = await client.query("INSERT INTO customer_data.probe VALUES ($1,'exercise')", [
        run.run,
      ]);
      ensure(result.rowCount === 1);
      // A fixture session must not switch its writable scope to the retained
      // control run by changing the caller-settable transaction GUC.
      await client.query('SAVEPOINT control_run_denial');
      try {
        await client.query("SELECT set_config('turas.run',$1,true)", [
          '00000000-0000-0000-0000-000000000000',
        ]);
        await client
          .query(
            "INSERT INTO customer_data.workspace(id,name,state) VALUES($1,'Control escape','active')",
            [randomUUID()],
          )
          .then(
            () => {
              throw Error('fixture could write into control run');
            },
            (error) => ensure(error.code === '42501'),
          );
      } finally {
        await client.query('ROLLBACK TO SAVEPOINT control_run_denial');
        await client.query('RELEASE SAVEPOINT control_run_denial');
      }
      await seedAccounts(client);
    }),
  );
  await inspectFaults();
  await inspectGateway();
  await inspectReview();
  await inspectChildren();
  await inspectRestart();
  await inspectRetrieval();
  const verifyRevoked = await exerciseTurns(run, connect);
  const access = await exerciseAccounts(run);
  await verifyRevoked();
  const delivery = await exerciseDelivery(run);
  const { records, fixture, admin, portfolio } = await exerciseRecords(run);
  const assessment = await exerciseAssessments(run, fixture, admin);
  await stage(84, () => settleRecords(run));
  // No positive marker for a stale linked path, even when local portfolio proof remains live.
  await stage(85, () =>
    connect(run, 'fixture', (client) =>
      recordWriter(
        client,
        run,
      )(async (tx) => {
        const { rows } = await tx.query(
          `SELECT e.aggregate_id,count(*)::int AS intents,
            count(*) FILTER(WHERE d.state='suppressed' AND m.id IS NULL)::int AS suppressed,
            count(*) FILTER(WHERE d.state='done' AND m.id IS NOT NULL)::int AS applied
           FROM customer_data.outbox e JOIN customer_data.delivery d USING(workspace_id,customer_id)
           LEFT JOIN customer_data.refresh_marker m USING(workspace_id,customer_id,event_id,recipient)
           WHERE d.event_id=e.id AND (e.workspace_id,e.customer_id,e.event_type)=($1,$2,'assessment.issued') GROUP BY e.aggregate_id`,
          [admin.workspace, admin.customerId],
        );
        ensure(rows.length === 22);
        for (let n = 1; n <= 22; n++) {
          const row = rows.find((r) => r.aggregate_id === assessmentId(n));
          const applied = [1, 11, 12, 13, 15, 16, 17, 18, 19, 22].includes(n) ? 2 : 0;
          if (row?.intents !== 2 || row.applied !== applied || row.suppressed !== 2 - applied)
            throw new RehearsalFailure(30 + n);
        }
      }),
    ),
  );
  const review = await stage(120, () => exerciseReview(run, fixture, admin));
  return { access, delivery, records, assessment, review, portfolio };
}

/** Reopen after every transition. The separate verifier observes the committed state, including absence. */
export async function executeData(run: DataRun) {
  consumeAdmission(run);
  const { operation } = run;
  if (['rollback', 'fresh', 'reapply'].includes(operation)) await migrate(run);
  const observed = operation === 'exercise' ? await exercise(run) : undefined;
  const role = run.roles[0];
  return connect(run, role, (client) =>
    transaction(client, run, role, async () => {
      if (run.target.alias === 'rollback') {
        ensure(await empty(client));
        return { operation, history: 0, control: 0, remaining: 0, verified: true };
      }
      ensure(await installed(client));
      if (operation === 'verify') {
        const denied = await client.query('SELECT customer_data.retire_delivery(true) AS removed');
        ensure(denied.rows[0].removed === false);
      }
      if (operation === 'cleanup' || operation === 'cleaned') {
        if (operation === 'cleanup') await client.query('SET CONSTRAINTS ALL DEFERRED');
        ensure(
          (
            await client.query('SELECT customer_data.retire_delivery($1) AS empty', [
              operation === 'cleanup',
            ])
          ).rows[0].empty,
        );
        for (const table of [
          'review_decision',
          'proposal_revision',
          'proposal',
          'finding_component',
          'dimension_evidence',
          'dimension_score',
          'dependency_member',
          'assessment_dependency',
          'finding_evidence',
          'finding',
          'assessment_revision',
          'assessment',
          'review_grant',
          'requirement_edge',
          'requirement',
          'rubric',
          'conflict_candidate',
          'intake_successor',
          'draft_dependency',
          'readiness_answer_link',
          'measure_link',
          'workload_product_link',
          'customer_observation_link',
          'handoff_link',
          'capability_scope_link',
          'workload_link',
          'team_link',
          'customer_profile_link',
          'relationship_link',
          'evidence_link',
          'evidence_tombstone',
          'evidence_state',
          'record_effect',
          'source_conflict',
          'evidence_revision',
          'evidence',
          'readiness_answer_revision',
          'readiness_answer',
          'measure_point',
          'measure_revision',
          'measure',
          'workload_product_revision',
          'workload_product',
          'product',
          'handoff_revision',
          'handoff',
          'customer_observation_revision',
          'customer_observation',
          'scope_member',
          'capability_scope_revision',
          'capability_scope',
          'workload_revision',
          'workload',
          'team_revision',
          'team',
          'business_unit',
          'business_function',
          'customer_profile_revision',
          'relationship_revision',
          'relationship',
          'sink_receipt',
          'consumer_receipt',
          'refresh_marker',
          'consumer_cursor',
          'dispatch_binding',
          'delivery',
          'outbox',
          'audit_event',
          'receipt',
          'operation',
          'customer_assignment_revision',
          'customer_assignment',
          'customer',
          'membership',
          'principal',
          'workspace',
        ]) {
          if (operation === 'cleanup') {
            await client.query(`DELETE FROM customer_data.${table} WHERE run_id=$1`, [run.run]);
          }
          ensure(
            (await client.query(`SELECT 1 FROM customer_data.${table} LIMIT 1`)).rowCount === 0,
          );
        }
      }
      if (operation === 'cleanup') {
        await client.query(
          "DELETE FROM customer_data.probe WHERE kind = 'exercise' AND run_id = $1",
          [run.run],
        );
      }
      const history = await client.query('SELECT revision,digest FROM customer_data.history');
      ensure(
        history.rowCount === 1 &&
          history.rows[0].revision === 1 &&
          history.rows[0].digest === run.sql,
      );
      const { rows } = await client.query(
        `SELECT count(*)::int AS total,
      count(*) FILTER (WHERE kind='control' AND run_id = '00000000-0000-0000-0000-000000000000')::int AS control,
      count(*) FILTER (WHERE kind='exercise' AND run_id = $1)::int AS remaining FROM customer_data.probe`,
        [run.run],
      );
      const { total, control, remaining } = rows[0];
      ensure(
        control === 1 &&
          total === 1 + remaining &&
          remaining === Number(operation === 'verify' || operation === 'exercise'),
      );
      if (operation === 'verify') await client.query('SELECT customer_data.probe_proposal()');
      const reports =
        operation === 'verify'
          ? {
              access: await accessState(client),
              delivery: await deliveryState(client),
              records: await recordsState(client),
              assessment: await stage(86, () => assessmentState(client)),
              review: await stage(136, () => reviewState(client)),
              plans: await stage(137, () => measurePlans(client)),
            }
          : observed;
      return {
        operation,
        history: history.rowCount,
        control,
        remaining,
        verified: true,
        ...reports,
      };
    }),
  );
}

function issuer(run: DataRun): Issuer {
  const t = tenants[0];
  return {
    ...t.admin,
    customerId: t.birch,
    active: true,
    change: true,
    history: true,
    access: 1,
    policy: 1,
    expires: run.expires,
  };
}

/** Only the first transaction may use a pinned race or kill barrier. A lost COMMIT
 * reply must reconcile on a separately admitted writer without repeating the barrier. */
function assignmentWriter(run: DataRun, initial?: Writer): Writer {
  const fresh: Writer = (work, guard) => fixtureCall(run, (write) => write(work, guard));
  let next = initial ?? fresh;
  return (work, guard) => {
    const attempt = next;
    next = fresh;
    return attempt(work, guard);
  };
}

/** Only an inherited, independently admitted exercise can enter the kill barrier. */
export async function executeCrash(
  run: DataRun,
  job: CrashJob,
  locked: (pid: number) => Promise<void>,
) {
  consumeAdmission(run);
  ensure(process.connected && run.operation === 'exercise' && run.cases.includes('DATA02'));
  if (job.kind.startsWith('review')) ensure(run.cases.includes('DATA05'));
  const role =
    job.kind === 'command'
      ? 'fixture'
      : job.kind === 'review' || job.kind.startsWith('run-')
        ? 'service'
        : 'consumer';
  await connect(run, role, async (client) => {
    let entered = false;
    const writer: Writer = (work, guard) =>
      transaction(
        client,
        run,
        role,
        async () => {
          ensure(!entered);
          entered = true;
          const result = await work(client);
          await locked(await backend(client));
          return result;
        },
        guard,
      );
    if (job.kind === 'run-start' || job.kind === 'run-resume') {
      await writer(async (client) => {
        const ask = turnStore(client, job.capability);
        if (job.kind === 'run-start') {
          ensure(
            (
              await ask(job.chat, job.turn, {
                action: 'start',
                canonicalRequest: 'process recovery',
              })
            ).outcome === 'started',
          );
          ensure(
            (await ask(job.chat, job.turn, { action: 'interrupt', expected: 1 })).outcome ===
              'interrupted',
          );
        } else {
          const restored = await ask(job.chat, job.turn, { action: 'resume', expected: 1 });
          ensure(restored.outcome === 'resumed' && restored.generation === 2);
        }
      });
    } else if (job.kind === 'command') {
      ensure(
        job.command.membershipId === tenants[0].assigned.actor && job.command.expectedHead === null,
      );
      const commandWriter = assignmentWriter(run, writer);
      ensure((await executeAssignment(commandWriter, issuer(run), job.command)) === 'created');
    } else if (job.kind === 'review') {
      const q = job.command;
      ensure(
        validateCustomerRequest(q) &&
          q.action === 'reviewRequirement' &&
          q.requirementCode === 'S2.recovery' &&
          q.verdict === 'accept',
      );
      const target = q.subject as { scope: { id: string }; customerId: string };
      ensure(target.customerId === tenants[0].alder);
      const actor = await fixtureCall(run, (load) =>
        reviewerFor(
          load,
          { ...issuer(run), customerId: target.customerId },
          { scopeId: target.scope.id },
          'business',
          tenants[0].user,
        ),
      );
      ensure((await commitReview(writer, job.ref, actor, q)).status === 'accepted');
    } else {
      if (job.kind === 'consumer')
        ensure(job.lease.recipient === 'posture-refresh' && job.lease.event.position === 1);
      else
        ensure(
          job.lease.event.type === 'requirement.accepted' &&
            job.lease.event.customerId === tenants[0].alder &&
            job.lease.recipient ===
              (job.kind === 'review-posture' ? 'posture-refresh' : 'draft-refresh'),
        );
      ensure((await deliverLocal(writer, job.lease)) === 'applied');
    }
    ensure(entered);
  });
}

async function deliveryState(client: Client) {
  const { rows } =
    await client.query(`WITH assignment_events AS (SELECT workspace_id,customer_id,id AS event_id FROM customer_data.outbox WHERE subject_kind='assignment')
    SELECT
    (SELECT count(*)::int FROM customer_data.customer_assignment WHERE stream_position>0) AS assignments,
    (SELECT count(*)::int FROM customer_data.customer_assignment_revision r JOIN customer_data.customer_assignment a
      ON (a.workspace_id,a.customer_id,a.id)=(r.workspace_id,r.customer_id,r.parent_id) WHERE a.stream_position>0) AS revisions,
    (SELECT count(*)::int FROM customer_data.operation WHERE status='committed' AND target_kind='assignment') AS operations,
    (SELECT count(*)::int FROM customer_data.receipt WHERE result_kind='assignment') AS receipts,
    (SELECT count(*)::int FROM customer_data.audit_event WHERE decision='success' AND action='changeAssignment') AS audits,
    (SELECT count(*)::int FROM customer_data.outbox WHERE subject_kind='assignment') AS outbox,
    (SELECT count(*)::int FROM customer_data.delivery JOIN assignment_events USING(workspace_id,customer_id,event_id)) AS intents,
    (SELECT count(*)::int FROM customer_data.delivery JOIN assignment_events USING(workspace_id,customer_id,event_id) WHERE state IN ('done','suppressed')) AS settled,
    (SELECT count(*)::int FROM customer_data.consumer_receipt JOIN assignment_events USING(workspace_id,customer_id,event_id)) AS "recipientReceipts",
    (SELECT count(*)::int FROM customer_data.consumer_receipt JOIN assignment_events USING(workspace_id,customer_id,event_id) WHERE outcome='applied') AS applied,
    (SELECT count(*)::int FROM customer_data.consumer_receipt JOIN assignment_events USING(workspace_id,customer_id,event_id) WHERE outcome='suppressed') AS suppressed,
    (SELECT count(*)::int FROM customer_data.refresh_marker JOIN assignment_events USING(workspace_id,customer_id,event_id)) AS markers,
    (SELECT count(*)::int FROM customer_data.sink_receipt JOIN assignment_events USING(workspace_id,customer_id,event_id)) AS "sinkReceipts",
    (SELECT count(*)::int FROM customer_data.consumer_receipt r
      JOIN customer_data.outbox e ON (e.workspace_id,e.customer_id,e.id)=(r.workspace_id,r.customer_id,r.event_id)
      JOIN customer_data.delivery d ON (d.workspace_id,d.customer_id,d.event_id,d.recipient)=(r.workspace_id,r.customer_id,r.event_id,r.recipient)
      LEFT JOIN customer_data.refresh_marker m ON (m.workspace_id,m.customer_id,m.event_id,m.recipient)=(r.workspace_id,r.customer_id,r.event_id,r.recipient)
      LEFT JOIN customer_data.sink_receipt s ON (s.workspace_id,s.customer_id,s.event_id,s.recipient)=(r.workspace_id,r.customer_id,r.event_id,r.recipient)
      WHERE e.subject_kind='assignment' AND ((r.outcome='applied') IS DISTINCT FROM (CASE r.recipient WHEN 'posture-refresh' THEN e.position IN (1,3,4) ELSE e.position IN (1,2) END)
        OR (d.state='done') IS DISTINCT FROM (r.outcome='applied') OR r.effect_ref IS DISTINCT FROM m.id
        OR (s.id IS NOT NULL) IS DISTINCT FROM (r.recipient='draft-refresh' AND e.position IN (1,2))))
      + (SELECT count(*)::int FROM customer_data.audit_event WHERE occurred_at IS DISTINCT FROM created_at) AS mismatches,
    (SELECT last_position FROM customer_data.consumer_cursor WHERE subject_kind='assignment' AND recipient='posture-refresh') AS "postureCursor",
    (SELECT last_position FROM customer_data.consumer_cursor WHERE subject_kind='assignment' AND recipient='draft-refresh') AS "draftCursor"`);
  return rows[0];
}

async function exerciseDelivery(run: DataRun) {
  return connect(run, 'fixture', (first) =>
    connect(run, 'fixture', (second) =>
      connect(run, 'consumer', async (consumer) => {
        const auth = issuer(run),
          t = tenants[0];
        const write: Writer = (work, guard) =>
          transaction(first, run, 'fixture', () => work(first), guard);
        const other: Writer = (work, guard) =>
          transaction(second, run, 'fixture', () => work(second), guard);
        const consume: Writer = (work, guard) =>
          transaction(consumer, run, 'consumer', () => work(consumer), guard);
        const assign = assignmentWriter(run);
        const counts = () => write(deliveryState);
        const head: AssignmentCommand = {
          version: 1,
          action: 'changeAssignment',
          key: randomUUID(),
          targetId: randomUUID(),
          customerId: t.birch,
          expectedHead: null,
          membershipId: t.assigned.actor,
          validFrom: windows.past,
          validTo: null,
          revoke: false,
        };
        const receipt = async (c: AssignmentCommand, a = auth, buffered = a.access) => {
          let row: Receipt | undefined;
          await deliverReceipt(
            write,
            a,
            {
              version: 1,
              action: 'readReceipt',
              operation: c.action,
              key: c.key,
              customerId: c.customerId,
              targetId: c.targetId,
            },
            (result) => {
              if (result.status === 'committed') row = result.receipt;
              else ensure(isDeepStrictEqual(result, { status: 'unavailable' }));
            },
            buffered,
          );
          return row;
        };
        const waiter = await backend(second);
        const blocked = async (owner: number) => {
          const limit = Date.now() + 1500;
          while (
            !(
              await first.query('SELECT $1::int=ANY(pg_blocking_pids($2)) AS waiting', [
                owner,
                waiter,
              ])
            ).rows[0].waiting
          )
            ensure(Date.now() < limit);
          return new Set([owner, waiter]).size;
        };
        let contender: Promise<CommandOutcome> | undefined;
        let sessions = 0;
        const commandKill = await interrupt(
          run,
          { kind: 'command', command: head },
          async (pid) => {
            contender = executeAssignment(assignmentWriter(run, other), auth, head);
            sessions = await blocked(pid);
          },
        );
        const matched = await contender;
        const afterKill = await counts();
        const matching = {
          sessions,
          committed: afterKill.operations,
          replayed: Number(matched === 'replayed'),
        };
        const original = await receipt(head);
        ensure(original);
        const retried = await executeAssignment(assign, auth, head);
        const command = {
          ...commandKill,
          retried: Number(retried === 'replayed'),
          extraEffects: Number(!isDeepStrictEqual(afterKill, await counts())),
        };
        const deadline = () => Math.min(run.expires, Date.now() + 25000);
        const [p1] = await leaseDue(consume, 'posture-refresh', deadline());
        const consumerKill = await interrupt(run, { kind: 'consumer', lease: p1 }, async (pid) => {
          ensure(pid !== (await backend(consumer)));
        });
        const consumed = await counts();
        ensure(consumed.recipientReceipts === 1 && consumed.postureCursor === 1);
        const duplicate = await deliverLocal(consume, p1);
        const consumerReport = {
          ...consumerKill,
          retried: Number(duplicate === 'duplicate'),
          extraEffects: Number(!isDeepStrictEqual(consumed, await counts())),
        };
        const [d1] = await leaseDue(
          consume,
          'draft-refresh',
          Math.min(deadline(), Date.now() + 1000),
        );
        const step = (lease: Lease, action: Parameters<typeof destinationStep>[2]) =>
          destinationStep(consume, lease, action);
        ensure(
          (await step({ ...d1, event: { ...d1.event, position: 99 } }, 'prepare')) === 'refused',
        );
        ensure((await step(d1, 'prepare')) === 'prepared' && (await step(d1, 'send')) === 'sent');
        const uncertainSettled = Number(await resumeDraft(run, write, d1, 'settle'));
        const raceChange = async (winner: AssignmentCommand, loser: AssignmentCommand) => {
          const owner = await backend(first);
          let waiting: Promise<CommandOutcome> | undefined;
          const guarded: Writer = (work, guard) =>
            write(async (client) => {
              const result = await work(client);
              waiting = executeAssignment(assignmentWriter(run, other), auth, loser);
              sessions = await blocked(owner);
              return result;
            }, guard);
          const won = await executeAssignment(assignmentWriter(run, guarded), auth, winner);
          const lost = await waiting;
          const r = await receipt(winner);
          ensure(r && lost);
          return { sessions, committed: Number(won === 'created'), lost, r };
        };
        const update = {
          ...head,
          key: randomUUID(),
          expectedHead: original.resultRevisionId,
          validTo: windows.future,
        };
        const race2 = await raceChange(update, { ...update, validTo: windows.later });
        const changed = {
          sessions: race2.sessions,
          committed: race2.committed,
          conflicts: Number(race2.lost === 'key_reuse'),
        };
        const [d2] = await leaseDue(
          consume,
          'draft-refresh',
          Math.min(deadline(), Date.now() + 1000),
        );
        ensure((await step(d2, 'prepare')) === 'prepared');
        const absentRetried = Number(await resumeDraft(run, write, d2, 'retry'));
        const [expired] = await leaseDue(consume, 'posture-refresh', Date.now() + 750);
        await expiryBarrier(first, new Date(expired.until).toISOString());
        const [p2] = await leaseDue(consume, 'posture-refresh', deadline());
        const leaseFenced = Number(
          p2.lease !== expired.lease && (await deliverLocal(consume, expired)) === 'fenced',
        );
        const third = {
          ...update,
          key: randomUUID(),
          expectedHead: race2.r.resultRevisionId,
          validTo: windows.later,
        };
        const race3 = await raceChange(third, { ...third, key: randomUUID() });
        const different = {
          sessions: race3.sessions,
          committed: race3.committed,
          stale: Number(race3.lost === 'stale'),
        };
        const [p3] = await leaseDue(consume, 'posture-refresh', deadline());
        const missingPaused = Number(
          (await deliverOrdered(consume, p3, [])) === 'pause' &&
            (await counts()).postureCursor === 1,
        );
        const gapRepaired = Number(
          (await deliverOrdered(consume, p3, [p2])) === 'applied' &&
            (await counts()).postureCursor === 3,
        );
        const [d3] = await leaseDue(consume, 'draft-refresh', deadline());
        ensure((await step(d3, 'prepare')) === 'prepared');
        const unknownPaused = Number(
          (await step(d3, 'unknown')) === 'pause' && (await counts()).draftCursor === 2,
        );
        const last = {
          ...third,
          key: randomUUID(),
          expectedHead: race3.r.resultRevisionId,
          validTo: null,
        };
        const snapshot = await counts();
        const fail: Writer = (work, guard) =>
          write(async (client) => {
            await client.query("SET LOCAL turas.fail_audit='on'");
            return work(client);
          }, guard);
        const failed = await executeAssignment(assignmentWriter(run, fail), auth, last);
        const effects = Number(!isDeepStrictEqual(snapshot, await counts()));
        // Lose the retry's reply only after a real COMMIT. The command must find the
        // same durable operation on a new backend, not rerun it or trust the old client.
        const backends: number[] = [];
        let committed = false;
        const loseReply: Writer = async (work, guard) => {
          const result = await assign(async (client) => {
            backends.push(await backend(client));
            return work(client);
          }, guard);
          if (backends.length === 1) {
            committed = result === 'created';
            throw Error('lost assignment commit acknowledgement');
          }
          return result;
        };
        const retry = await executeAssignment(loseReply, auth, last);
        const settled = await counts();
        ensure(
          committed &&
            retry === 'replayed' &&
            backends.length === 2 &&
            backends[0] !== backends[1] &&
            settled.revisions === snapshot.revisions + 1 &&
            settled.operations === snapshot.operations + 1 &&
            settled.receipts === snapshot.receipts + 1 &&
            settled.audits === snapshot.audits + 1 &&
            settled.outbox === snapshot.outbox + 1 &&
            settled.intents === snapshot.intents + 2 &&
            (await receipt(last)),
        );
        const audit = {
          rolledBack: Number(failed === 'audit_failed'),
          effects,
          retryCommitted: Number(committed),
        };
        ensure(
          (await step(d3, 'reconcile')) === 'suppress' &&
            (await deliverLocal(consume, d3)) === 'suppressed',
        );
        const [p4] = await leaseDue(consume, 'posture-refresh', deadline());
        ensure((await deliverLocal(consume, p4)) === 'applied');
        const [d4] = await leaseDue(consume, 'draft-refresh', deadline());
        const beforeReplay = await counts();
        const replies: Receipt[] = [];
        await changeAssignment(assign, auth, head, (result) => {
          if ('receipt' in result) replies.push(result.receipt);
        });
        ensure(replies.length === 1);
        const replay = {
          originalReceipt: Number(replies[0].id === original.id),
          originalRevision: Number(replies[0].resultRevisionId === original.resultRevisionId),
          effects: Number(!isDeepStrictEqual(beforeReplay, await counts())),
        };
        const toggle = (active: boolean) =>
          write(
            async (client) =>
              (
                await client.query('SELECT customer_data.issuer_state($1,$2,$3) AS version', [
                  auth.workspace,
                  auth.actor,
                  active,
                ])
              ).rows[0].version,
          );
        await toggle(false);
        const rejected = await executeAssignment(assign, auth, head);
        ensure(!(await receipt(head)));
        const revoked = {
          denied: Number(rejected === 'unavailable'),
          effects: Number(!isDeepStrictEqual(beforeReplay, await counts())),
        };
        const renewed = { ...auth, access: await toggle(true) };
        ensure(
          !(await receipt(head, renewed, auth.access)) &&
            !(await receipt(head, { ...renewed, history: false })),
        );
        ensure(isDeepStrictEqual(await receipt(head, renewed), original));
        const regrantSuppressed = Number((await deliverLocal(consume, d4)) === 'suppressed');
        const recovery = {
          gapRepaired,
          missingPaused,
          leaseFenced,
          uncertainSettled,
          absentRetried,
          unknownPaused,
          regrantSuppressed,
        };
        return {
          matching,
          changed,
          different,
          audit,
          revoked,
          replay,
          command,
          consumer: consumerReport,
          recovery,
        };
      }),
    ),
  );
}

type CallerSubject = {
  customerId: string;
  scope: { id: string; revisionId: string };
  track: Track;
};
function recordReader(
  client: Client,
  run: DataRun,
  omitPage = 0,
  delivery?: CallerSubject[],
  onLoad?: () => void,
) {
  let queries = 0;
  const store: RecordStore = {
    locked(identity, customer, audience, work) {
      return transaction(client, run, 'service', async () => {
        await setAccountContext(client, identity, audience);
        const { rows } = await client.query<AccountAccess>(
          'SELECT * FROM customer_data.account_bindings(ARRAY[$1::uuid],NULL)',
          [customer],
        );
        if (rows.length !== 1) return work(null);
        const expiry = (
          await client.query('SELECT customer_data.record_expiry($1) AS expiry', [customer])
        ).rows[0].expiry;
        return work({
          binding: rows[0],
          expiry,
          async load(cursor) {
            if (++queries === omitPage) return null;
            onLoad?.();
            if (delivery)
              return (
                await client.query<DatedRecord>(
                  `SELECT p.* FROM jsonb_array_elements($2::jsonb) AS x(subject)
              CROSS JOIN LATERAL customer_data.delivery_page($1,(subject#>>'{scope,id}')::uuid,(subject#>>'{scope,revisionId}')::uuid,subject->>'track',$3,$4) p
              ORDER BY p.stamp,p.id LIMIT 16`,
                  [customer, JSON.stringify(delivery), cursor?.stamp ?? null, cursor?.id ?? null],
                )
              ).rows;
            return (
              await client.query<DatedRecord>('SELECT * FROM customer_data.record_page($1,$2,$3)', [
                customer,
                cursor?.stamp ?? null,
                cursor?.id ?? null,
              ])
            ).rows;
          },
        });
      });
    },
  };
  return { store, queries: () => queries };
}

type Reconstruction = ReturnType<typeof recordCoverage<DatedRecord>>;
type Fixture = NonNullable<Awaited<ReturnType<typeof seedRecords>>>;
function observer(who: (typeof tenants)[number]['user'], access: number): Identity {
  return {
    ...who,
    policy: 1,
    access,
    customers: [tenants[0].alder],
    destination: 'profile',
    allowedAudience: 'internal',
  };
}
async function reopen(
  client: Client,
  run: DataRun,
  i: Identity,
  omit = 0,
  after?: (page: number) => Promise<void>,
) {
  const reader = recordReader(client, run, omit);
  const outputs: Reconstruction[] = [];
  await reconstruct(
    reader.store,
    i,
    tenants[0].alder,
    'internal',
    (r) => {
      outputs.push(r);
    },
    after,
  );
  ensure(outputs.length === 1);
  return { report: outputs[0], queries: reader.queries() };
}
function outcomes(report: Reconstruction, fixture: Fixture) {
  ensure(report.status === 'complete');
  const rows = report.items;
  const { engineering, procurement } = fixture;
  const of = (kind: string) => rows.filter((r) => r.kind === kind).map((r) => r.data);
  const byId = (id: string) => rows.find((r) => r.id === id)?.data;
  const transfers = of('handoff');
  const rollback = transfers.find(
    (r) => r.operator_id === engineering.operator && r.delivery_mode === 'customer-led',
  );
  const fallback = transfers.find(
    (r) => r.operator_id === procurement.operator && r.result === null,
  );
  const objective = of('customer_observation').find((r) => r.status === 'recovery-open');
  const decisions = of('customer_observation').filter((r) => r.kind === 'decision');
  const profiles = of('customer_profile');
  const transfer = Date.parse('2026-02-02T12:00:00Z');
  function change(name: string) {
    const m = of('measure').find((r) => r.definition === name);
    ensure(m && m.current_head === true && Array.isArray(m.points));
    const points = m.points;
    const point = (kind: string) => {
      const p = points.find((x: { kind: string }) => x.kind === kind);
      ensure(p);
      return {
        kind,
        scopeRevisionId: m.scope_revision_id,
        outcome: m.outcome,
        definition: m.definition,
        population: m.population,
        unit: m.unit,
        aggregation: m.aggregation,
        direction: m.direction,
        windowRule: m.window_rule,
        periodFrom: new Date(p.period_from).toISOString(),
        periodTo: new Date(p.period_to).toISOString(),
        value: p.value,
        missingReason: p.missing_reason,
        evidenceRevisionId: p.evidence_revision_id,
      };
    };
    const base = point('baseline'),
      actual = point('observed');
    return { base, actual, result: compareMeasures(base, actual) };
  }
  const elapsed = change('Elapsed per approval'),
    labor = change('Reviewer effort');
  const results = [elapsed.result, labor.result];
  return {
    readers: {
      operators: Number(
        byId(engineering.operator)?.party_ref === 'Kai' &&
          byId(procurement.operator)?.party_ref === 'Rin',
      ),
      datedSources: Number(
        [fixture.logged, fixture.rollback].every(
          (f) => Date.parse(String(byId(f.accepted.revision)?.observed_at)) === transfer,
        ),
      ),
      transferDates: Number(
        [rollback, fallback].every((r) => Date.parse(String(r?.accepted_at)) === transfer),
      ),
      engineeringRollback: Number(
        rollback?.result === 'passed' &&
          rollback.performer_id === engineering.operator &&
          rollback.fde_intervention === false &&
          rollback.evidence_revision_id === fixture.rollback.accepted.revision,
      ),
      procurementFallbackUnverified: Number(
        fallback?.exercise_kind === null &&
          transfers.some((r) => r.operator_id === procurement.operator && r.result === 'failed'),
      ),
      nextProof: Number(
        fallback?.acceptance_test === 'Manual fallback, reconciliation and restoration',
      ),
      unresolvedDisagreement: Number(
        byId(fixture.supporting.accepted.revision)?.excerpt === 'Manual route available.' &&
          byId(fixture.opposing.accepted.revision)?.excerpt === 'Manual route did not reconcile.',
      ),
      originalDecision: Number(decisions[0]?.text === 'Scale'),
      originalRule: Number(decisions[0]?.original_rule === 'Legacy pipeline rule'),
      currentDecision: Number(decisions.at(-1)?.text === 'Fallback remains unverified'),
      changedOwner: Number(
        profiles[0]?.strategic_owner_id === fixture.owner &&
          profiles.at(-1)?.strategic_owner_id === fixture.successor &&
          fixture.owner !== fixture.successor,
      ),
      borrowedCredit: transfers.filter(
        (r) => r.scope_revision_id === procurement.scopeRevisionId && r.result === 'passed',
      ).length,
    },
    recovery: {
      deliveryComplete: Number(fallback?.delivery_state === 'complete'),
      hoursExhausted: Number(objective?.text === 'Zero delivery hours remaining'),
      open: Number(objective?.kind === 'commitment'),
      approvalsStalled: Number(objective?.customer_impact === 'Approvals stall during an outage'),
      accountableOwner: Number(objective?.owner_id === procurement.operator),
      manualFallback: Number(String(objective?.proof_needed).includes('Manual fallback')),
      reconciliation: Number(String(objective?.proof_needed).includes('reconciliation')),
      restoration: Number(String(objective?.proof_needed).includes('restoration')),
    },
    benefit: {
      twoDaysToOne: Number(
        elapsed.base.value === '2' &&
          elapsed.actual.value === '1' &&
          elapsed.result.delta === '-1' &&
          elapsed.result.unit === 'days',
      ),
      twentyMinutesUnchanged: Number(
        labor.base.value === '20' &&
          labor.actual.value === '20' &&
          labor.result.delta === '0' &&
          labor.result.unit === 'minutes',
      ),
      laborSavings: Number(Number(labor.result.delta) < 0),
      marginClaims: results.filter((r) => 'margin' in r).length,
      causalClaims: results.filter((r) => 'cause' in r).length,
    },
  };
}

function recordWriter(client: Client, run: DataRun): Writer {
  return (work, guard) => transaction(client, run, 'fixture', () => work(client), guard);
}
async function importRace(run: DataRun, auth: Issuer, f: Fixture, reader: Client) {
  return connect(run, 'fixture', (first) =>
    connect(run, 'fixture', async (second) => {
      const write = recordWriter(first, run),
        other = recordWriter(second, run);
      const { target, report, accepted, decision } = f.disputed;
      // Hold real record events until the competing import invalidates their exact passage.
      const fx = recordFixture(write, auth);
      const passage = { evidenceRevisionId: accepted.revision, locator: report.locator };
      const answer = await fx.commit(writeRecord, randomUUID(), {
        type: 'readiness',
        scopeRevisionId: report.scopeRevisionId,
        questionKey: 'routing',
        questionVersion: 1,
        originalQuestion: 'Which route was observed?',
        originalAnswer: report.excerpt,
        answeredAt: report.observedAt,
        interpretation: null,
        ...passage,
      });
      const measure = await fx.commit(writeRecord, randomUUID(), {
        type: 'measure',
        scopeRevisionId: report.scopeRevisionId,
        outcome: 'Routing delay',
        definition: 'Elapsed per route',
        population: 'Routed requests',
        unit: 'minutes',
        aggregation: 'mean',
        direction: 'lower',
        windowRule: 'seven consecutive days',
        points: [
          {
            kind: 'baseline',
            periodFrom: '2026-01-01T00:00:00Z',
            periodTo: '2026-01-08T00:00:00Z',
            value: '2',
            missingReason: null,
            evidenceRevisionId: f.logged.accepted.revision,
            locator: f.logged.report.locator,
          },
          {
            kind: 'observed',
            periodFrom: '2026-01-08T00:00:00Z',
            periodTo: '2026-01-15T00:00:00Z',
            value: '1',
            missingReason: null,
            ...passage,
          },
        ],
      });
      const held = [answer.revision, measure.revision];
      const prior = await visible();
      ensure(held.every((id) => prior.includes(id)));
      const request = {
        customerId: auth.customerId,
        targetId: target,
        expectedHead: null,
        key: randomUUID(),
      };
      const competing = { ...report, excerpt: 'Changed routing report.' };
      const submit = async (writer: Writer, key: string, body: unknown) => {
        const sent: string[] = [];
        await ingestEvidence(writer, auth, { ...request, key }, body, (r) => {
          sent.push(r);
        });
        ensure(sent.length === 1);
        return sent[0];
      };
      const owner = await backend(first),
        waiter = await backend(second);
      let race: Promise<string> | undefined;
      let sessions = 0;
      const guarded: Writer = (work, guard) =>
        write(async (client) => {
          const value = await work(client);
          if (!race) {
            race = submit(other, randomUUID(), competing);
            const until = Date.now() + 1500;
            while (
              !(
                await client.query('SELECT $1::int=ANY(pg_blocking_pids($2)) AS held', [
                  owner,
                  waiter,
                ])
              ).rows[0].held
            )
              ensure(Date.now() < until);
            sessions = new Set([owner, waiter]).size;
          }
          return value;
        }, guard);
      const duplicate = await submit(guarded, request.key, report);
      const conflict = await race;
      const changed = await submit(write, request.key, competing);
      const count = () =>
        write(
          async (client) =>
            (
              await client.query(
                `SELECT e.generation,e.stream_position,(SELECT count(*) FROM customer_data.source_conflict s WHERE (s.workspace_id,s.customer_id,s.evidence_id)=(e.workspace_id,e.customer_id,e.id)) AS conflicts FROM customer_data.evidence e WHERE (workspace_id,customer_id,id)=($1,$2,$3)`,
                [auth.workspace, auth.customerId, target],
              )
            ).rows[0],
        );
      const before = await count();
      const repeated = await submit(write, randomUUID(), competing);
      const after = await count();
      const hidden = await submit(write, randomUUID(), {
        ...report,
        scopeId: f.engineering.scopeId,
        scopeRevisionId: f.engineering.scopeRevisionId,
      });
      async function visible() {
        const { report: r } = await reopen(reader, run, observer(tenants[0].user, 1));
        ensure(r.status === 'complete');
        return r.items.map((row) => row.id);
      }
      const during = await visible();
      ensure(held.every((id) => !during.includes(id)));
      await settleRecords(run);
      await write(async (client) => {
        const settled = await client.query(
          `SELECT f.revision_id FROM customer_data.record_effect f
           JOIN customer_data.outbox e USING(workspace_id,customer_id,operation_id)
           JOIN customer_data.delivery d USING(workspace_id,customer_id)
           JOIN customer_data.consumer_receipt r USING(workspace_id,customer_id,event_id,recipient)
           LEFT JOIN customer_data.refresh_marker m USING(workspace_id,customer_id,event_id,recipient)
           WHERE d.event_id=e.id AND (f.workspace_id,f.customer_id)=($1,$2) AND f.revision_id=ANY($3::uuid[])
             AND d.state='suppressed' AND r.outcome='suppressed' AND r.effect_ref IS NULL AND m.id IS NULL
           GROUP BY f.revision_id HAVING count(DISTINCT d.recipient)=2`,
          [auth.workspace, auth.customerId, held],
        );
        ensure(settled.rowCount === held.length);
      });
      const replacement = await fx.admit(
        target,
        { ...report, externalRevision: '2', excerpt: 'Replacement routing report.' },
        accepted.revision,
      );
      const conflictId = await write(
        async (client) =>
          (
            await client.query(
              `SELECT id FROM customer_data.source_conflict WHERE (workspace_id,customer_id,evidence_id,original_revision_id)=($1,$2,$3,$4)`,
              [auth.workspace, auth.customerId, target, accepted.revision],
            )
          ).rows[0].id,
      );
      const resolved = await fx.commit(
        decideEvidence,
        target,
        {
          ...decision,
          action: 'resolve',
          basis: null,
          generation: replacement.accepted.generation,
          reason: 'Replaced after comparison',
          conflictId,
          replacementRevisionId: replacement.accepted.revision,
        },
        replacement.accepted.revision,
      );
      const later = await visible();
      const unreviewed = await write(
        async (client) =>
          (
            await client.query(
              `SELECT NOT EXISTS (SELECT FROM customer_data.outbox WHERE workspace_id=$1 AND customer_id=$2 AND event_type IN ('assessment.issued','requirement.accepted')) AS pending`,
              [auth.workspace, auth.customerId],
            )
          ).rows[0].pending,
      );
      return {
        sessions,
        duplicate: Number(duplicate === 'duplicate'),
        reconciliationRequired: Number(conflict === 'reconciliation_required'),
        changedDuplicateKeyRejected: Number(changed === 'key_reuse'),
        conflictReplayed: Number(repeated === 'duplicate'),
        repeatedConflictEffects: Number(!isDeepStrictEqual(before, after)),
        immediateWithholding: Number(
          !during.includes(accepted.revision) && during.includes(f.logged.accepted.revision),
        ),
        withheldAfterResolution: Number(
          resolved.generation > replacement.accepted.generation &&
            !later.includes(accepted.revision),
        ),
        withheldBeforeFreshReview: Number(
          unreviewed && later.includes(replacement.accepted.revision),
        ),
        crossScopeDenied: Number(hidden === 'unavailable'),
        crossScopeDisclosures: Number(hidden !== 'unavailable'),
      };
    }),
  );
}

import { allowedViewResult } from '../../src/server/view-contract.ts';
import type { ViewRequest, ViewResult } from '../../src/view/contracts.ts';

type PortfolioScope = {
  customerId: string;
  pair: Pick<Fixture['procurement'], 'scopeId' | 'scopeRevisionId' | 'workloadId'>;
  proof: string;
};
async function portfolioScale(run: DataRun, auth: Issuer, accounts: PortfolioScope[]) {
  ensure(accounts.length === 2);
  const t = tenants[0];
  const request = { version: 1, action: 'engagements' } as const;
  async function measure({ customerId, pair, proof }: PortfolioScope) {
    const samples: number[] = [];
    const reader = { ...auth, customerId };
    const ids = await fixtureCall(run, (write) =>
      write(async (client) =>
        (
          await client.query<{ id: string }>(
            `SELECT customer_data.seed_delivery($1,$2,$3,CASE WHEN n<=50 THEN $4::uuid ELSE $5::uuid END,$6,$7,false,slot=>n) AS id FROM generate_series(1,52) n ORDER BY n`,
            [
              reader.workspace,
              customerId,
              pair.workloadId,
              reader.actor,
              t.contributor.actor,
              t.user.actor,
              proof,
            ],
          )
        ).rows.map((r) => r.id),
      ),
    );
    ensure(new Set(ids).size === 52);
    const customer = customerId === t.alder ? 'Alder' : 'Birch';
    const scopes: Access['subjects'] = [
      {
        customer,
        label: customer + ' Procurement',
        customerId,
        scope: { id: pair.scopeId, revisionId: pair.scopeRevisionId },
        track: 'business',
      },
    ];
    async function read(choices: string[]) {
      const view = customerCallers(run, reader, undefined, { procurement: pair }, choices).views(
        scopes,
        'internal',
      );
      const replies: ViewResult[] = [];
      const start = performance.now();
      await view(request, (result) => replies.push(result), AbortSignal.timeout(8000));
      samples.push(Math.floor((performance.now() - start) * 1000));
      const [result] = replies;
      ensure(
        replies.length === 1 &&
          allowedViewResult(request, result) &&
          'engagements' in result &&
          result.engagements.length === 50,
      );
      ensure(new Set(result.engagements.map((row) => row.selection)).size === 50);
      return result.engagements.map(({ selection: _selection, profile: _profile, ...row }) => {
        ensure(
          row.customer === customer &&
            row.title === 'Release readiness' &&
            row.percent === 45 &&
            row.health === 'Blocked',
        );
        return row;
      });
    }
    const clean = await read(ids.slice(0, 50));
    ensure(isDeepStrictEqual(clean, await read([ids[50], ...ids.slice(0, 50), ids[51]])));
    ensure(samples.length === 2 && samples.every((t) => t > 0 && t < 8000000));
    return samples;
  }
  // The two customer fixtures own separate connections and rows. Drain both
  // before the supervisor proceeds, including if either measurement failed.
  ensure(accounts[0].customerId !== accounts[1].customerId);
  const runs = await Promise.allSettled(accounts.map(measure));
  return runs.map((result) => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}
async function exerciseRecords(run: DataRun) {
  const accounts: PortfolioScope[] = [];
  const t = tenants[0];
  const auth = { ...issuer(run), customerId: t.alder, access: 3 };
  // Keep each workspace's writes ordered. The two workspaces have
  // separate issuers and connections, and neither reads the other.
  const [other, primary] = await Promise.allSettled([
    connect(run, 'fixture', async (client) => {
      const tenant = tenants[1];
      for (const [customerId, footprint] of [
        [tenant.alder, 'web'],
        [tenant.birch, 'greenfield'],
      ] as const)
        await seedRecords(
          recordWriter(client, run),
          { ...auth, ...tenant.admin, customerId, access: 1 },
          footprint,
          false,
        );
    }),
    connect(run, 'fixture', async (client) => {
      const customerId = t.birch;
      await seedRecords(
        recordWriter(client, run),
        { ...auth, customerId },
        'agent-gateway',
        false,
        (pair, proof) => accounts.push({ customerId, pair, proof }),
      );
      return seedRecords(recordWriter(client, run), auth, 'mixed', true);
    }),
  ]);
  if (other.status === 'rejected') throw other.reason;
  if (primary.status === 'rejected') throw primary.reason;
  const fixture = primary.value;
  ensure(fixture);
  accounts.push({
    customerId: t.alder,
    pair: fixture.procurement,
    proof: fixture.logged.accepted.revision,
  });
  const portfolio = await stage(152, () => portfolioScale(run, auth, accounts));
  const observed = await connect(run, 'service', (first) =>
    connect(run, 'service', async (second) => {
      ensure(fixture.rollback.decision.contentDigest);
      await inspectRisk(
        first,
        discoveryCapability(run),
        t.alder,
        fixture.rollback.accepted.revision,
        fixture.rollback.decision.contentDigest,
      );
      const sessions = new Set([await backend(first), await backend(second)]).size;
      const user = observer(t.user, 1),
        admin = observer(t.admin, auth.access);
      const a = outcomes((await reopen(first, run, user)).report, fixture),
        b = outcomes((await reopen(second, run, admin)).report, fixture);
      function sum<T extends Record<string, number>>(left: T, right: T) {
        return Object.fromEntries(Object.keys(left).map((k) => [k, left[k] + right[k]])) as T;
      }
      const gap = await reopen(first, run, user, 2);
      const partial = gap.report;
      const coverage = {
        omittedPage: Number(gap.queries === 2),
        partial: Number(partial.status === 'partial'),
        dependentUnknown: Number(partial.status === 'partial' && !('conclusions' in partial)),
        hiddenCounts: Number('hidden' in partial || 'total' in partial),
      };
      const imports = await importRace(run, auth, fixture, first);
      await settleRecords(run);
      let bufferedPage = 0;
      const held = await reopen(second, run, admin, 0, async (page) => {
        if (page === 1) {
          bufferedPage++;
          await connect(run, 'fixture', (client) =>
            recordWriter(
              client,
              run,
            )(async (tx) => {
              await tx.query('SELECT customer_data.issuer_state($1,$2,false)', [
                t.workspace,
                t.admin.actor,
              ]);
            }),
          );
        }
      });
      const restored = await connect(run, 'fixture', (client) =>
        recordWriter(
          client,
          run,
        )(
          async (tx) =>
            (
              await tx.query('SELECT customer_data.issuer_state($1,$2,true) AS version', [
                t.workspace,
                t.admin.actor,
              ])
            ).rows[0].version,
        ),
      );
      ensure(restored === auth.access + 2);
      const revoked = {
        bufferedPage,
        denied: Number(held.report.status === 'unavailable'),
        furtherQueries: held.queries - bufferedPage,
        releases: Number('items' in held.report),
        citations: Number('citations' in held.report),
        totals: Number('total' in held.report),
      };
      return {
        readers: { sessions, ...sum(a.readers, b.readers) },
        recovery: sum(a.recovery, b.recovery),
        benefit: sum(a.benefit, b.benefit),
        coverage,
        imports,
        revoked,
      };
    }),
  );
  return {
    portfolio,
    records: observed satisfies RecordsObservation,
    fixture,
    admin: { ...auth, access: auth.access + 2 },
  };
}
async function settleRecords(run: DataRun) {
  let refused = false;
  try {
    await consumerCall(run, (write) =>
      write((client) =>
        client.query(
          "SELECT * FROM customer_data.lease_due('unrecognized',now()+interval '10 seconds',1)",
        ),
      ),
    );
  } catch (error) {
    refused = error instanceof Error && error.message.includes('invalid lease');
  }
  ensure(refused);
  // Each recipient has its own cursor and leases. Preserve ordered delivery
  // within a cursor and drain both connections before propagating a failure.
  const recipients = ['posture-refresh', 'draft-refresh'] as const;
  const drained = await Promise.allSettled(
    recipients.map((recipient) =>
      connect(run, 'consumer', async (client) => {
        const consume: Writer = (work, guard) =>
          transaction(client, run, 'consumer', () => work(client), guard);
        for (;;) {
          const leases = await leaseDue(
            consume,
            recipient,
            Math.min(run.expires, Date.now() + 25000),
          );
          if (!leases.length) break;
          for (const lease of leases)
            ensure(['applied', 'suppressed'].includes(await deliverLocal(consume, lease)));
        }
      }),
    ),
  );
  for (const result of drained) if (result.status === 'rejected') throw result.reason;
}

const codesFor = (track: Track) =>
  requirements.filter((r) => r.track === 'either' || r.track === track).map((r) => r.code);
async function qualify(
  client: Client,
  admin: Issuer,
  pair: Pair,
  codes: readonly string[],
  withdraw = false,
  member = tenants[0].reviewer.actor,
) {
  const r = await client.query('SELECT customer_data.qualify($1,$2,$3,$4,$5,$6,$7,$8) AS count', [
    admin.workspace,
    admin.customerId,
    admin.actor,
    member,
    pair.scopeId,
    rubricId,
    codes,
    withdraw,
  ]);
  ensure(r.rows[0].count === codes.length);
}
async function reviewerFor(
  write: Writer,
  admin: Issuer,
  pair: Pick<Pair, 'scopeId'>,
  lane: Track,
  who = tenants[0].reviewer,
): Promise<Reviewer> {
  const grants = await write(
    async (client) =>
      (
        await client.query<ReviewGrant>(
          `SELECT workspace_id AS workspace,customer_id AS customer,id,membership_id AS "membershipId",grantor_id AS "grantorId",scope_id AS "scopeId",rubric_id AS "rubricId",requirement_code AS "requirementCode",version,
  floor(extract(epoch from valid_from)*1000)::float8 AS "validFrom",floor(extract(epoch from valid_to)*1000)::float8 AS "validTo",NULL AS "revokedAt" FROM customer_data.review_grant WHERE (workspace_id,customer_id,membership_id,scope_id,rubric_id)=($1,$2,$3,$4,$5) AND requirement_code=ANY($6::text[]) AND revoked_at IS NULL ORDER BY requirement_code`,
          [admin.workspace, admin.customerId, who.actor, pair.scopeId, rubricId, codesFor(lane)],
        )
      ).rows,
  );
  return { ...admin, ...who, access: 1, grants };
}
async function submitIssue(
  write: Writer,
  actor: Reviewer,
  n: number,
  input: AssessmentInput,
  key: string = randomUUID(),
) {
  const sent: string[] = [];
  await issueAssessment(
    write,
    actor,
    { customerId: actor.customerId, key, targetId: assessmentId(n), expectedHead: null },
    input,
    (s) => {
      sent.push(s);
    },
  );
  ensure(sent.length === 1);
  return sent[0];
}
async function posture(
  run: DataRun,
  n: number,
  asOf: string | null = null,
  hidden = false,
  access = 1,
) {
  const t = tenants[0];
  const identity = observer(t.user, hidden ? 99 : access);
  return connect(run, 'service', async (client) => {
    const read: Writer = (work, guard) =>
      transaction(
        client,
        run,
        'service',
        async () => {
          await setAccountContext(client, identity, 'internal');
          return work(client);
        },
        guard,
      );
    const answers: (Posture | null)[] = [];
    await readAssessment(read, identity, t.alder, assessmentId(n), asOf, (r) => {
      answers.push(r);
    });
    ensure(answers.length === 1);
    return answers[0];
  });
}
async function requirePosture(run: DataRun, n: number, asOf: string | null = null) {
  const observed = await posture(run, n, asOf);
  ensure(observed);
  return observed;
}
// Hold the first mutation open until PostgreSQL itself identifies the blocked issuer.
async function issueRace(
  run: DataRun,
  admin: Issuer,
  pair: Pair,
  reviewer: Reviewer,
  input: AssessmentInput,
  revoke: boolean,
) {
  return connect(run, 'fixture', (a) =>
    connect(run, 'fixture', async (b) => {
      const owner = await backend(a),
        waiter = await backend(b);
      ensure(owner !== waiter);
      const write = recordWriter(a, run);
      let competing: Promise<string> | undefined;
      const guarded: Writer = (work, guard) =>
        write(async (client) => {
          const value = await work(client);
          if (!competing) {
            competing = submitIssue(recordWriter(b, run), reviewer, 1, input);
            void competing.catch(() => {});
            const until = Date.now() + 1500;
            while (
              !(
                await client.query('SELECT $1::int=ANY(pg_blocking_pids($2)) AS held', [
                  owner,
                  waiter,
                ])
              ).rows[0].held
            )
              ensure(Date.now() < until);
          }
          return value;
        }, guard);
      let outcome: string | undefined;
      try {
        if (revoke) await guarded((client) => qualify(client, admin, pair, ['S2.evals'], true));
        else outcome = await submitIssue(guarded, reviewer, 1, input);
      } finally {
        await competing;
      }
      ensure(competing);
      return { outcome, waiter: await competing, sessions: new Set([owner, waiter]).size };
    }),
  );
}
// The measure has independent support: none of this assessment's direct proofs change.
// Roll back both probes so the issuer race still starts on the same empty stream.
async function measureDenials(
  write: Writer,
  admin: Issuer,
  f: Fixture,
  input: AssessmentInput,
  reviewer: Reviewer,
) {
  const linked = structuredClone(input);
  const gap = linked.findings.find((x) => x.code === 'S2.monitor');
  ensure(gap);
  gap.measureId = f.measured.revision;
  gap.measurementGap = null;
  await write(async (tx) => {
    const local: Writer = async (work, guard) => {
      await tx.query('SAVEPOINT measure_command');
      try {
        const result = await work(tx);
        guard?.();
        await tx.query('RELEASE SAVEPOINT measure_command');
        return result;
      } catch (error) {
        await tx.query('ROLLBACK TO SAVEPOINT measure_command');
        throw error;
      }
    };
    const { target, decision, accepted } = f.logged;
    const withdraw = () =>
      recordFixture(local, admin).commit(
        decideEvidence,
        target,
        { ...decision, action: 'withdraw', basis: null, generation: accepted.generation },
        accepted.revision,
      );
    const current = async () =>
      (
        await tx.query(
          `SELECT customer_data.assessment_current(workspace_id,customer_id,head_revision_id) AS live
           FROM customer_data.assessment WHERE (workspace_id,customer_id,id)=($1,$2,$3)`,
          [admin.workspace, admin.customerId, assessmentId(1)],
        )
      ).rows[0].live;
    await tx.query('SAVEPOINT measure_probe');
    await withdraw();
    ensure((await submitIssue(local, reviewer, 1, linked)) === 'unavailable');
    await tx.query('ROLLBACK TO SAVEPOINT measure_probe');
    ensure((await submitIssue(local, reviewer, 1, linked)) === 'created');
    ensure((await current()) === true);
    await withdraw();
    ensure((await current()) === false);
    await tx.query('ROLLBACK TO SAVEPOINT measure_probe');
  });
}
async function assessmentDenials(
  run: DataRun,
  write: Writer,
  admin: Issuer,
  f: Fixture,
  input: AssessmentInput,
  reviewer: Reviewer,
) {
  const self = await reviewerEvidence(write, admin, f.procurement);
  const probe = async (patch: Partial<AssessmentInput>, actor = reviewer) => {
    const result = await submitIssue(write, actor, 1, { ...input, ...patch });
    ensure(result === 'unavailable' || result === 'invalid');
    return Number(result === 'invalid' || result === 'unavailable');
  };
  const alter = (index: number, patch: Partial<AssessmentInput['findings'][number]>) => ({
    findings: input.findings.with(index, { ...input.findings[index], ...patch }),
  });
  const first = input.findings[0].passages[0];
  await probe({
    dimensions: input.dimensions.with(0, { ...input.dimensions[0], score: 4, basis: 'improving' }),
  });
  await probe({
    dimensions: input.dimensions.with(0, {
      ...input.dimensions[0],
      proof: {
        revisionId: f.logged.accepted.revision,
        generation: f.logged.accepted.generation,
        locator: f.logged.report.locator,
      },
    }),
  });
  const denied = {
    sourceDigest: await probe({ source: '0'.repeat(64) }),
    rulesDigest: await probe({ rules: '1'.repeat(64) }),
    mixedScope: await probe({ scopeRevisionId: f.engineering.scopeRevisionId }),
    mixedRubric: await probe({ rubricId: randomUUID() }),
    missingFinding: await probe({ findings: input.findings.slice(1) }),
    missingDimension: await probe({ dimensions: input.dimensions.slice(1) }),
    submitter: await probe(
      alter(0, {
        passages: [
          { ...first, revisionId: self.accepted.revision, generation: self.accepted.generation },
        ],
      }),
    ),
    invalidExemption: await probe(alter(0, { result: 'inapplicable', passages: [] })),
    unresolvedPass: await probe(
      alter(0, { passages: [{ ...first, disposition: 'unresolved', bindings: [] }] }),
    ),
    hiddenProof: await probe(
      alter(0, { passages: [{ ...first, revisionId: f.rollback.accepted.revision }] }),
    ),
    revokedExemption: Number(
      (await issueRace(run, admin, f.procurement, reviewer, input, true)).waiter === 'unavailable',
    ),
  };
  const missing = await reviewerFor(write, admin, f.procurement, 'business');
  ensure(missing.grants.length === reviewer.grants.length - 1);
  const missingGrant = await probe({}, missing);
  await write((client) =>
    qualify(client, admin, f.procurement, ['S2.evals'], false, tenants[0].user.actor),
  );
  const other = await reviewerFor(write, admin, f.procurement, 'business', tenants[0].user);
  ensure(other.grants.length === 1 && other.grants[0].requirementCode === 'S2.evals');
  const splitGrants = await probe({}, { ...missing, grants: [...missing.grants, ...other.grants] });
  await write((client) => qualify(client, admin, f.procurement, ['S2.evals']));
  ensure((await probe({})) === 1); // Old permit cannot use the replacement grant.
  ensure((await probe({}, { ...reviewer, access: reviewer.access + 1 })) === 1);
  return { ...denied, missingGrant, splitGrants };
}

function projectControls(p: Posture): AssessmentObservation['projection'] {
  const d = p.dimensions;
  const partial = projectAssessment({ ...p, coverage: 'partial' });
  return {
    dimensions: Object.keys(d).length,
    unknownZero: Number(d.L.basis === 'unknown' && d.L.score === 0),
    absentZero: Number(d.B.basis === 'absent' && d.B.score === 0),
    reviewedExemptions:
      Number(d.C.basis === 'inapplicable' && d.C.score === null) +
      Number(p.findings.some((f) => f.code === 'S2.evals' && f.result === 'inapplicable')),
    orderedGaps: Number(
      p.firstUnmet === 'S2.monitor' &&
        p.gaps[0].code === 'S2.monitor' &&
        p.gaps[1].code === 'S2.recovery',
    ),
    separateTarget: Number(p.verifiedStage === 1 && p.proposedTarget === 2),
    partialWithheld: Number(partial?.verifiedStage === null && partial.firstUnmet === null),
  };
}
function invalidatedClaim(p: Posture, reason: string) {
  return Number(
    p.needsReview &&
      p.verifiedStage === null &&
      p.firstUnmet === 'S1.owner' &&
      p.gaps[0].reason === reason &&
      p.gaps.every(
        (g) =>
          g.ownerId &&
          g.action &&
          g.risk &&
          g.reviewTrigger &&
          g.measurementGap &&
          g.acceptanceTest,
      ) &&
      Object.values(p.dimensions).every((d) => d.basis === 'unknown' && d.score === 0),
  );
}
async function exerciseAssessments(
  run: DataRun,
  f: Fixture,
  admin: Issuer,
): Promise<AssessmentObservation> {
  // Keep each control independent of the elapsed time of earlier controls. A session
  // never spans the entire matrix, and no transaction or grant is renewed mid-command.
  const fixture = <T>(status: number, work: (write: Writer, client: Client) => Promise<T>) =>
    stage(status, () =>
      connect(run, 'fixture', (client) => work(recordWriter(client, run), client)),
    );
  const { workspace: w, customerId: c } = admin;
  const refreshCount = (write: Writer) =>
    write(
      async (tx) =>
        (
          await tx.query(
            'SELECT count(*)::int AS n FROM customer_data.refresh_marker WHERE workspace_id=$1 AND customer_id=$2',
            [w, c],
          )
        ).rows[0].n,
    );
  const cycles: string[] = [];
  const controls = new Map<number, Posture>();
  let removalCodes = 0,
    unsupportedPromotions = 0;
  async function prepare(
    write: Writer,
    n: number,
    pair: Pair,
    others: Pair[],
    track: Track,
    target: number,
  ) {
    await write((tx) => qualify(tx, admin, pair, codesFor(track)));
    const reviewer = await reviewerFor(write, admin, pair, track);
    const logs: Log[] = [];
    const expiry =
      n === 4
        ? (
            await write((tx) => tx.query("SELECT clock_timestamp()+interval '2 seconds' AS until"))
          ).rows[0].until.toISOString()
        : null;
    for (let i = 0; i < (target === 7 ? 4 : others.length + 1); i++)
      logs.push(
        await proofLog(
          write,
          admin,
          pair,
          `journey-${n}-${i}`,
          expiry,
          target >= 6 ? (cycles[i] ?? null) : null,
        ),
      );
    if (n === 2) cycles.push(...logs.map((log) => log.accepted.revision));
    const input = assessmentFixture(pair, others, track, logs, target, pair.operator);
    return { input, reviewer, logs, expiry };
  }
  const blockers = [
    'S1.use',
    'S2.denial',
    'S3.independent',
    'S4.fault',
    'S5.feedback',
    'S6.reconcile',
    'S7.portfolio',
  ];
  const { before, denied, heads, narrow, projection } = await fixture(81, async (write) => {
    const before = await refreshCount(write);
    await write(async (tx) => {
      await tx.query('SELECT customer_data.install_rubric($1,$2,$3,$4,$5,$6)', [
        w,
        admin.actor,
        rubricId,
        journeySource,
        ruleDigest,
        JSON.stringify(requirements),
      ]);
    });
    const initial = await prepare(write, 1, f.procurement, [], 'business', 2);
    await measureDenials(write, admin, f, initial.input, initial.reviewer);
    const denied = await assessmentDenials(run, write, admin, f, initial.input, initial.reviewer);
    const issuer = await reviewerFor(write, admin, f.procurement, 'business');
    const race = await issueRace(run, admin, f.procurement, issuer, initial.input, false);
    const heads = {
      sessions: race.sessions,
      issued: Number(race.outcome === 'created'),
      stale: Number(race.waiter === 'stale'),
    };
    const narrow = await requirePosture(run, 1);
    const projection = projectControls(narrow);
    return { before, denied, heads, narrow, projection };
  });
  async function issue(
    write: Writer,
    n: number,
    pair: Pair,
    others: Pair[] = [],
    creation: AssessmentInput['creation'] = null,
  ) {
    const target =
      n >= 15 && n <= 21
        ? n - 14
        : (({ 2: 5, 3: 7, 11: 2, 12: 3, 13: 4, 14: 6 } as Record<number, number>)[n] ?? 1);
    const data = await prepare(
      write,
      n,
      pair,
      others,
      creation ? 'business' : 'engineering',
      target,
    );
    const input = { ...data.input, creation };
    if (n === 6) {
      // Link an open gap with no direct passages. Its numbers depend only on the measure.
      const gap = input.findings.find((x) => x.code === 'S2.monitor');
      ensure(gap && !gap.passages.length);
      const measure = await recordFixture(write, admin).commit(writeRecord, randomUUID(), {
        ...f.measureBody,
        scopeRevisionId: pair.scopeRevisionId,
        definition: 'Elapsed per recovery',
        points: f.measureBody.points.map((point) => ({
          ...point,
          evidenceRevisionId: data.logs[0].accepted.revision,
          locator: data.logs[0].report.locator,
        })),
      });
      gap.measureId = measure.revision;
      gap.measurementGap = null;
    }
    if (n >= 15) {
      for (const finding of input.findings)
        if (n === 22 || finding.code === blockers[n - 15]) {
          finding.result = 'unknown';
          finding.passages = [];
          finding.rationale = 'Proof not demonstrated';
        }
    } else if ([2, 3, 5, 11, 12, 13, 14].includes(n)) {
      // Reject each incomplete pass on the real locked issue path, before the valid command on the same head.
      for (const rule of requirements.filter((r) => r.stage === target)) {
        for (const component of rule.components) {
          const reduced = structuredClone(input);
          const finding = reduced.findings.find((f) => f.code === rule.code);
          ensure(finding);
          for (const x of finding.passages) {
            for (const b of x.bindings) b.components = b.components.filter((k) => k !== component);
            x.bindings = x.bindings.filter((b) => b.components.length > 0);
          }
          const result = await submitIssue(write, data.reviewer, n, reduced);
          unsupportedPromotions += Number(result === 'created');
          ensure(result === 'unavailable');
        }
        removalCodes++;
      }
      if (target === 5) {
        const low = structuredClone(input);
        low.target = 1;
        const score = low.dimensions.find((d) => d.dimension === 'C');
        ensure(score);
        Object.assign(score, { score: null, basis: 'inapplicable' });
        ensure((await submitIssue(write, data.reviewer, n, low)) === 'unavailable');
      }
      if (target === 6) {
        const unrelated = structuredClone(input);
        const improvement = unrelated.findings.find((f) => f.code === 'S6.improvement');
        ensure(improvement);
        improvement.passages[0].bindings[0].instance = cycles[1];
        ensure((await submitIssue(write, data.reviewer, n, unrelated)) === 'unavailable');
        ensure(
          (await submitIssue(write, data.reviewer, n, { ...input, creation: null })) ===
            'unavailable',
        );
      }
    }
    const status = await submitIssue(write, data.reviewer, n, input);
    ensure(status === 'created');
    const original = await requirePosture(run, n);
    ensure(!original.needsReview);
    if (n < 15) ensure(original.verifiedStage === target);
    controls.set(n, original);
    return { original, log: data.logs[0], expiry: data.expiry };
  }
  const common = [f.engineering, f.procurement];
  const group = (n: number, creation: AssessmentInput['creation'] = null) =>
    fixture(90 + n, async (write) =>
      issue(write, n, await issueScope(write, admin, common, n), [f.procurement], creation),
    );
  const engineering = await group(2);
  const link = { revisionId: engineering.original.approvedRevision, generation: 1 };
  const portfolio = await group(3, link);
  // These controls have separate scopes, connections and proof keys. Keep
  // both reference assessments above and the time-sensitive drills below
  // outside the pairs, and wait for both sessions to close on failure.
  for (let first = 11; first <= 22; first += 2) {
    const pair = await Promise.allSettled(
      [first, first + 1].map((n) => group(n, [14, 20, 21].includes(n) ? link : null)),
    );
    for (const result of pair) if (result.status === 'rejected') throw result.reason;
  }
  // Read the paired controls before conflict and expiry drills invalidate their sources.
  await stage(116, async () => {
    const { profile, conversation } = customerCallers(run, admin);
    const period = { from: '2026-01-01T00:00:00Z', to: '2026-04-01T00:00:00Z' };
    const pairs = [
      [22, 1, null, 1],
      [15, 1, null, 1],
      [16, 11, 1, 2],
      [17, 12, 2, 3],
      [18, 13, 3, 4],
      [19, 2, 4, 5],
      [20, 14, 3, 6],
      [21, 3, 6, 7],
    ] as const;
    const profileStages: (number | null)[][] = [];
    const conversationStages: (number | null)[][] = [];
    for (const [negative, positive, prior, next] of pairs) {
      const cards: (number | null)[] = [];
      const answers: (number | null)[] = [];
      for (const [n, expected] of [
        [negative, prior],
        [positive, next],
      ] as const) {
        // The Procurement assessment independently proves first value.
        const current = n === 1 ? narrow : controls.get(n);
        ensure(current);
        const subject = {
          customerId: c,
          scope: { id: current.scopeId, revisionId: current.scopeRevisionId },
          track: current.track,
        };
        const fields = { subjects: [subject], period, mode: 'current', audience: 'internal' };
        const project = (row: CustomerResult) =>
          projectProfile(
            row,
            { ...subject, label: 'Control', customer: 'Alder' },
            'internal',
            period,
          );
        const [detail, brief] = await Promise.allSettled([
          profile('readPosture', { ...fields, projection: 'detail' }),
          conversation({
            intent: 'readPosture',
            slots: Object.entries({ ...fields, projection: 'brief' }),
          }),
        ]);
        if (detail.status === 'rejected') throw detail.reason;
        if (brief.status === 'rejected') throw brief.reason;
        const card = project(detail.value);
        const answer = project(brief.value);
        ensure(
          matchingEvidence(card, answer) &&
            'profile' in card &&
            card.profile?.stage === expected &&
            card.profile.revision === current.approvedRevision,
        );
        ensure('profile' in answer && answer.profile);
        cards.push(card.profile.stage);
        answers.push(answer.profile.stage);
      }
      // M01 goes from legacy to live. M02–08 remove a component
      // from the positive control and observe the resulting stage.
      profileStages.push(negative === 22 ? cards : cards.reverse());
      conversationStages.push(negative === 22 ? answers : answers.reverse());
    }
    verifyMaturity(profileStages, conversationStages);
  });
  return fixture(83, async (write, client) => {
    const fx = recordFixture(write, admin);
    const conflict = await stage(82, () =>
      conflictChecks(run, write, admin, engineering.log, engineering.original),
    );
    const { linked, ...checks } = conflict;
    const linkedPrerequisite = Number(
      portfolio.original.verifiedStage === 7 &&
        linked.verifiedStage === 3 &&
        linked.firstUnmet === 'S5.loop' &&
        linked.needsReview &&
        linked.dimensions.C.basis === 'unknown',
    );
    const single = (n: number) => issueScope(write, admin, [f.engineering], n);
    const timed = await issue(write, 4, await single(4));
    ensure(timed.expiry);
    await expiryBarrier(client, timed.expiry);
    const expired = invalidatedClaim(await requirePosture(run, 4), 'expired');
    async function remove(n: number, action: 'withdraw' | 'dispute') {
      const { original, log } = await issue(write, n, await single(n));
      const asOf = (
        await client.query('SELECT clock_timestamp() AS now')
      ).rows[0].now.toISOString();
      await fx.commit(
        decideEvidence,
        log.target,
        { ...log.decision, action, basis: null, generation: log.accepted.generation },
        log.accepted.revision,
      );
      const current = await requirePosture(run, n);
      return { original, current, asOf };
    }
    const disputed = invalidatedClaim((await remove(5, 'dispute')).current, 'disputed');
    const removed = await remove(6, 'withdraw');
    const withdrawn = invalidatedClaim(removed.current, 'withdrawn');
    const past = await requirePosture(run, 6, removed.asOf);
    const monitored = (p: Posture) => p.gaps.find((g) => g.code === 'S2.monitor');
    const live = monitored(removed.original);
    ensure(live?.baseline === '2' && live.target === '1' && live.measurementGap === null);
    for (const view of [removed.current, past]) {
      const gap = monitored(view);
      ensure(
        gap?.baseline === null &&
          gap.target === null &&
          gap.measurementGap === 'Fresh proof required',
      );
    }
    const history = {
      originalDecision: Number(
        past.historical &&
          past.approvedRevision === removed.original.approvedRevision &&
          past.verifiedStage === 1 &&
          past.decidedAt === removed.original.decidedAt &&
          isDeepStrictEqual(past.period, removed.original.period),
      ),
      originalRules: Number(
        past.rubric.version === 1 &&
          past.rubric.id === rubricId &&
          past.rubric.digest === ruleDigest,
      ),
      accessDenied: Number((await posture(run, 6, removed.asOf, true)) === null),
      removedDetails: past.findings.flatMap((x) => x.citations).length,
    };
    const riskPair = await single(7);
    await issue(write, 7, riskPair);
    await fx.commit(
      writeRecord,
      riskPair.scopeId,
      scopeBody([f.engineering], 'high'),
      riskPair.scopeRevisionId,
    );
    const risk = invalidatedClaim(await requirePosture(run, 7), 'unknown');
    const m = await mutablePair(write, admin, f.owner);
    async function replace(n: number) {
      await issue(write, n, await issueScope(write, admin, [m.member], n));
      if (n === 10)
        await fx.commit(
          writeRecord,
          m.member.teamId,
          { ...m.team, accountableOwnerId: f.successor },
          m.member.teamRevisionId,
        );
      else {
        if (n === 8) m.workload.purpose = 'Route and reconcile';
        else m.workload.architectureRevision = randomUUID();
        const result = await fx.commit(
          writeRecord,
          m.member.workloadId,
          m.workload,
          m.member.workloadRevisionId,
        );
        m.member.workload = m.member.workloadRevisionId = result.revision;
      }
      return invalidatedClaim(await requirePosture(run, n), 'unknown');
    }
    const workload = await replace(8),
      architecture = await replace(9),
      team = await replace(10);
    const retained = await requirePosture(run, 1);
    const narrowerRetained = Number(
      !retained.needsReview &&
        retained.verifiedStage === 1 &&
        retained.approvedRevision === narrow.approvedRevision &&
        isDeepStrictEqual(retained.findings, narrow.findings),
    );
    const invalidated = {
      refreshes: (await refreshCount(write)) - before,
      expired,
      disputed,
      withdrawn,
      team,
      workload,
      architecture,
      risk,
      linkedPrerequisite,
      ...checks,
      narrowerRetained,
    };
    const prior = [null, 1, 2, 3, 4, 3, 6];
    const journey = {
      ...journeyVariations(),
      legacyNoStage: Number(
        controls.get(22)?.verifiedStage === null && controls.get(22)?.firstUnmet === 'S1.owner',
      ),
      positives: [5, 11, 12, 13, 2, 14, 3].filter(
        (n, i) => controls.get(n)?.verifiedStage === i + 1,
      ).length,
      negatives: blockers.filter(
        (code, i) =>
          controls.get(15 + i)?.firstUnmet === code &&
          controls.get(15 + i)?.verifiedStage === prior[i],
      ).length,
      removalCodes,
      unsupportedPromotions,
      demonstratedEntry: Number(portfolio.original.verifiedStage === 7),
      separateTracks: Number(
        engineering.original.track === 'engineering' &&
          controls.get(14)?.track === 'business' &&
          controls.get(14)?.verifiedStage === 6,
      ),
      accountStages: Array.from(controls.values()).filter((p) => 'customerStage' in p).length,
    };
    return { journey, projection, denied, heads, invalidated, history };
  });
}

async function conflictChecks(
  run: DataRun,
  write: Writer,
  admin: Issuer,
  log: Log,
  original: Posture,
) {
  const { target, report, accepted, decision } = log;
  const draft = {
    assessmentRevision: original.approvedRevision,
    scopeRevision: original.scopeRevisionId,
    code: 'S1.owner',
    proof: {
      revisionId: accepted.revision,
      generation: accepted.generation,
      locator: report.locator,
    },
  };
  ensure(draftStatus(draft, original) === 'pending');
  const sent: string[] = [];
  await ingestEvidence(
    write,
    admin,
    { customerId: admin.customerId, targetId: target, key: randomUUID(), expectedHead: null },
    { ...report, excerpt: 'Contradictory ownership report' },
    (r) => {
      sent.push(r);
    },
  );
  ensure(isDeepStrictEqual(sent, ['reconciliation_required']));
  const first = await requirePosture(run, 2),
    linked = await requirePosture(run, 3);
  const fx = recordFixture(write, admin);
  const replacement = await fx.admit(
    target,
    { ...report, externalRevision: '2', excerpt: 'Replacement ownership report' },
    accepted.revision,
  );
  const admitted = await requirePosture(run, 2);
  const conflictId = await write(
    async (tx) =>
      (
        await tx.query(
          `SELECT id FROM customer_data.source_conflict WHERE (workspace_id,customer_id,evidence_id,original_revision_id,state)=($1,$2,$3,$4,'open')`,
          [admin.workspace, admin.customerId, target, accepted.revision],
        )
      ).rows[0].id,
  );
  await fx.commit(
    decideEvidence,
    target,
    {
      ...decision,
      action: 'resolve',
      basis: null,
      generation: replacement.accepted.generation,
      reason: 'Replaced after comparison',
      conflictId,
      replacementRevisionId: replacement.accepted.revision,
    },
    replacement.accepted.revision,
  );
  const resolved = await requirePosture(run, 2);
  return {
    linked,
    conflict: invalidatedClaim(first, 'disputed'),
    afterAdmission: invalidatedClaim(admitted, 'disputed'),
    afterResolution: invalidatedClaim(resolved, 'disputed'),
    draftsFlagged: Number(
      [first, admitted, resolved].every((p) => draftStatus(draft, p) === 'needs-review'),
    ),
  };
}

/** Both adapters use service-only transactions. Fixture authority is reserved for the independent revocation barrier. */
export function customerCallers(
  run: DataRun,
  a: Issuer | Reviewer,
  hold?: { payloads: number; revoke?: boolean; status?: string; loseAck?: boolean },
  fixture?: { engineering?: PortfolioScope['pair']; procurement: PortfolioScope['pair'] },
  engagement?: readonly string[],
  transferred?: Parameters<typeof deliveryReader>[6],
  transferProof?: Parameters<typeof deliveryReader>[7],
) {
  const handle = Object.freeze({});
  const executed = new WeakSet<object>();
  const payload = () => {
    if (hold) hold.payloads++;
  };
  const store = (destination: 'profile' | 'conversation'): CustomerStore => ({
    async locked(session, q, work) {
      if (session !== handle || !a.active || a.policy !== 1 || Date.now() >= a.expires)
        return work(null);
      const subjects = (
        q.action === 'readPosture'
          ? q.subjects
          : q.action === 'readReceipt'
            ? [{ customerId: q.customerId }]
            : [q.subject]
      ) as CallerSubject[];
      const { workspace, actor, principal, access, policy, customerId } = a;
      if (subjects.some((s) => s.customerId !== customerId)) return work(null);
      const delivery = q.action === 'readPosture' && q.audience === 'delivery';
      if (
        delivery &&
        subjects.some((s) => {
          const pair = s.track === 'engineering' ? fixture?.engineering : fixture?.procurement;
          return (
            !pair || pair.scopeId !== s.scope.id || pair.scopeRevisionId !== s.scope.revisionId
          );
        })
      )
        return work(null);
      const audience = delivery ? 'delivery' : 'internal';
      const identity: Identity = {
        workspace,
        actor,
        principal,
        access,
        policy,
        destination,
        customers: [customerId],
        allowedAudience: audience,
      };
      async function stamp(client: Client) {
        await setAccountContext(client, identity, audience);
        const { rows } = await client.query<AccountAccess>(
          'SELECT * FROM customer_data.account_bindings(ARRAY[$1::uuid],NULL)',
          [customerId],
        );
        if (rows.length !== 1) return null;
        const targets: string[] = [];
        if (q.action === 'readPosture')
          for (const s of subjects) {
            const target = await client.query(
              'SELECT customer_data.caller_target($1,$2,$3,$4) AS id',
              [customerId, s.scope.id, s.scope.revisionId, s.track],
            );
            if (target.rowCount !== 1) return null;
            targets.push(target.rows[0].id);
          }
        const state = await client.query('SELECT * FROM customer_data.caller_state($1)', [
          customerId,
        ]);
        if (state.rowCount !== 1) return null;
        const expires = Math.floor(
          Math.min(a.expires, rows[0].until ?? Infinity, state.rows[0].expiry ?? Infinity),
        );
        const dependency = sha(JSON.stringify([rows, state.rows, targets]));
        return {
          targets,
          binding: {
            workspace,
            actor,
            principal,
            access,
            policy,
            destination,
            dependency,
            expires,
          },
        };
      }
      // Hold all live locks through synchronous release. Do not carry a customer read
      // lock across a command: the command locks grants and its operation key first.
      if (executed.has(q))
        return connect(run, 'service', (client) =>
          transaction(client, run, 'service', async () => {
            const current = await stamp(client);
            return work(
              current && {
                binding: current.binding,
                async execute() {
                  throw Error('release only');
                },
              },
            );
          }),
        );
      const initial = await connect(run, 'service', (client) =>
        transaction(client, run, 'service', () => stamp(client)),
      );
      if (!initial) return work(null);
      let dependency = initial.binding.dependency;
      const write: Writer = async (fn, guard) => {
        const value = await connect(run, 'service', (client) =>
          transaction(
            client,
            run,
            'service',
            async () => {
              await setAccountContext(client, identity, audience);
              payload();
              const result = await fn(client);
              const post = await stamp(client);
              ensure(post);
              dependency = post.binding.dependency;
              return result;
            },
            guard,
          ),
        );
        // Simulate transport loss only after the real COMMIT, with the session closed.
        if (hold?.loseAck) {
          hold.loseAck = false;
          throw Error('unacknowledged commit');
        }
        return value;
      };
      async function execute(): Promise<CustomerResult> {
        if (q.action === 'readPosture')
          return connect(run, 'service', async (reader) => {
            const records = recordReader(reader, run, 0, delivery ? subjects : undefined, payload);
            const result = await readPosture(q, identity, records.store, write, initialTargets);
            const post = await transaction(reader, run, 'service', () => stamp(reader));
            ensure(post);
            dependency = post.binding.dependency;
            return result;
          });
        if (q.action === 'readReviewBasis') return readReviewBasis(write, a, q);
        if (q.action === 'reviewRequirement')
          return 'grants' in a ? reviewRequirement(write, a, q) : { status: 'unavailable' };
        if (q.action === 'readReceipt') {
          if (!a.history) return { status: 'unavailable' };
          return write(async (client) => {
            const { rows } = await client.query(
              'SELECT customer_data.caller_receipt($1,$2,$3,$4) AS receipt',
              [customerId, q.key, q.operation, q.targetId],
            );
            return rows.length === 1
              ? { status: 'committed', receipt: rows[0].receipt }
              : { status: 'unavailable' };
          });
        }
        return submitProposal(write, a, q);
      }
      const initialTargets = initial.targets;
      return work({
        binding: initial.binding,
        async execute() {
          const result = await execute();
          executed.add(q);
          if (hold?.revoke) {
            hold.status = result.status;
            ensure((await membershipState(run, a, false)) === access + 1);
          }
          return { result, dependency };
        },
      });
    },
  });
  const profile = store('profile');
  return {
    ...controlledCallers(profile, store('conversation'), handle),
    views(scopes: Access['subjects'], audience: Access['audience']) {
      const { workspace, principal, actor, policy, access, expires } = a;
      const deliveryScope = transferProof ? fixture?.engineering : fixture?.procurement;
      return viewStore(
        handle,
        { workspace, principal, actor, policy, access, expires, audience, subjects: scopes },
        profile,
        store('conversation'),
        async (q, send) => {
          // List only prebound scopes, under the same lock as final customer release.
          executed.add(q);
          await profile.locked(handle, q, async (frame) => {
            if (frame && Date.now() < frame.binding.expires) send();
          });
        },
        sessionFor(run),
        engagement && deliveryScope
          ? deliveryReader(
              engagement,
              deliveryScope.workloadId,
              deliveryScope.scopeId,
              a,
              audience,
              (destination) => (work, guard) =>
                serviceCall(run, (write) =>
                  write(async (client) => {
                    await setAccountContext(
                      client,
                      {
                        workspace,
                        actor,
                        principal,
                        access,
                        policy,
                        destination,
                        customers: [a.customerId],
                        allowedAudience: audience,
                      },
                      audience,
                    );
                    return work(client);
                  }, guard),
                ),
              transferred,
              transferProof,
            )
          : undefined,
      );
    },
  };
}

/** Frozen controlled-caller inputs: profile selection versus a parsed conversational turn. */
export function fallbackExample(f: Fixture, head: string, externalKey: string) {
  const pair = f.procurement;
  const subject = {
    customerId: tenants[0].alder,
    scope: { id: pair.scopeId, revisionId: pair.scopeRevisionId },
    track: 'business',
  };
  const {
    origin,
    recordType,
    externalKey: _sourceKey,
    externalRevision,
    ...observation
  } = reportFor(pair, externalKey, 'Manual case reconciled. Service restored.', '1', {
    kind: 'recovery',
    performerId: pair.operator,
    acceptanceTest: 'Reconcile a case and restore service',
    result: 'passed',
  });
  const report = {
    ...observation,
    additionalLocators: ['entry-2'],
    opposition: [
      {
        evidence: { id: f.opposing.target, revisionId: f.opposing.accepted.revision },
        generation: f.opposing.accepted.generation,
        locator: 'entry-1',
      },
    ],
  };
  return {
    subject,
    proposal: {
      version: 1,
      action: 'proposeEvidence',
      key: randomUUID(),
      expectedHead: null,
      subject,
      assessmentRevisionId: head,
      rubricId,
      requirementCode: 'S2.recovery',
      audience: 'delivery',
      source: { origin, recordType, externalKey, externalRevision },
      observation: report,
    },
  };
}
export async function comparePosture(run: DataRun, reader: Issuer, f: Fixture) {
  const { profile, conversation } = customerCallers(run, reader);
  const period = { from: '2026-01-01T00:00:00Z', to: '2026-04-01T00:00:00Z' };
  const engineering = await requirePosture(run, 11);
  const subjects = [f.procurement, engineering].map((pair, index) => ({
    customerId: reader.customerId,
    scope: { id: pair.scopeId, revisionId: pair.scopeRevisionId },
    track: index ? 'engineering' : 'business',
  }));
  const card = await profile('readPosture', {
    subjects,
    period,
    mode: 'current',
    audience: 'internal',
    projection: 'brief',
  });
  const answer = await conversation({
    intent: 'readPosture',
    slots: [
      ['projection', 'brief'],
      ['audience', 'internal'],
      ['period', { to: period.to, from: period.from }],
      ['mode', 'current'],
      ['subjects', subjects],
    ],
  });
  const stable = (result: CustomerResult) =>
    JSON.parse(JSON.stringify(result, (key, value) => (key === 'checkedAt' ? undefined : value)));
  ensure(card.status === 'complete' && isDeepStrictEqual(stable(card), stable(answer)));
  for (const result of [card, answer]) {
    const series = (
      result.items as {
        measures: { definition: string; comparisons: { status: string; delta?: string }[] }[];
      }[]
    )[0].measures;
    for (const [name, delta] of [
      ['Elapsed per approval', '-1'],
      ['Reviewer effort', '0'],
    ])
      ensure(
        series.some(
          (m) =>
            m.definition === name &&
            m.comparisons.some((c) => c.status === 'comparable' && c.delta === delta),
        ),
      );
  }
  return [card, answer];
}

const reviewKey = (n: number) => `00000000-0000-4000-8000-${String(9000 + n).padStart(12, '0')}`;
type ReviewRef = { id: string; revisionId: string };
type Draft = { proposal: ReviewRef; evidence: ReviewRef; receipt: { operationId: string } };
type Example = ReturnType<typeof fallbackExample>;
type BasisRequest = {
  version: number;
  action: string;
  proposal: ReviewRef;
  subject: Example['subject'];
  requirementCode: string;
};
type PassageInput = { evidence: ReviewRef; generation: number; locator: string };
const recovery = 'S2.recovery';
function referenceRequest(example: Example, draft: Draft): BasisRequest {
  return {
    version: 1,
    action: 'readReviewBasis',
    proposal: draft.proposal,
    subject: example.subject,
    requirementCode: recovery,
  };
}
function pending(result: CustomerResult) {
  ensure(result.status === 'pending' && result.proposal && result.evidence && result.receipt);
  return result as CustomerResult & Draft;
}
function reviewed(b: CustomerResult, request: BasisRequest, n: number) {
  ensure(
    b.status === 'complete' &&
      Array.isArray(b.supports) &&
      b.supports.length === 2 &&
      Array.isArray(b.contradicts) &&
      b.contradicts.length === 1,
  );
  return {
    ...request,
    action: 'reviewRequirement',
    key: reviewKey(n),
    expectedHead: b.assessmentRevisionId as string,
    rubricId,
    intakeStateId: b.intakeStateId as string,
    verdict: 'accept',
    rationale: 'Manual route reconciled',
    supports: (b.supports as PassageInput[]).map((x) => ({
      ...x,
      disposition: 'affirmed',
      explanation: '  Independently checked.  ',
    })),
    contradicts: (b.contradicts as PassageInput[]).map((x) => ({
      ...x,
      disposition: 'resolved',
      explanation: 'Subsequent exercise fixed this.',
    })),
  };
}
function correction(
  example: Example,
  draft: Draft,
  version: string,
  expectedHead: string | null = null,
) {
  const { rubricId: _id, requirementCode: _code, ...proposal } = example.proposal;
  return {
    ...proposal,
    action: 'editProposal',
    key: randomUUID(),
    proposal: draft.proposal,
    evidence: draft.evidence,
    source: { ...proposal.source, externalRevision: version },
    expectedHead,
  };
}
function fixtureCall<T>(run: DataRun, work: (write: Writer) => Promise<T>) {
  return connect(run, 'fixture', (client) => work(recordWriter(client, run)));
}
function serviceCall<T>(run: DataRun, work: (write: Writer) => Promise<T>) {
  return connect(run, 'service', (client) =>
    work((fn, guard) => transaction(client, run, 'service', () => fn(client), guard)),
  );
}
function consumerCall<T>(run: DataRun, work: (write: Writer) => Promise<T>) {
  return connect(run, 'consumer', (client) =>
    work((fn, guard) => transaction(client, run, 'consumer', () => fn(client), guard)),
  );
}
/** Hold the winning guarded write until PostgreSQL reports the second backend waiting for it. */
async function reviewRace<T, U>(
  run: DataRun,
  first: (write: Writer) => Promise<T>,
  second: (write: Writer) => Promise<U>,
  roles: ['fixture' | 'consumer' | 'service', 'fixture' | 'consumer' | 'service'] = [
    'service',
    'service',
  ],
) {
  return connect(run, roles[0], (a) =>
    connect(run, roles[1], async (b) => {
      const owner = await backend(a),
        waiter = await backend(b);
      ensure(owner !== waiter);
      let competing: Promise<U> | undefined,
        witnessed = false;
      const other: Writer = (fn, guard) => transaction(b, run, roles[1], () => fn(b), guard);
      const hold: Writer = (fn, guard) =>
        transaction(
          a,
          run,
          roles[0],
          async () => {
            const value = await fn(a);
            if (!competing) {
              competing = second(other);
              void competing.catch(() => {});
              const end = Date.now() + 1500;
              while (
                !(
                  await a.query('SELECT $1::int=ANY(pg_blocking_pids($2)) AS held', [owner, waiter])
                ).rows[0].held
              )
                ensure(Date.now() < end);
              witnessed = true;
            }
            return value;
          },
          guard,
        );
      let winner: T;
      try {
        winner = await first(hold);
      } finally {
        await competing;
      }
      ensure(witnessed && competing);
      return { winner, loser: await competing };
    }),
  );
}
async function admission(
  write: Writer,
  admin: Issuer,
  draft: Draft,
  intake: unknown,
  key: string,
  expectedHead: string | null = null,
) {
  const statuses: string[] = [];
  await admitProposal(
    write,
    admin,
    { key, customerId: admin.customerId, targetId: draft.evidence.id, expectedHead },
    draft.proposal,
    intake,
    'Verified intake scope and audience',
    (status) => {
      statuses.push(status);
    },
  );
  ensure(statuses.length === 1);
  return statuses[0];
}
function reviewFixture(run: DataRun, admin: Issuer, f: Fixture) {
  const t = tenants[0];
  const contributor = { ...admin, ...t.contributor, access: 1 };
  const grant = (write: Writer, withdraw: boolean, member = t.user.actor) =>
    write((client) => qualify(client, admin, f.procurement, [recovery], withdraw, member));
  const reviewer = () =>
    fixtureCall(run, (write) => reviewerFor(write, admin, f.procurement, 'business', t.user));
  const submit = (q: unknown) => serviceCall(run, (write) => submitProposal(write, contributor, q));
  const decide = (a: Reviewer, q: unknown) =>
    serviceCall(run, (write) => reviewRequirement(write, a, q));
  const basis = (a: Issuer | Reviewer, q: BasisRequest) =>
    serviceCall(run, (write) => readReviewBasis(write, a, q));
  async function create(name: string, expiresAt: string | null = null) {
    const head = (await requirePosture(run, 1)).approvedRevision;
    const example = fallbackExample(f, head, `fallback-${name}`);
    example.proposal.observation.expiresAt = expiresAt;
    if (name === 'main') {
      const lost = { payloads: 0, loseAck: true };
      const uncertain = await customerCallers(run, contributor, lost).profile(
        'proposeEvidence',
        example.proposal,
      );
      ensure(uncertain.status === 'incomplete' && !lost.loseAck);
    }
    const draft = pending(await submit(example.proposal));
    const request = referenceRequest(example, draft);
    const intake = (await basis(admin, request)).intake;
    ensure(intake);
    return { example, draft, request, intake };
  }
  async function start(name: string, n: number, expiresAt: string | null = null) {
    const data = await create(name, expiresAt);
    const key = randomUUID();
    const admit = () => fixtureCall(run, (w) => admission(w, admin, data.draft, data.intake, key));
    ensure((await admit()) === 'created' && (await admit()) === 'replayed');
    const actor = await reviewer();
    const command = reviewed(await basis(actor, data.request), data.request, n);
    return { ...data, actor, command };
  }
  return { contributor, grant, reviewer, submit, decide, basis, create, start };
}

type ReviewFixture = ReturnType<typeof reviewFixture>;
type Started = Awaited<ReturnType<ReviewFixture['start']>>;
const concealed = (r: CustomerResult) => isDeepStrictEqual(r, { status: 'unavailable' });
const rejectedReview = (r: CustomerResult) =>
  concealed(r) ||
  isDeepStrictEqual(r, { status: 'conflict', reason: 'review_required' }) ||
  isDeepStrictEqual(r, { status: 'conflict', reason: 'stale' });
async function draftRaces(run: DataRun, fx: ReviewFixture, admin: Issuer) {
  const { contributor, create, grant, reviewer } = fx;
  const q = await create('edits');
  const edit = correction(q.example, q.draft, '2');
  const next = correction(q.example, q.draft, '3');
  const both = await reviewRace(
    run,
    (w) => submitProposal(w, contributor, edit),
    (w) => submitProposal(w, contributor, { ...next, key: reviewKey(100) }),
  );
  const edited = pending(both.winner);
  ensure(rejectedReview(both.loser));
  const staleTip = await fx.basis(admin, q.request);
  ensure(concealed(staleTip));
  const editedRequest = referenceRequest(q.example, edited);
  const editedIntake = (await fx.basis(admin, editedRequest)).intake;
  ensure(editedIntake);
  const race = await reviewRace(
    run,
    (w) => submitProposal(w, contributor, correction(q.example, edited, '4')),
    (w) => admission(w, admin, edited, editedIntake, reviewKey(101)),
    ['service', 'fixture'],
  );
  pending(race.winner);
  ensure(['stale', 'unavailable'].includes(race.loser));
  const changed = await create('dependency');
  const mismatch = await reviewRace(
    run,
    (w) =>
      submitProposal(w, contributor, {
        ...changed.example.proposal,
        key: randomUUID(),
        observation: { ...changed.example.proposal.observation, excerpt: 'Competing account' },
      }),
    (w) => admission(w, admin, changed.draft, changed.intake, reviewKey(102)),
    ['service', 'fixture'],
  );
  ensure(mismatch.winner.status === 'reconciliation_required' && mismatch.loser === 'stale');
  const ready = await fx.start('edit-review', 103);
  const correctionInput = correction(
    ready.example,
    ready.draft,
    '2',
    ready.draft.evidence.revisionId,
  );
  const correctionRace = await reviewRace(
    run,
    (w) => submitProposal(w, contributor, correctionInput),
    (w) => reviewRequirement(w, ready.actor, ready.command),
  );
  pending(correctionRace.winner);
  ensure(rejectedReview(correctionRace.loser));
  const revoked = await fx.start('revoke', 104);
  const denied = await reviewRace(
    run,
    (w) => grant(w, true),
    (w) => reviewRequirement(w, revoked.actor, revoked.command),
    ['fixture', 'service'],
  );
  ensure(concealed(denied.loser));
  await fixtureCall(run, (w) => grant(w, false));
  ensure(concealed(await fx.decide(revoked.actor, revoked.command)));
  const fresh = await reviewer();
  ensure((await fx.basis(fresh, revoked.request)).status === 'complete');
  return {
    edit,
    ready,
    correctionInput,
    revoked,
    races: {
      twoEdits: Number(both.winner.status === 'pending'),
      intakeEdit: Number(race.loser !== 'created'),
      intakeDependency: Number(mismatch.loser === 'stale'),
      editReview: Number(rejectedReview(correctionRace.loser)),
      reviewerRevoked: Number(concealed(denied.loser)),
    },
  };
}
async function deniedReviews(run: DataRun, fx: ReviewFixture, data: Started) {
  const { command, actor } = data;
  const { supports, contradicts } = command;
  const attempt = (patch: object, n: number) =>
    fx.decide(actor, { ...command, key: reviewKey(n), ...patch });
  const invalid = async (patch: object) =>
    Number(isDeepStrictEqual(await attempt(patch, 108), { status: 'invalid' }));
  const omit = await attempt({ supports: supports.slice(1) }, 109);
  const stale = await attempt({ expectedHead: randomUUID() }, 110);
  const mixed = await attempt(
    { subject: { ...command.subject, scope: { ...command.subject.scope, id: randomUUID() } } },
    111,
  );
  const changed = await attempt(
    { supports: supports.map((p) => ({ ...p, generation: p.generation + 1 })) },
    112,
  );
  const missing = await attempt({ intakeStateId: randomUUID() }, 113);
  await fixtureCall(run, (w) => fx.grant(w, false, fx.contributor.actor));
  const self = await fixtureCall(run, (w) =>
    reviewerFor(
      w,
      fx.contributor,
      { scopeId: command.subject.scope.id },
      'business',
      tenants[0].contributor,
    ),
  );
  const denied = await fx.decide(self, { ...command, key: reviewKey(114) });
  ensure([omit, stale, mixed, changed, missing, denied].every(rejectedReview));
  return {
    selfReview: Number(concealed(denied)),
    missingIntake: Number(rejectedReview(missing)),
    staleTip: Number(
      concealed(
        await fx.basis(actor, {
          ...data.request,
          proposal: { ...data.request.proposal, revisionId: randomUUID() },
        }),
      ),
    ),
    staleHead: Number(stale.reason === 'stale'),
    scopeChanged: Number(concealed(mixed)),
    evidenceChanged: Number(changed.reason === 'review_required'),
    omittedPassage: Number(omit.reason === 'review_required'),
    duplicatePassage: await invalid({ supports: [...supports, supports[0]] }),
    blankExplanation: await invalid({ supports: [{ ...supports[0], explanation: '  ' }] }),
    invalidDisposition: await invalid({ supports: [{ ...supports[0], disposition: 'resolved' }] }),
    unresolved: await invalid({ contradicts: [{ ...contradicts[0], disposition: 'unresolved' }] }),
    sensitiveErrors: [omit, stale, mixed, changed, missing, denied].filter(
      (r) => !rejectedReview(r),
    ).length,
  };
}
/** A new connection gets only a recipient and deadline. Keep the stale handle
 * outside discovery to prove its token is unusable at every subsequent step. */
async function resumeDraft(
  run: DataRun,
  observe: Writer,
  stale: Lease,
  expected: 'settle' | 'retry' | 'suppress',
) {
  const read = () =>
    observe(async (client) => {
      const { rows } = await client.query(
        `SELECT d.destination_key AS key,d.attempt,d.state,
      (extract(epoch FROM d.dispatch_until)*1000)::float8 AS until,
      (extract(epoch FROM d.lease_until)*1000)::float8 AS leased,
      EXISTS (SELECT FROM customer_data.sink_receipt s WHERE (s.workspace_id,s.customer_id,s.event_id,s.recipient,s.destination_key)=
        (d.workspace_id,d.customer_id,d.event_id,d.recipient,d.destination_key)) AS sent
      FROM customer_data.delivery d WHERE d.run_id=customer_data.current_run()
        AND (d.workspace_id,d.customer_id,d.event_id,d.recipient)=($1,$2,$3,'draft-refresh')`,
        [stale.event.workspaceId, stale.event.customerId, stale.event.eventId],
      );
      ensure(rows.length === 1);
      return rows[0];
    });
  const before = await read();
  ensure(
    before.key &&
      before.state === 'uncertain' &&
      before.attempt === 1 &&
      before.sent === (expected === 'settle'),
  );
  await observe((client) => expiryBarrier(client, new Date(stale.until).toISOString()));
  const staleStep = (action: 'send' | 'reconcile') =>
    consumerCall(run, (w) => destinationStep(w, stale, action));
  ensure((await staleStep('reconcile')) === 'fenced');
  return consumerCall(run, async (writer) => {
    const deadline = Math.min(run.expires, Date.now() + 7500);
    const discover = () => recoverUncertain(writer, 'draft-refresh', deadline, 1);
    const batch = await discover();
    ensure(batch.length === 1);
    const current = batch[0];
    ensure(
      current.lease !== stale.lease &&
        isDeepStrictEqual(current.event, stale.event) &&
        current.until <= deadline,
    );
    ensure((await discover()).length === 0);
    ensure((await staleStep('send')) === 'fenced');
    ensure((await destinationStep(writer, current, 'send')) === 'pause');
    ensure((await destinationStep(writer, current, 'unknown')) === 'pause');
    ensure((await deliverLocal(writer, current)) === 'fenced');
    const held = await read();
    ensure(
      held.key === before.key &&
        held.attempt === before.attempt &&
        held.sent === before.sent &&
        held.state === 'uncertain',
    );
    ensure((await destinationStep(writer, current, 'reconcile')) === expected);
    if (expected === 'retry') {
      ensure((await staleStep('send')) === 'fenced');
      ensure((await destinationStep(writer, current, 'send')) === 'sent');
      ensure((await destinationStep(writer, current, 'reconcile')) === 'settle');
    }
    const settled = await read();
    ensure(settled.key === before.key && settled.attempt === (expected === 'retry' ? 2 : 1));
    ensure(
      settled.until <= deadline &&
        settled.leased <= deadline &&
        settled.sent === (expected !== 'suppress'),
    );
    return (
      (await deliverLocal(writer, current)) === (expected === 'suppress' ? 'suppressed' : 'applied')
    );
  });
}

async function reviewLeases(run: DataRun, draftWindow = 25000) {
  return consumerCall(run, async (consume) => {
    const leases: Lease[] = [];
    for (const recipient of ['posture-refresh', 'draft-refresh'] as const) {
      for (;;) {
        const window = recipient === 'draft-refresh' ? draftWindow : 25000;
        const batch = await leaseDue(
          consume,
          recipient,
          Math.min(run.expires, Date.now() + window),
        );
        if (!batch.length) break;
        for (const lease of batch) {
          if (lease.event.subjectKind === 'assessment') leases.push(lease);
          else ensure(['applied', 'suppressed'].includes(await deliverLocal(consume, lease)));
        }
      }
    }
    return leases;
  });
}
async function loss(run: DataRun, fx: ReviewFixture, between: boolean) {
  const d = await fx.start(between ? 'between' : 'before', between ? 3 : 2);
  let accepted: CustomerResult;
  if (between) accepted = await fx.decide(d.actor, d.command);
  else {
    const race = await reviewRace(
      run,
      (w) => reviewRequirement(w, d.actor, d.command),
      (w) => reviewRequirement(w, d.actor, { ...d.command, key: reviewKey(115) }),
    );
    ensure(race.loser.reason === 'stale');
    accepted = race.winner;
  }
  ensure(accepted.status === 'accepted');
  const leases = await reviewLeases(run);
  ensure(leases.length === 2);
  const [first, second] = leases;
  if (between) {
    const result = await reviewRace(
      run,
      (w) => deliverLocal(w, first),
      (w) => fx.grant(w, true),
      ['consumer', 'fixture'],
    );
    ensure(result.winner === 'applied');
  } else {
    const result = await reviewRace(
      run,
      (w) => fx.grant(w, true),
      (w) => deliverLocal(w, first),
      ['fixture', 'consumer'],
    );
    ensure(result.loser === 'suppressed');
  }
  ensure((await consumerCall(run, (w) => deliverLocal(w, second))) === 'suppressed');
  await fixtureCall(run, (w) => fx.grant(w, false));
  for (const lease of leases)
    ensure((await consumerCall(run, (w) => deliverLocal(w, lease))) === 'duplicate');
  const replay = await fx.decide(await fx.reviewer(), d.command);
  ensure(isDeepStrictEqual(replay, accepted));
  return {
    replay: Number(isDeepStrictEqual(replay, accepted)),
    witnessed: Number(leases[0].event.eventId === leases[1].event.eventId),
  };
}

function reproposal(draft: Draft, subject: Example['subject'], expectedHead: string) {
  return {
    version: 1,
    action: 'reproposeEvidence',
    key: randomUUID(),
    subject,
    expectedHead,
    priorProposal: draft.proposal,
    evidence: draft.evidence,
    rubricId,
    requirementCode: recovery,
    audience: 'delivery',
  };
}
const hasGap = (p: Posture) => p.gaps.some((g) => g.code === recovery);
function reviewItems(r: CustomerResult) {
  ensure(r.status === 'complete' && Array.isArray(r.items) && r.items.length === 2);
  return r.items as { assessment: Posture; operators: DatedRecord[]; uncertainty: string[] }[];
}
async function transitionSource(
  run: DataRun,
  admin: Issuer,
  d: Started,
  action: 'withdraw' | 'resolve',
  replacement: string | null = null,
) {
  const { id, revisionId } = d.draft.evidence;
  return fixtureCall(run, async (write) => {
    const row = await write(
      async (tx) =>
        (
          await tx.query(
            `SELECT e.generation,s.id FROM customer_data.evidence e LEFT JOIN customer_data.source_conflict s ON (s.workspace_id,s.customer_id,s.evidence_id,s.original_revision_id,s.state)=($1,$2,e.id,$4,'open') WHERE (e.workspace_id,e.customer_id,e.id)=($1,$2,$3)`,
            [admin.workspace, admin.customerId, id, revisionId],
          )
        ).rows[0],
    );
    const { contentDigest, scopeRevisionId, audience } = d.intake as Record<string, unknown>;
    return recordFixture(write, admin).commit(
      decideEvidence,
      id,
      {
        action,
        revisionId,
        scopeRevisionId,
        contentDigest,
        audience,
        generation: row.generation,
        reason: 'Independent source correction',
        basis: null,
        contradicts: null,
        conflictId: row.id,
        replacementRevisionId: replacement,
      },
      replacement ?? revisionId,
    );
  });
}
async function sourceDenials(run: DataRun, admin: Issuer, fx: ReviewFixture) {
  // Allow admission and basis retrieval to finish before the database-clock barrier.
  const until = new Date(Date.now() + 4500).toISOString();
  const timed = await fx.start('expires', 116, until);
  await connect(run, 'fixture', (client) => expiryBarrier(client, until));
  const expired = await fx.decide(timed.actor, timed.command);
  await settleRecords(run);
  const removed = await fx.start('withdraw', 117);
  const held = await consumerCall(run, async (w) =>
    leaseDue(w, 'posture-refresh', Math.min(run.expires, Date.now() + 25000)),
  );
  ensure(held.length === 2);
  await transitionSource(run, admin, removed, 'withdraw');
  const withdrawalReplay = await consumerCall(run, async (w) => {
    for (const lease of held) ensure((await deliverLocal(w, lease)) === 'suppressed');
    return Number((await deliverLocal(w, held[1])) === 'duplicate');
  });
  const withdrawn = await fx.decide(removed.actor, removed.command);
  return {
    withdrawalReplay,
    expired: Number(expired.reason === 'review_required'),
    withdrawn: Number(withdrawn.reason === 'review_required'),
  };
}
async function primaryReview(run: DataRun, fx: ReviewFixture, d: Started) {
  const { actor, command } = d;
  let auditRejected = false;
  const failed = await stage(124, () =>
    fixtureCall(run, (w) =>
      reviewRequirement(
        (fn, guard) =>
          w(async (tx) => {
            await tx.query("SET LOCAL turas.fail_audit='on'");
            try {
              return await fn(tx);
            } catch (error) {
              const fault = error as { code?: string; table?: string };
              auditRejected = fault.code === '23514' && fault.table === 'audit_event';
              throw error;
            }
          }, guard),
        actor,
        command,
      ),
    ),
  );
  const absent = await fixtureCall(run, (w) =>
    w(
      async (tx) =>
        (
          await tx.query('SELECT 1 FROM customer_data.operation WHERE workspace_id=$1 AND key=$2', [
            actor.workspace,
            command.key,
          ])
        ).rowCount === 0,
    ),
  );
  ensure(
    absent &&
      auditRejected &&
      failed.status === 'incomplete' &&
      (await requirePosture(run, 1)).approvedRevision === command.expectedHead,
  );
  const barrier = async (pid: number) => ensure(pid > 0);
  const ref = {
    chat: randomUUID(),
    turn: randomUUID(),
    capability: reviewerCapability(run),
    target: assessmentId(1),
  };
  const canonicalRequest = reviewIntent(actor, command, ref.target);
  ensure(canonicalRequest);
  const started = await serviceCall(run, (w) =>
    w((client) =>
      turnStore(client, ref.capability)(ref.chat, ref.turn, { action: 'start', canonicalRequest }),
    ),
  );
  ensure(started.outcome === 'started');
  const killed = await stage(125, () => interrupt(run, { kind: 'review', command, ref }, barrier));
  const recovered = await serviceCall(run, (w) =>
    inspectRecovery(w, ref, canonicalRequest, () =>
      customerCallers(run, actor).profile('readReceipt', {
        key: command.key,
        customerId: actor.customerId,
        targetId: ref.target,
        operation: 'reviewRequirement',
      }),
    ),
  );

  const lost = { payloads: 0, loseAck: true };
  ensure(
    (await customerCallers(run, actor, lost).profile('reviewRequirement', command)).status ===
      'incomplete' && !lost.loseAck,
  );
  const { profile, conversation } = customerCallers(run, actor);
  // Service callers can set custom GUCs, but they cannot activate the
  // fixture-only audit fault hook on the production commit path.
  const accepted = await serviceCall(run, (w) =>
    reviewRequirement(
      (fn, guard) =>
        w(async (tx) => {
          await tx.query("SET LOCAL turas.fail_audit='on'");
          return fn(tx);
        }, guard),
      actor,
      command,
    ),
  );
  ensure(
    accepted.status === 'accepted' &&
      accepted.decisionId &&
      accepted.receipt &&
      isDeepStrictEqual(accepted.receipt, recovered),
  );
  const replay = await conversation({
    intent: 'reviewRequirement',
    slots: Object.entries({ ...command, supports: command.supports.toReversed() }),
  });
  const receipt = {
    key: command.key,
    customerId: actor.customerId,
    targetId: assessmentId(1),
    operation: 'reviewRequirement',
  };
  const lookup = await profile('readReceipt', receipt);
  const changed = async (patch: object) =>
    Number(
      isDeepStrictEqual(await fx.decide(actor, { ...command, ...patch }), {
        status: 'conflict',
        reason: 'key_reuse',
      }),
    );
  const leases = await reviewLeases(run);
  ensure(leases.length === 2);
  const deaths = [];
  const duplicates = [];
  for (const lease of leases) {
    deaths.push(
      await stage(126, () =>
        interrupt(
          run,
          {
            kind: lease.recipient === 'posture-refresh' ? 'review-posture' : 'review-draft',
            lease,
          },
          barrier,
        ),
      ),
    );
    duplicates.push(await consumerCall(run, (w) => deliverLocal(w, lease)));
  }
  return {
    receipt,
    accepted,
    duplicate: Number(duplicates.every((x) => x === 'duplicate')),
    retry: {
      auditRollback: Number(absent),
      auditRetry: killed.committed,
      commandKilled: killed.killed,
      consumersKilled: deaths.reduce((n, d) => n + d.killed, 0),
      reaped: killed.reaped + deaths.reduce((n, d) => n + d.reaped, 0),
      reorderedReplay: Number(isDeepStrictEqual(accepted, replay)),
      originalDecision: Number(accepted.decisionId === replay.decisionId),
      originalReceipt: Number(
        lookup.status === 'committed' && isDeepStrictEqual(lookup.receipt, accepted.receipt),
      ),
      changedVerdict: await changed({ verdict: 'dispute' }),

      changedExplanation: await changed({
        supports: command.supports.map((p) => ({ ...p, explanation: 'Different explanation' })),
      }),
    },
  };
}

async function disputeAndRepair(run: DataRun, fx: ReviewFixture, admin: Issuer) {
  const d = await fx.start('dispute', 4);
  const waiting = await fx.create('intake-head');
  const { winner: disputed, loser } = await reviewRace(
    run,
    (w) =>
      reviewRequirement(w, d.actor, {
        ...d.command,
        verdict: 'dispute',
        contradicts: d.command.contradicts.map((p) => ({ ...p, disposition: 'unresolved' })),
      }),
    (w) => admission(w, admin, waiting.draft, waiting.intake, reviewKey(119)),
    ['service', 'fixture'],
  );
  ensure(loser === 'stale' && concealed(await fx.basis(admin, waiting.request)));
  const changedDisposition = await fx.decide(d.actor, { ...d.command, verdict: 'dispute' });
  const snapshot = await requirePosture(run, 1);
  ensure(disputed.status === 'disputed' && hasGap(snapshot));
  const again = reproposal(d.draft, d.example.subject, snapshot.approvedRevision);
  const next = pending(await fx.submit(again));
  ensure(
    isDeepStrictEqual(next.evidence, d.draft.evidence) && next.proposal.id !== d.draft.proposal.id,
  );
  const request = referenceRequest(d.example, next);
  const command = reviewed(await fx.basis(d.actor, request), request, 5);
  const accepted = await fx.decide(d.actor, command);
  ensure(accepted.status === 'accepted');
  const leases = await reviewLeases(run);
  ensure(leases.length === 4);
  const results = await consumerCall(run, async (w) => {
    const checks = [];
    for (const recipient of ['posture-refresh', 'draft-refresh']) {
      const [old, current] = leases
        .filter((l) => l.recipient === recipient)
        .sort((a, b) => a.event.position - b.event.position);
      ensure(
        old.event.type === 'requirement.disputed' &&
          current.event.position === old.event.position + 1,
      );
      const reverse = await deliverLocal(w, current);
      const pause = await deliverOrdered(w, current, []);
      const repaired = await deliverOrdered(w, current, [old]);
      ensure((await deliverLocal(w, old)) === 'duplicate');
      checks.push({ reverse, pause, repaired });
    }
    return checks;
  });
  return {
    again,
    changedDisposition: Number(changedDisposition.reason === 'key_reuse'),
    disputed: Number(snapshot.findings.some((f) => f.code === recovery && f.result === 'disputed')),
    reproposed: Number(command.intakeStateId === d.command.intakeStateId),
    reversed: Number(results.every((r) => r.reverse === 'repair')),
    missingPaused: Number(results.every((r) => r.pause === 'pause')),
    gapRepaired: Number(results.every((r) => r.repaired === 'applied')),
  };
}
async function restoreConflict(run: DataRun, fx: ReviewFixture, admin: Issuer, f: Fixture) {
  const d = await fx.start('conflict', 6);
  ensure((await fx.decide(d.actor, d.command)).status === 'accepted');
  const original = await requirePosture(run, 1);
  ensure(!hasGap(original));
  const working = {
    assessmentRevision: original.approvedRevision,
    scopeRevision: original.scopeRevisionId,
    code: recovery,
    proof: {
      ...d.command.supports[0].evidence,
      generation: d.command.supports[0].generation,
      locator: d.command.supports[0].locator,
    },
  };
  ensure(draftStatus(working, original) === 'pending');
  const leases = await reviewLeases(run, 2000);
  ensure(leases.length === 2);
  const unknownPaused = await consumerCall(run, async (w) => {
    ensure((await deliverLocal(w, leases[0])) === 'applied');
    ensure((await destinationStep(w, leases[1], 'prepare')) === 'prepared');
    return Number((await destinationStep(w, leases[1], 'unknown')) === 'pause');
  });
  const proposal = d.example.proposal;
  const competing = await fx.submit({
    ...proposal,
    key: randomUUID(),
    observation: { ...proposal.observation, excerpt: 'Competing recovery account' },
  });
  ensure(competing.status === 'reconciliation_required');
  const first = await comparePosture(run, d.actor, f);
  const withheld = first.map((r) => reviewItems(r)[0].assessment);
  ensure(await fixtureCall(run, (observe) => resumeDraft(run, observe, leases[1], 'suppress')));
  const previous = d.draft.evidence.revisionId;
  const replacement = pending(
    await fx.submit({
      ...proposal,
      key: randomUUID(),
      expectedHead: previous,
      assessmentRevisionId: original.approvedRevision,
      source: { ...proposal.source, externalRevision: '2' },
      observation: { ...proposal.observation, excerpt: 'Confirmed replacement log' },
    }),
  );
  const request = referenceRequest(d.example, replacement);
  const intake = (await fx.basis(admin, request)).intake;
  ensure(intake);
  ensure(
    (await fixtureCall(run, (w) =>
      admission(w, admin, replacement, intake, randomUUID(), previous),
    )) === 'created',
  );
  const admitted = await requirePosture(run, 1);
  ensure(concealed(await fx.basis(d.actor, request)));
  await transitionSource(run, admin, d, 'resolve', replacement.evidence.revisionId);
  const resolved = await requirePosture(run, 1);
  ensure(concealed(await fx.basis(d.actor, request)));
  const fresh = pending(
    await fx.submit(reproposal(replacement, d.example.subject, resolved.approvedRevision)),
  );
  const ref = referenceRequest(d.example, fresh);
  const cmd = reviewed(await fx.basis(d.actor, ref), ref, 7);
  const result = await fx.decide(d.actor, cmd);
  const restored = await requirePosture(run, 1);
  await settleRecords(run);
  return {
    unknownPaused,
    firstReadWithheld: withheld.filter(
      (p) =>
        p.needsReview &&
        hasGap(p) &&
        !p.findings.some((x) => x.citations.some((c) => c.revisionId === previous)),
    ).length,
    conflict: {
      blocked: Number(hasGap(withheld[0])),
      draftInvalidated: Number(draftStatus(working, withheld[0]) === 'needs-review'),
      afterResolutionBlocked: Number(hasGap(resolved)),
      afterAdmissionBlocked: Number(hasGap(admitted)),
      replacementReviewed: Number(
        result.status === 'accepted' &&
          cmd.supports.every((x) => x.evidence.revisionId === replacement.evidence.revisionId),
      ),
      restored: Number(!hasGap(restored) && !restored.needsReview),
    },
  };
}

async function membershipState(run: DataRun, who: Issuer, enabled: boolean) {
  return fixtureCall(run, (write) =>
    write(
      async (tx) =>
        (
          await tx.query('SELECT customer_data.issuer_state($1,$2,$3) AS version', [
            who.workspace,
            who.actor,
            enabled,
          ])
        ).rows[0].version as number,
    ),
  );
}

async function deliveryPosture(run: DataRun, admin: Issuer, f: Fixture) {
  const t = tenants[0];
  const partner = { ...admin, ...t.assigned, access: 10, change: false, history: false };
  const subjects = [f.engineering, f.procurement].map((p, i) => ({
    customerId: t.alder,
    scope: { id: p.scopeId, revisionId: p.scopeRevisionId },
    track: i ? 'business' : 'engineering',
  }));
  const fields = {
    subjects,
    period: { from: '2026-01-01T00:00:00Z', to: '2026-04-01T00:00:00Z' },
    mode: 'current',
    audience: 'delivery',
    projection: 'brief',
  };
  const calls = customerCallers(run, partner, undefined, f);
  await inspectViews(calls.views(viewScopes(partner, f), 'delivery'), true);
  const result = await calls.profile('readPosture', fields);
  ensure(
    result.status === 'complete' &&
      isDeepStrictEqual(
        result,
        await calls.conversation({ intent: 'readPosture', slots: Object.entries(fields) }),
      ),
  );
  ensure(
    isDeepStrictEqual(
      result,
      await customerCallers(run, admin, undefined, f).profile('readPosture', fields),
    ),
  );
  const items = result.items as {
    delivery: { status: string; proofNeeded: string; observedAt: string }[];
  }[];
  for (const [i, item] of items.entries()) {
    ensure(item.delivery.length === 1);
    const observedAt = item.delivery[0].observedAt;
    ensure(
      Date.parse(observedAt) === Date.parse('2026-02-02T12:00:00Z') &&
        isDeepStrictEqual(item, {
          subject: subjects[i],
          delivery: [
            {
              observedAt,
              status: i ? 'recovery-open' : 'recovery-closed',
              proofNeeded: i ? 'Manual fallback, reconciliation and restoration' : 'Rollback',
            },
          ],
        }),
    );
  }
  const denied = { payloads: 0 };
  for (const who of [
    { ...partner, ...t.unassigned, access: 2 },
    { ...partner, workspace: tenants[1].workspace },
  ]) {
    const unavailable = customerCallers(run, who, denied, f);
    await inspectDenied(unavailable.views(viewScopes(who, f), 'delivery'));
  }
  const limited = customerCallers(run, partner, denied, f);
  for (const request of [
    { ...fields, audience: 'internal' },
    { ...fields, subjects: [subjects[0], { ...subjects[1], customerId: t.birch }] },
  ]) {
    ensure(
      concealed(await limited.profile('readPosture', request)) &&
        concealed(
          await limited.conversation({ intent: 'readPosture', slots: Object.entries(request) }),
        ),
    );
  }
  ensure(denied.payloads === 0);
  const replay = await partnerReplay(limited.views(viewScopes(partner, f), 'delivery'));
  const allowedPayloads = denied.payloads;
  ensure(allowedPayloads > 0);
  const hold = { payloads: 0, revoke: true, status: '' };
  const held = customerCallers(run, partner, hold, f);
  ensure(concealed(await held.profile('readPosture', fields)) && hold.status === 'complete');
  const before = hold.payloads;
  ensure(
    before > 0 &&
      concealed(
        await held.conversation({ intent: 'readPosture', slots: Object.entries(fields) }),
      ) &&
      hold.payloads === before,
  );
  await replay();
  ensure(denied.payloads === allowedPayloads);
  const access = await membershipState(run, partner, true);
  ensure(access === partner.access + 2 && concealed(await calls.profile('readPosture', fields)));
}

async function heldResponses(
  run: DataRun,
  fx: ReviewFixture,
  main: Started,
  edit: object,
  again: object,
  receipt: object,
) {
  const actor = await fx.reviewer();
  const current = await fx.start('held', 118);
  const fields = {
    subjects: [main.example.subject],
    period: { from: '2026-01-01T00:00:00Z', to: '2026-04-01T00:00:00Z' },
    mode: 'current',
    audience: 'internal',
    projection: 'detail',
  };
  const cases: [
    Issuer,
    keyof ReturnType<typeof import('../../src/server/data-customer.ts').customerService>,
    object,
    string,
  ][] = [
    [actor, 'readPosture', fields, 'complete'],
    [fx.contributor, 'proposeEvidence', main.example.proposal, 'pending'],
    [fx.contributor, 'editProposal', edit, 'pending'],
    [fx.contributor, 'reproposeEvidence', again, 'pending'],
    [actor, 'readReviewBasis', current.request, 'complete'],
    [actor, 'reviewRequirement', main.command, 'accepted'],
    [actor, 'readReceipt', receipt, 'committed'],
  ];
  let heldDenied = 0,
    staleReleases = 0,
    protectedFetchesAfterLoss = 0;
  let reviewer = actor,
    contributor = fx.contributor;
  for (const [original, action, input, status] of cases) {
    const who = original === actor ? reviewer : contributor;
    const hold = { payloads: 0, revoke: true, status: '' };
    const { profile } = customerCallers(run, who, hold);
    const first = await profile(action, { ...input });
    ensure(hold.status === status && hold.payloads > 0);
    const before = hold.payloads;
    heldDenied += Number(concealed(first));
    const second = await profile(action, { ...input });
    staleReleases += Number(!concealed(second));
    protectedFetchesAfterLoss += hold.payloads - before;
    const access = await membershipState(run, who, true);
    ensure(
      access === who.access + 2 &&
        concealed(await profile(action, { ...input })) &&
        hold.payloads === before,
    );
    if (original === actor) reviewer = { ...reviewer, access };
    else contributor = { ...contributor, access };
  }
  const stranger = customerCallers(run, contributor);
  const queueLeaks = Number(!concealed(await stranger.profile('readReviewBasis', current.request)));
  const receiptLeaks = Number(!concealed(await stranger.profile('readReceipt', { ...receipt })));
  const detail = await customerCallers(run, reviewer).profile('readPosture', fields);
  ensure(detail.status === 'complete' && JSON.stringify(detail).includes('"excerpt":'));
  await settleRecords(run);
  return {
    current: { ...current, actor: reviewer },
    boundaries: new Set(cases.map((c) => c[1])).size,
    heldDenied,
    staleReleases,
    protectedFetchesAfterLoss,
    queueLeaks,
    receiptLeaks,
  };
}
function viewScopes(actor: Issuer, f: Fixture): Access['subjects'] {
  return [f.engineering, f.procurement].map((pair, index) => ({
    customer: 'Alder',
    label: index ? 'Alder Procurement' : 'Alder Engineering',
    // Assessment 11 is a group. Only the original Engineering scope proves rollback.
    ...(!index ? { deliveryOnly: true as const } : {}),
    customerId: actor.customerId,
    scope: { id: pair.scopeId, revisionId: pair.scopeRevisionId },
    track: index ? 'business' : 'engineering',
  }));
}
async function exerciseReview(run: DataRun, f: Fixture, admin: Issuer): Promise<ReviewObservation> {
  const fx = reviewFixture(run, admin, f);
  await fixtureCall(run, async (w) => {
    await w((tx) => qualify(tx, admin, f.procurement, ['S2.evals'], true, tenants[0].user.actor));
    await fx.grant(w, false);
  });
  await stage(141, () => deliveryPosture(run, admin, f));
  const initial = await requirePosture(run, 1);
  const draft = await stage(122, () => draftRaces(run, fx, admin));
  const { withdrawalReplay, ...source } = await stage(139, () => sourceDenials(run, admin, fx));
  const main = await stage(121, () => fx.start('main', 1));
  const denied = await stage(123, () => deniedReviews(run, fx, main));
  const actor = main.actor;
  await fixtureCall(run, (write) =>
    write(async (client) => {
      // A real exercise marker now exists. Verify cross-customer parents fail
      // independently of the pre-exercise RLS denial in inspectDelivery.
      await client.query('SAVEPOINT foreign_delivery');
      await client
        .query('SELECT customer_data.seed_delivery($1,$2,$3,$4,$5,$6,false)', [
          actor.workspace,
          randomUUID(),
          f.procurement.workloadId,
          actor.actor,
          admin.actor,
          f.logged.accepted.revision,
        ])
        .then(
          () => {
            throw Error('foreign customer accepted');
          },
          (error) => ensure(error.code === '23503'),
        );
      await client.query('ROLLBACK TO SAVEPOINT foreign_delivery');
      const rehearse = async (
        reviewer: string,
        workload: string,
        evidence = f.rollback.accepted.revision,
        contact = f.owner,
      ) => {
        const { rows } = await client.query(
          'SELECT customer_data.rehearse_windows($1,$2,$3,$4,$5,$6,$7) AS ready',
          [actor.workspace, actor.customerId, workload, actor.actor, evidence, reviewer, contact],
        );
        return rows[0].ready;
      };
      ensure((await rehearse(actor.actor, f.engineering.workloadId)) === false);
      ensure((await rehearse(admin.actor, f.procurement.workloadId)) === false);
      ensure(
        (await rehearse(admin.actor, f.engineering.workloadId, f.logged.accepted.revision)) ===
          false,
      );
      ensure(
        (await rehearse(admin.actor, f.engineering.workloadId, undefined, randomUUID())) === false,
      );
      ensure((await rehearse(fx.contributor.actor, f.engineering.workloadId)) === true);
    }),
  );
  const { oldest, receipt } = await consumerCall(run, (write) =>
    write(async (client) => {
      const rows = (await client.query('SELECT * FROM customer_data.claim_windows(1)')).rows;
      ensure(rows.length === 1 && rows[0].lease_generation === 3);
      const publish = async (epoch: number) =>
        (
          await client.query('SELECT customer_data.publish_window($1,$2) AS id', [
            rows[0].window_id,
            epoch,
          ])
        ).rows[0].id;
      // A repeated poll may claim the two replacement windows but must not
      // return the leased one. Roll back just the poll for the competing ticks.
      await client.query('SAVEPOINT duplicate_poll');
      const repeat = (await client.query('SELECT * FROM customer_data.claim_windows(3)')).rows;
      ensure(repeat.length === 2 && repeat.every((row) => row.window_id !== rows[0].window_id));
      await client.query('ROLLBACK TO SAVEPOINT duplicate_poll');
      ensure((await publish(2)) === null);
      const receipt = await publish(3);
      ensure(!!receipt && receipt === (await publish(3)));
      return { oldest: String(rows[0].window_id), receipt };
    }),
  );
  // A new connection can recover the same receipt even if the worker
  // lost the reply after commit. A stale claimant cannot learn that receipt.
  await consumerCall(run, (write) =>
    write(async (client) => {
      const { rows } = await client.query(
        'SELECT customer_data.publish_window($1,3) AS current, customer_data.publish_window($1,2) AS stale',
        [oldest],
      );
      ensure(rows[0].current === receipt && rows[0].stale === null);
    }),
  );
  // Bounded competing consumers must drain the two missed dates once.
  const tick = () =>
    consumerCall(run, (write) =>
      write(async (client) =>
        dispatchReviews(
          {
            claim: async (limit) =>
              (await client.query('SELECT * FROM customer_data.claim_windows($1)', [limit])).rows,
            publish: async ({ window_id, lease_generation }) =>
              (
                await client.query('SELECT customer_data.publish_window($1,$2) AS id', [
                  window_id,
                  lease_generation,
                ])
              ).rows[0].id,
          },
          1,
        ),
      ),
    );
  const ticks = await Promise.all([tick(), tick()]);
  ensure(ticks.every((row) => row.published === 1 && row.held === 0));
  ensure((await tick()).published === 0);
  // Keep the failed approval drill in the blocked engagement intact.
  // A separate business rehearsal must reconcile and restore without assistance.
  await stage(155, () =>
    fixtureCall(run, (write) =>
      write(async (client) => {
        await client.query('SAVEPOINT business_recovery');
        const operations = recordFixture(async (work, guard) => {
          run.check();
          const result = await work(client);
          guard?.();
          return result;
        }, admin);
        const workload = f.procurement;
        const acceptanceTest = 'Manual fallback, reconciliation and restoration';
        // Exercise both follow-up routes. Engineering uses the named
        // strategic owner above. This isolated approval team has a TAM.
        const tam = randomUUID();
        const relationship = randomUUID();
        await operations.commit(writeRecord, relationship, {
          type: 'relationship',
          id: relationship,
          revisionId: tam,
          partyRef: 'Pat',
          role: 'TAM',
          teamId: null,
          responsibility: 'Coordinate approval recovery and scheduled reviews',
          validFrom: '2026-01-01T00:00:00Z',
          validTo: null,
          designationEvidenceId: null,
        });
        const rehearse = async (proof: string) =>
          (
            await client.query(
              'SELECT customer_data.rehearse_windows($1,$2,$3,$4,$5,$6,$7,true) AS ready',
              [
                actor.workspace,
                actor.customerId,
                workload.workloadId,
                actor.actor,
                proof,
                admin.actor,
                tam,
              ],
            )
          ).rows[0].ready;
        ensure((await rehearse(f.opposing.accepted.revision)) === false);
        const trial = receivingDrill('business', workload, workload.operator);
        ensure(
          trial &&
            trial.denied === 1 &&
            trial.changes === 2 &&
            trial.recovered === 1 &&
            trial.duplicates === 0,
        );
        const proof = await operations.admit(
          randomUUID(),
          reportFor(
            workload,
            'approval-recovery',
            `Manual fallback restored independently. Approvals ${trial.changes}, denials ${trial.denied}, reconciled ${trial.recovered}, duplicates ${trial.duplicates}.`,
            '1',
            { kind: 'recovery', performerId: workload.operator, acceptanceTest, result: 'passed' },
          ),
        );
        const at = proof.report.observedAt;
        await operations.commit(writeRecord, randomUUID(), {
          type: 'handoff',
          scopeRevisionId: workload.scopeRevisionId,
          deliveryMode: 'partner-assisted',
          deliveryLeadId: f.lead,
          operatorId: workload.operator,
          acceptanceTest,
          deliveryState: 'complete',
          acceptedAt: at,
          acceptedBy: workload.operator,
          exerciseKind: 'recovery',
          performerId: workload.operator,
          exercisedAt: at,
          result: 'passed',
          fdeIntervention: false,
          riskNotes: null,
          nextReviewAt: '2026-03-04T12:00:00Z',
          proof: { evidenceRevisionId: proof.accepted.revision, locator: proof.report.locator },
        });
        await client.query('SET CONSTRAINTS ALL IMMEDIATE');
        ensure((await rehearse(proof.accepted.revision)) === true);
        await client.query('ROLLBACK TO SAVEPOINT business_recovery');
      }),
    ),
  );
  const engagement = await fixtureCall(run, (write) =>
    write(async (client) =>
      (
        await client.query(
          'SELECT customer_data.seed_delivery($1,$2,$3,$4,$5,$6,secondary,$7,$8,$9,receiver=>CASE WHEN secondary THEN $10::uuid END) AS id FROM (VALUES(true),(false)) items(secondary) ORDER BY secondary DESC',
          [
            actor.workspace,
            actor.customerId,
            f.procurement.workloadId,
            actor.actor,
            admin.actor,
            f.logged.accepted.revision,
            fx.contributor.actor,
            f.owner,
            f.successor,
            tenants[0].reviewer.actor,
          ],
        )
      ).rows.map((row) => String(row.id)),
    ),
  );
  const reader = () =>
    customerCallers(run, actor, undefined, f, engagement).views(viewScopes(actor, f), 'internal');
  const accountTransaction: Parameters<typeof exerciseReports>[4] = (person, work) =>
    serviceCall(run, (write) =>
      write(
        async (client) => {
          const { workspace, actor, principal, access, policy, customerId } = person;
          await setAccountContext(
            client,
            {
              workspace,
              actor,
              principal,
              access,
              policy,
              customers: [customerId],
              allowedAudience: 'internal',
              destination: 'profile',
            },
            'internal',
          );
          return work(client);
        },
        () => ensure(person.active && person.expires > Date.now()),
      ),
    );
  // Compare committed state on fresh connections. A delivery decision cannot
  // advance a sale, change the maturity assessment or edit the legacy handoff.
  const independentState = async () => {
    const handoffs = await connect(run, 'service', async (client) => {
      const { report } = await reopen(client, run, observer(tenants[0].admin, admin.access));
      ensure(report.status === 'complete');
      const items = report.items.filter((r) => r.kind === 'handoff');
      ensure(items.length >= 2);
      return items.map(({ id, data }) => ({ id, data })).sort((a, b) => a.id.localeCompare(b.id));
    });
    const sales = await accountTransaction(actor, async (client) => {
      const result = await client.query<{ sold: boolean }>(
        `SELECT
        (customer_data.delivery_frame($1,id,$2,NULL)->>'sold')::boolean AS sold
        FROM unnest($3::uuid[]) AS u(id) ORDER BY id`,
        [actor.customerId, f.procurement.workloadId, engagement],
      );
      ensure(result.rows.length === 2 && result.rows.every((r) => r.sold === true));
      return result.rows;
    });
    const approval = (await requirePosture(run, 1)).approvedRevision;
    ensure(approval === initial.approvedRevision);
    return { handoffs, sales, approval };
  };
  // The approved scope covers both teams. The receiving operator has only the
  // purchasing assignment and must not see even a partial denominator.
  const { combined, engineering } = await fixtureCall(run, async (write) => {
    const pair = await issueScope(write, admin, [f.procurement, f.engineering], 91);
    const proof = await recordFixture(write, admin).admit(
      randomUUID(),
      reportFor(pair, 'combined-delivery', 'Both teams approved the operating baseline.', '1'),
    );
    const operations = recordFixture(write, admin);
    const demonstrate = async (
      track: 'business' | 'engineering',
      workload: typeof f.engineering,
    ) => {
      const exercise = receivingDrill(track, workload, workload.operator);
      ensure(
        exercise &&
          exercise.denied === 1 &&
          exercise.changes === 2 &&
          exercise.recovered === 1 &&
          exercise.duplicates === 0,
      );
      const acceptanceTest = 'Manual fallback, reconciliation and restoration';
      const demonstration = await operations.admit(
        randomUUID(),
        reportFor(
          { ...pair, operator: workload.operator },
          'combined-' + track,
          track + ' operator restored and reconciled independently.',
          '1',
          { kind: 'recovery', performerId: workload.operator, acceptanceTest, result: 'passed' },
        ),
      );
      const at = track === 'engineering' ? '2026-02-02T12:00:01Z' : demonstration.report.observedAt;
      await operations.commit(writeRecord, randomUUID(), {
        type: 'handoff',
        scopeRevisionId: pair.scopeRevisionId,
        deliveryMode: 'partner-assisted',
        deliveryLeadId: f.lead,
        operatorId: workload.operator,
        acceptanceTest,
        deliveryState: 'complete',
        acceptedAt: at,
        acceptedBy: workload.operator,
        exerciseKind: 'recovery',
        performerId: workload.operator,
        exercisedAt: demonstration.report.observedAt,
        result: 'passed',
        fdeIntervention: false,
        riskNotes: null,
        nextReviewAt: '2026-03-04T12:00:00Z',
        proof: {
          evidenceRevisionId: demonstration.accepted.revision,
          locator: demonstration.report.locator,
        },
      });
      return demonstration;
    };
    const business = await demonstrate('business', f.procurement);
    const engineering = await demonstrate('engineering', f.engineering);
    const combined = await write(async (client) => {
      const { rows } = await client.query(
        'SELECT customer_data.seed_delivery($1,$2,$3,$4,$5,$6,false,other_workload=>$7,receiver=>$8,first_proof=>$9,second_proof=>$10,original_contact=>$11) AS id',
        [
          actor.workspace,
          actor.customerId,
          f.procurement.workloadId,
          actor.actor,
          admin.actor,
          proof.accepted.revision,
          f.engineering.workloadId,
          tenants[0].reviewer.actor,
          business.accepted.revision,
          engineering.accepted.revision,
          f.owner,
        ],
      );
      return String(rows[0].id);
    });
    return { combined, engineering };
  });
  const partial = { ...admin, ...tenants[0].reviewer, access: 1 };
  for (const person of [actor, admin, partial])
    await accountTransaction(person, async (client) => {
      const { rows } = await client.query(
        'SELECT customer_data.delivery_frame($1,$2,$3,NULL) AS frame',
        [person.customerId, combined, f.procurement.workloadId],
      );
      const frame = rows[0].frame;
      const schedule = await client.query(
        'SELECT customer_data.review_schedule($1,$2,$3) AS schedule',
        [person.customerId, combined, f.procurement.workloadId],
      );
      if (person === partial) return ensure(frame === null && schedule.rows[0].schedule === null);
      if (person === admin) ensure(schedule.rows[0].schedule?.windows.length === 0);
      else ensure(schedule.rows[0].schedule === null);
      ensure(frame.commonDuty === (person === admin ? 'Reviewer' : 'Lead'));
      ensure(!JSON.stringify(frame).includes('Private shared baseline note'));
      ensure(
        frame &&
          !frame.internal &&
          frame.objectives.length === 5 &&
          frame.objectives.filter((item: { complete: boolean }) => item.complete).length === 2 &&
          frame.objectives
            .filter((item: { complete: boolean }) => item.complete)
            .reduce((n: number, item: { weight: number }) => n + item.weight, 0) === 45,
      );
    });
  const currentRecovery = () =>
    accountTransaction(admin, async (client) => {
      const { rows } = await client.query(
        'SELECT customer_data.report_basis($1,$2,$3,$4) AS basis',
        [admin.customerId, combined, f.procurement.workloadId, randomUUID()],
      );
      ensure(rows[0].basis?.action === 'review' && rows[0].basis.objectives.length === 5);
      return rows[0].basis.customerVerified;
    });
  ensure((await currentRecovery()) === true);
  await exerciseReports(
    combined,
    f.procurement.workloadId,
    actor,
    admin,
    accountTransaction,
    true,
    true,
  );
  await fixtureCall(run, (write) =>
    recordFixture(write, admin).commit(
      decideEvidence,
      engineering.target,
      {
        ...engineering.decision,
        action: 'withdraw',
        basis: null,
        generation: engineering.accepted.generation,
      },
      engineering.accepted.revision,
    ),
  );
  ensure((await currentRecovery()) === false);
  await accountTransaction(admin, async (client) => {
    const { rows } = await client.query(
      'SELECT customer_data.delivery_frame($1,$2,$3,NULL) AS frame',
      [admin.customerId, combined, f.procurement.workloadId],
    );
    const frame = rows[0].frame;
    ensure(
      frame.reportId === null &&
        frame.health === null &&
        !frame.verified &&
        frame.history.length === 1 &&
        !frame.history[0].current &&
        frame.history[0].health === 'Blocked' &&
        !JSON.stringify(frame).includes('Operator demonstrated rollback'),
    );
  });
  const untouched = await independentState();
  const observed = '2026-03-05T18:00:00Z';
  const reviewProof = await fixtureCall(run, (write) =>
    recordFixture(write, admin).admit(randomUUID(), {
      ...reportFor(
        f.engineering,
        'engineering-followup-30',
        JSON.stringify({
          window: oldest,
          due: '2026-03-04',
          observed: {
            usage: 3,
            quality: 98,
            minutes: 60,
            costCents: 1000,
            independent: false,
            fallback: false,
            assistance: 1,
          },
        }),
      ),
      observedAt: observed,
      capturedAt: observed,
      verifiedAt: observed,
    }),
  );
  // The engagement reader edits a procurement note. The dated outcome
  // belongs to the engineering transfer and uses a separate connection.
  const checks = await Promise.allSettled([
    stage(151, () => inspectEngagements(reader)),
    exerciseOutcomes(
      oldest,
      f.engineering.workloadId,
      reviewProof.accepted.revision,
      f.rollback.accepted.revision,
      fx.contributor,
      actor,
      accountTransaction,
      (target) =>
        customerCallers(run, fx.contributor, undefined, f, engagement, [
          { engagement: target, workload: f.engineering.workloadId, scope: f.engineering.scopeId },
        ]).views(viewScopes(fx.contributor, f), 'internal'),
    ),
  ]);
  for (const result of checks) if (result.status === 'rejected') throw result.reason;
  // An independent engineering rollback can establish recovery. It cannot
  // be reused to close the purchasing workflow above.
  const recoveryEngagement = await fixtureCall(run, (write) =>
    write(async (client) => {
      const { rows } = await client.query(
        'SELECT customer_data.seed_delivery($1,$2,$3,$4,$5,$6,false,drill=>true,receiver=>$7,original_contact=>$8) AS id',
        [
          actor.workspace,
          actor.customerId,
          f.engineering.workloadId,
          actor.actor,
          admin.actor,
          f.rollback.accepted.revision,
          tenants[0].reviewer.actor,
          f.owner,
        ],
      );
      return String(rows[0].id);
    }),
  );
  // The drills use separate engagements, proofs, request keys and connections.
  // Wait for both reviewer races to settle before the successor reads either history.
  const drills = await Promise.allSettled([
    stage(157, () =>
      exerciseReports(engagement[0], f.procurement.workloadId, admin, actor, accountTransaction),
    ),
    stage(154, () =>
      exerciseReports(
        recoveryEngagement,
        f.engineering.workloadId,
        actor,
        admin,
        accountTransaction,
        true,
      ),
    ),
  ]);
  for (const result of drills) if (result.status === 'rejected') throw result.reason;
  // Read as a third person. Neither the outgoing lead nor the approver
  // can supply the reconstruction. A newer pending draft is not history.
  const receiver = { ...admin, ...tenants[0].reviewer, access: 1 };
  for (const [target, workload, impact, owner, decision, missing, next] of [
    [
      engagement[0],
      f.procurement.workloadId,
      'Orders still on hold',
      'Rin',
      'Sponsor retained the hold',
      'independent fallback evidence',
      '2026-03-05',
    ],
    [
      recoveryEngagement,
      f.engineering.workloadId,
      'Release restored after interruption',
      'Kai',
      'Sponsor deferred rollout',
      'repeat observation',
      '2026-03-04',
    ],
  ] as const) {
    await stage(157, () =>
      accountTransaction(receiver, async (client) => {
        const { rows } = await client.query(
          'SELECT customer_data.delivery_frame($1,$2,$3,NULL) AS frame',
          [receiver.customerId, target, workload],
        );
        const frame = rows[0].frame;
        ensure(
          frame &&
            !frame.internal &&
            !frame.canLog &&
            frame.coverage === null &&
            frame.priorActions === null &&
            frame.returnedDay === null &&
            frame.history.filter((r: { current: boolean }) => r.current).length === 1 &&
            frame.history.some(
              (r: { revision: string; current: boolean }) =>
                r.current && r.revision === frame.reportId,
            ) &&
            frame.blocker === impact &&
            [owner, decision, missing, next].every((value) => frame.recovery.includes(value)) &&
            !JSON.stringify(frame).includes('Fallback remains available'),
        );
      }),
    );
  }
  // Bind the independently exercised engineering handoff to its own
  // authorized delivery session. All evidence here is synthetic.
  await stage(154, async () => {
    const pair = f.engineering;
    const exercise = receivingDrill('engineering', pair, pair.operator);
    ensure(exercise && exercise.duplicates === 0 && exercise.performerId === pair.operator);
    const evidence = f.rollback.accepted.revision;
    const proof = {
      engagement: recoveryEngagement,
      recorder: actor.actor,
      receiver: receiver.actor,
      reviewer: admin.actor,
      operator: exercise.performerId,
      evidence,
      scope: pair.scopeRevisionId,
      team: pair.teamId,
      runbook: randomUUID(),
      support: randomUUID(),
      drill: {
        source: evidence,
        repeatedChange: exercise.changes === 2,
        interruption: exercise.recovered === 1,
        denial: exercise.denied === 1,
        restored: exercise.recovered === 1,
        assistance: 0,
        rollback: exercise.recovered === 1,
      },
    };
    const reader = customerCallers(
      run,
      actor,
      undefined,
      f,
      [recoveryEngagement],
      undefined,
      proof,
    ).views(viewScopes(actor, f), 'internal');
    async function send(request: ViewRequest, code: number) {
      const results: ViewResult[] = [];
      await stage(code, () => reader(request, (r) => results.push(r), AbortSignal.timeout(9000)));
      if (results.length !== 1 || !allowedViewResult(request, results[0]))
        throw new RehearsalFailure(160);
      if (results[0].status !== (code === 161 ? 'unavailable' : 'complete'))
        throw new RehearsalFailure(code);
      return results[0];
    }
    const list = await send({ version: 1, action: 'engagements' }, 151);
    ensure('engagements' in list && list.engagements.length === 1);
    const selection = list.engagements[0].selection;
    const detail = await send({ version: 1, action: 'engagement', selection }, 158);
    ensure('engagement' in detail && detail.engagement.title === 'Restore service');
    const chat = randomUUID(),
      key = randomUUID();
    const draft = {
      version: 1,
      action: 'transfer',
      selection,
      transfer: { key, expected: detail.engagement.head },
      review: { action: 'prepare', chat },
    } as const;
    const first = await send(draft, 152);
    ensure(
      'preview' in first &&
        first.preview.summary.includes(evidence) &&
        first.preview.summary.includes(pair.operator),
    );
    const cancel = await send(
      {
        ...draft,
        review: { chat, action: 'cancel', token: first.preview.token },
      },
      153,
    );
    ensure('general' in cancel && cancel.general === 'Change cancelled.');
    const second = await send(draft, 152);
    ensure('preview' in second);
    const confirm = {
      ...draft,
      review: { chat, action: 'confirm', token: second.preview.token },
    } as const;
    ensure(
      (await send({ ...confirm, transfer: { key, expected: randomUUID() } }, 161)).status ===
        'unavailable',
    );
    for (const code of [159, 155]) {
      const result = await send(confirm, code);
      ensure('general' in result && result.general === 'Transfer recorded.');
    }
    const observed = await accountTransaction(
      admin,
      async (client) =>
        (
          await client.query('SELECT customer_data.review_schedule($1,$2,$3) AS schedule', [
            admin.customerId,
            recoveryEngagement,
            pair.workloadId,
          ])
        ).rows[0].schedule,
    );
    ensure(
      observed?.windows.length === 2 &&
        observed.windows.every(
          (item: { due: string; reviewed: boolean }) =>
            second.preview.summary.includes(item.due) && !item.reviewed,
        ),
    );
  });
  const verifyFormer = await stage(151, () =>
    coverageReplay(
      customerCallers(run, fx.contributor, undefined, f, engagement).views(
        viewScopes(fx.contributor, f),
        'internal',
      ),
    ),
  );
  await stage(158, () =>
    exerciseCoverage(
      engagement[0],
      engagement[1],
      f.procurement.workloadId,
      actor,
      fx.contributor,
      admin,
      f.successor,
      accountTransaction,
    ),
  );
  await stage(161, verifyFormer);
  const browser = reader();
  async function inspect(accepted: boolean) {
    // Each reader owns its selections and chats. Drain every check in the
    // fixed posture before allowing the next mutation or cleanup.
    const [posture, views, web] = await Promise.allSettled([
      stage(128, () => comparePosture(run, actor, f)),
      inspectViews(reader(), false, accepted),
      joinBrowser(run, browser, accepted ? 'after' : 'before', reader(), {
        pair: f.procurement,
        async read(grant, signal) {
          if (
            signal.aborted ||
            grant.workspace !== actor.workspace ||
            grant.subject !== actor.customerId ||
            grant.actor !== actor.actor ||
            grant.principal !== actor.principal ||
            grant.access !== actor.access ||
            grant.policy !== actor.policy
          )
            return null;
          const view = reader();
          const replies: import('../../src/view/contracts.ts').ViewResult[] = [];
          await view({ version: 1, action: 'directory' }, (r) => replies.push(r), signal);
          const directory = replies[0];
          if (replies.length !== 1 || !directory || !('items' in directory) || directory.cursor)
            return null;
          const rows = directory.items.filter((item) => item.label === 'Alder Procurement');
          if (rows.length !== 1) return null;
          await view(
            {
              version: 1,
              action: 'profile',
              selection: rows[0].selection,
              tab: 'Maturity',
              period: viewPeriod,
            },
            (r) => replies.push(r),
            signal,
          );
          const profile = replies[1];
          return !signal.aborted && profile && 'profile' in profile ? profile.profile : null;
        },
      }),
    ]);
    if (posture.status === 'rejected') throw posture.reason;
    if (views.status === 'rejected') throw views.reason;
    if (web.status === 'rejected') throw web.reason;
    return posture.value;
  }
  const before = await stage(114, () => inspect(false));
  ensure(isDeepStrictEqual(untouched, await independentState()));
  const snapshot = reviewItems(before[0])[0].assessment;
  const primary = await stage(127, () => primaryReview(run, fx, main));
  const after = await stage(115, () => inspect(true));
  const a = after.map((r) => reviewItems(r)[0]);
  const b = before.map((r) => reviewItems(r)[0]);
  for (const [i, r] of after.entries())
    ensure(
      reviewItems(r)[1].assessment.approvedRevision ===
        reviewItems(before[i])[1].assessment.approvedRevision,
    );
  const lost = await stage(129, () => loss(run, fx, false));
  const between = await stage(130, () => loss(run, fx, true));
  const dispute = await stage(131, () => disputeAndRepair(run, fx, admin));
  const restored = await stage(133, () => restoreConflict(run, fx, admin, f));
  const { current, ...access } = await stage(135, () =>
    heldResponses(run, fx, main, draft.correctionInput, dispute.again, primary.receipt),
  );
  // Change the real scope under the last prepared review. The scope writer must
  // win before review checks the dependency again, without creating a ninth head.
  await stage(140, async () => {
    const race = await reviewRace(
      run,
      async (w) => {
        const statuses: string[] = [];
        await writeRecord(
          w,
          admin,
          {
            key: randomUUID(),
            customerId: admin.customerId,
            targetId: f.procurement.scopeId,
            expectedHead: f.procurement.scopeRevisionId,
          },
          scopeBody([f.procurement], 'high'),
          (status) => {
            statuses.push(status);
          },
        );
        return statuses;
      },
      (w) => reviewRequirement(w, current.actor, current.command),
      ['fixture', 'service'],
    );
    ensure(isDeepStrictEqual(race.winner, ['created']) && race.loser.reason === 'review_required');
    ensure(concealed(await fx.basis(current.actor, current.request)));
    const changed = await posture(run, 1, null, false, current.actor.access);
    ensure(changed?.needsReview && changed.approvedRevision === current.command.expectedHead);
    await settleRecords(run);
  });
  const monitor = 'S2.monitor';
  const callers = {
    adapters: before.length,
    before: b.filter((x) => hasGap(x.assessment)).length,
    after: a.filter(
      (x) =>
        !hasGap(x.assessment) &&
        x.assessment.firstUnmet === monitor &&
        x.assessment.verifiedStage === 1,
    ).length,
    dates: a.filter(
      ({ assessment: p }) =>
        isDeepStrictEqual(p.period, initial.period) &&
        Date.parse(p.decidedAt) > Date.parse(initial.decidedAt),
    ).length,
    revisions: a.filter(
      ({ assessment: p }) =>
        p.approvedRevision === (primary.accepted.assessment as ReviewRef).revisionId &&
        p.approvedRevision !== initial.approvedRevision,
    ).length,
    citations: a.filter(({ assessment: p }) =>
      p.findings.some(
        (x) =>
          x.code === recovery &&
          x.citations.length === 3 &&
          x.citations.filter((c) => c.revisionId === main.draft.evidence.revisionId).length === 2,
      ),
    ).length,
    uncertainty: a.filter(
      (x) => x.uncertainty.includes(monitor) && !x.uncertainty.includes(recovery),
    ).length,
    operator: a.filter((x) => x.operators.some((op) => op.id === f.procurement.operator)).length,
    nextProof: a.filter((x) =>
      x.assessment.gaps.some(
        (g) =>
          g.code === monitor &&
          g.acceptanceTest === 'Demonstrate S2.monitor' &&
          g.reviewTrigger === 'On material change',
      ),
    ).length,
    firstReadWithheld: restored.firstReadWithheld,
    briefLeaks: [...before, ...after].filter((r) =>
      /"(excerpt|protected_ref|original_answer|raw_answer)":/.test(JSON.stringify(r)),
    ).length,
  };
  return {
    callers,
    intake: {
      pending: Number(main.draft.status === 'pending'),
      admittedPending: Number(
        main.command.proposal.revisionId === main.draft.proposal.revisionId &&
          main.command.expectedHead === initial.approvedRevision,
      ),
      completeBasis: Number(
        main.command.supports.length === 2 && main.command.contradicts.length === 1,
      ),
      snapshot: Number(snapshot.approvedRevision === initial.approvedRevision),
      recoveryOpen: Number(hasGap(snapshot)),
      monitorOpen: Number(snapshot.firstUnmet === monitor),
      prematureChanges: Number(!isDeepStrictEqual(initial.findings, snapshot.findings)),
      codeOnlyGrant: Number(
        actor.grants.length === 1 && actor.grants[0].requirementCode === recovery,
      ),
      reproposed: dispute.reproposed,
      disputed: dispute.disputed,
    },
    races: {
      ...draft.races,
      twoReviews: lost.witnessed,
      revokeFirst: lost.witnessed,
      applyFirst: between.witnessed,
    },
    denied: { ...denied, ...source, staleGrant: draft.races.reviewerRevoked },
    retry: { ...primary.retry, changedDisposition: dispute.changedDisposition },
    conflict: restored.conflict,
    delivery: {
      duplicate: primary.duplicate,
      reversed: dispute.reversed,
      gapRepaired: dispute.gapRepaired,
      missingPaused: dispute.missingPaused,
      unknownPaused: restored.unknownPaused,
      withdrawalReplay,
      regrantReplay: lost.replay * between.replay,
    },
    access,
  };
}
