import assert from 'node:assert/strict';
import { createHash, X509Certificate } from 'node:crypto';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { type TestContext, test } from 'node:test';
import { rootCertificates } from 'node:tls';
import type { ClientConfig, Client as PgClient } from 'pg';
import { storageManifest } from '../../scripts/baseline/storage-manifest.ts';
import * as db from '../integration/migrate.ts';
import { checkout, recheck, transaction } from '../integration/postgres.ts';
import type { Role, Run } from '../integration/run.ts';

const bytes = readFileSync(new URL('../integration/migrations/001-baseline.sql', import.meta.url));
const digest = createHash('sha256').update(bytes).digest('hex');
function open(run: Run, role: Role) {
  return checkout(run, role, (config) => new Client(config) as unknown as PgClient);
}

const host = 'direct.invalid';
const roles = { migrator: 'setup', worker: 'writer', reader: 'viewer' };
function fixture() {
  return {
    name: 'fresh-a',
    run: 'scoped',
    target: { database: 'test', host, roles },
    credentials: { migrator: 'fake', worker: 'fake', reader: 'fake' },
    operations: ['migrate', 'worker', 'read'],
    check() {},
  } as Run;
}
let last: Client;
class Client extends EventEmitter {
  config: ClientConfig;
  connection = { stream: { authorized: true, encrypted: true, servername: host } };
  closed = false;
  calls: { sql: string; args?: unknown[] }[] = [];
  facts: Record<string, unknown> = {};
  fresh = true;
  available = true;
  installed: { version: string; schema: string } | undefined = {
    version: '0.8.7',
    schema: 'public',
  };
  vector = '[1,2,3]';
  digest = '';
  constructor(config: ClientConfig) {
    super();
    this.config = config;
    last = this;
  }
  async connect() {}
  async end() {
    this.closed = true;
  }
  async query(sql: string, args?: unknown[]) {
    this.calls.push({ sql, args });
    if (sql.includes('current_database()'))
      return {
        rows: [
          {
            database: 'test',
            sessionUser: this.config.user,
            currentUser: this.config.user,
            postgres: 18,
            leastPrivilege: true,
            ...this.facts,
          },
        ],
      };
    if (sql.includes('pg_available_extension_versions'))
      return { rows: [{ available: this.available }] };
    if (sql.includes('AS fresh')) return { rows: [{ fresh: this.fresh }] };
    if (sql.includes('FROM pg_extension')) return { rows: this.installed ? [this.installed] : [] };
    if (sql.startsWith('CREATE EXTENSION')) this.installed = { version: '0.8.7', schema: 'public' };
    if (sql.includes('::public.vector')) return { rows: [{ vector: this.vector }] };
    if (sql.startsWith('INSERT INTO baseline.history')) this.digest = String(args?.[0]);
    if (sql.includes('FROM baseline.history')) return { rows: [{ digest: this.digest }] };
    return { rows: [], command: sql };
  }
}

test('refuse ambient driver selection and options before loading the driver', async () => {
  let loaded = false;
  const create = (config: ClientConfig) => {
    loaded = true;
    return new Client(config) as unknown as PgClient;
  };
  for (const key of ['NODE_PG_FORCE_NATIVE', 'PGHOST', 'PGOPTIONS', 'PG']) {
    await assert.rejects(checkout(fixture(), 'reader', create, ['PATH', key]));
    assert.equal(loaded, false);
  }
  await (await checkout(fixture(), 'reader', create, ['PATH'])).end();
  assert.ok(loaded);
});

// Stand in only for the isolated host's DNS, certificate mount and pg socket. Exercise
// Node's real X.509 parser and TLS hostname verifier without a key, network or host file.
function localFixture(t: TestContext) {
  const run = fixture();
  const id = 'a'.repeat(32);
  Object.assign(run.target, {
    project: 'orbstack',
    branch: id.repeat(2),
    id,
    endpoint: id,
    host: `turas-${id}.invalid`,
    database: 'turas_a',
    roles: { migrator: 'turas_migrator', worker: 'turas_worker', reader: 'turas_reader' },
  });
  const cert = new X509Certificate(rootCertificates[0]);
  const state = {
    addresses: [{ family: 4, address: '127.0.0.1' }],
    uid: 0,
    mode: 0o644,
    regular: true,
    bytes: Buffer.from(cert.toString()),
    opened: 0,
    closed: 0,
    created: 0,
  };
  t.mock.method(dns, 'lookup', async (name: string, options: { all: boolean }) => {
    assert.equal(name, run.target.host);
    assert.equal(options.all, true);
    return state.addresses;
  });
  t.mock.method(fs, 'open', async (path: string, flags: number) => {
    assert.equal(path, '/etc/turas/server.crt');
    assert.ok(flags & fs.constants.O_NOFOLLOW);
    state.opened++;
    return {
      stat: async () => ({
        isFile: () => state.regular,
        uid: state.uid,
        mode: state.mode,
        nlink: 1,
        size: state.bytes.length,
      }),
      readFile: async () => state.bytes,
      close: async () => {
        state.closed++;
      },
    };
  });
  const connect = () =>
    checkout(run, 'worker', (config) => {
      state.created++;
      const client = new Client(config);
      client.facts.database = run.target.database;
      Object.assign(client.connection.stream, {
        servername: run.target.host,
        remoteAddress: '127.0.0.1',
      });
      return client as unknown as PgClient;
    });
  return { run, cert, state, connect };
}

test('OrbStack pins one root-supplied self-signed certificate in addition to normal name verification', async (t) => {
  const { run, cert, state, connect } = localFixture(t);
  const client = await connect();
  const { ssl } = last.config;
  assert.equal(state.opened, 1);
  assert.equal(state.closed, 1);
  assert.equal(last.config.host, run.target.host);
  assert.ok(
    typeof ssl === 'object' && ssl.rejectUnauthorized && ssl.servername === run.target.host,
  );
  assert.ok(typeof ssl.ca === 'string' && ssl.checkServerIdentity);
  assert.deepEqual(new X509Certificate(ssl.ca).raw, cert.raw);
  const peer = { ...cert.toLegacyObject(), subjectaltname: `DNS:${run.target.host}` };
  assert.equal(ssl.checkServerIdentity(run.target.host, peer), undefined);
  assert.ok(
    ssl.checkServerIdentity(run.target.host, { ...peer, subjectaltname: 'DNS:other.invalid' }),
  );
  assert.ok(ssl.checkServerIdentity(run.target.host, { ...peer, raw: Buffer.from('substituted') }));
  Object.assign(last.connection.stream, { remoteAddress: '192.0.2.1' });
  await assert.rejects(recheck(client, run, 'worker'));
  assert.ok(last.closed);
});

test('OrbStack rejects non-loopback or ambiguous resolution, untrusted and malformed pins before driver creation', async (t) => {
  const { state, connect } = localFixture(t);
  const clean = { ...state };
  for (const patch of [
    { addresses: [] },
    { addresses: [{ family: 4, address: '127.0.0.2' }] },
    { addresses: [...state.addresses, { family: 4, address: '192.0.2.1' }] },
    { uid: 1234 },
    { mode: 0o664 },
    { regular: false },
    { bytes: Buffer.alloc(0) },
    { bytes: Buffer.from('invalid') },
    { bytes: Buffer.concat([state.bytes, state.bytes]) },
  ]) {
    Object.assign(state, clean, patch);
    await assert.rejects(connect());
    assert.equal(state.created, 0);
    assert.equal(state.opened, state.closed);
  }
  const cloud = await open(fixture(), 'reader');
  assert.deepEqual(last.config.ssl, { servername: host, rejectUnauthorized: true });
  await cloud.end();
});

test('session role can neither acquire another role nor be granted to another member', async () => {
  const client = await open(fixture(), 'reader');
  assert.match(
    last.calls[0].sql,
    /NOT EXISTS \(SELECT FROM pg_auth_members WHERE member = r\.oid OR roleid = r\.oid\)/,
  );
  await client.end();
});

test('refuse before checkout; pin direct TLS and verify session facts on reuse', async () => {
  const prior = last;
  await assert.rejects(
    open(
      {
        ...fixture(),
        check() {
          throw Error();
        },
      },
      'worker',
    ),
  );
  await assert.rejects(open({ ...fixture(), credentials: {} }, 'reader'));
  assert.equal(last, prior);
  for (const facts of [
    { database: 'wrong' },
    { currentUser: 'other' },
    { sessionUser: 'other' },
    { postgres: 17 },
    { leastPrivilege: false },
  ]) {
    const run = fixture();
    const client = await open(run, 'reader');
    assert.equal(last.config.host, host);
    assert.equal(last.config.connectionString, undefined);
    assert.equal(last.config.user, roles.reader);
    assert.ok(
      typeof last.config.ssl === 'object' &&
        last.config.ssl.rejectUnauthorized === true &&
        last.config.ssl.servername === host,
    );
    last.facts = facts;
    await assert.rejects(recheck(client, run, 'reader'));
    assert.ok(last.closed);
  }
  const run = fixture();
  const client = await open(run, 'worker');
  last.connection.stream.authorized = false;
  await assert.rejects(recheck(client, run, 'worker'));
  assert.ok(last.closed);
});

test('run lock precedes work; cancellation, session drift and callback failure roll back', async () => {
  for (const fault of ['cancel', 'drift', 'throw', 'none']) {
    const run = fixture();
    const client = await open(run, 'worker');
    const result = transaction(client, run, 'worker', async () => {
      const lock = last.calls.find((c) => c.sql.includes('pg_advisory_xact_lock'));
      assert.deepEqual(lock?.args, [run.run]);
      if (fault === 'cancel')
        run.check = () => {
          throw Error();
        };
      if (fault === 'drift') last.facts = { leastPrivilege: false };
      if (fault === 'throw') throw Error();
      return 42;
    });
    if (fault === 'none') {
      assert.equal(await result, 42);
      assert.equal(last.calls.at(-1)?.sql, 'COMMIT');
    } else {
      await assert.rejects(result);
      assert.equal(last.calls.at(-1)?.sql, 'ROLLBACK');
      assert.ok(last.closed);
    }
  }
});

test('shared fresh gate never applies after a failed emptiness check', async () => {
  let applied = false;
  await assert.rejects(
    db.initialize(
      async () => {
        throw Error();
      },
      async () => {
        applied = true;
      },
    ),
  );
  assert.equal(applied, false);
});

test('persist the job assignment revision without pinning the live assignment revision', () => {
  const sql = bytes.toString();
  assert.match(sql, /assignment_revision int NOT NULL CHECK \(assignment_revision > 0\)/i);
  assert.doesNotMatch(sql, /FOREIGN KEY[^)]*assignment_revision/i);
  assert.match(sql, /BEFORE UPDATE OF assignment_revision ON baseline.jobs/i);
  assert.ok(sql.includes("VALUES ('control:baseline', 'control', 'nobody', 'none', 1, false)"));
});

function migrationFixture(): Run {
  const { version, digest } = storageManifest();
  assert.equal(version, 1);
  return { ...fixture(), manifest: { version, digest } };
}

test('refuse stale SQL approval or missing/failed observation before any DDL', async () => {
  for (const fault of ['manifest', 'missing', 'failure', 'async-failure']) {
    const run = migrationFixture();
    run.operations.push('extension');
    if (fault === 'manifest') run.manifest.digest = '0'.repeat(64);
    const client = await open(run, 'migrator');
    last.installed = undefined;
    let calls = 0;
    const record = () => {
      calls++;
      if (fault === 'failure') throw Error('observation failed');
      if (fault === 'async-failure') return Promise.reject(Error('observation failed'));
    };
    await assert.rejects(
      db.migrate(client, run, fault === 'missing' ? (undefined as never) : record),
    );
    assert.equal(calls, fault.endsWith('failure') ? 1 : 0);
    assert.ok(last.calls.every((c) => !/(CREATE (SCHEMA|EXTENSION)|INSERT INTO)/.test(c.sql)));
    assert.equal(last.calls.at(-1)?.sql, 'ROLLBACK');
  }
});

test('dirty, unavailable, mismatched and unauthorized targets cannot reach DDL', async () => {
  for (const patch of [
    { fresh: false },
    { available: false },
    { installed: undefined },
    { installed: { version: '0.8.6', schema: 'public' } },
    { installed: { version: '0.8.7', schema: 'other' } },
  ]) {
    const run = migrationFixture();
    const client = await open(run, 'migrator');
    Object.assign(last, patch);
    let recorded = false;
    await assert.rejects(
      db.migrate(client, run, () => {
        recorded = true;
      }),
    );
    assert.equal(recorded, false);
    assert.ok(last.calls.every((c) => !/(CREATE (SCHEMA|EXTENSION)|INSERT INTO)/.test(c.sql)));
    assert.equal(last.calls.at(-1)?.sql, 'ROLLBACK');
  }
});

test('approved extension only, exact SQL digest, role-specific grants and bound vector', async () => {
  assert.match(
    bytes.toString(),
    /FOREIGN KEY\s*\(run_id, workspace, sample, generation, revision, input_digest\)/i,
  );
  for (const install of [true, false]) {
    const run = migrationFixture();
    if (install) run.operations.push('extension');
    const client = await open(run, 'migrator');
    if (install) last.installed = undefined;
    const recorded: string[] = [];
    const result = await db.migrate(client, run, (snapshot) => {
      const before = last.calls.map((c) => c.sql).join('\n');
      assert.match(before, /AS fresh/);
      assert.match(before, /pg_available_extension_versions/);
      assert.match(before, /current_database/);
      assert.doesNotMatch(before, /CREATE (EXTENSION|SCHEMA)/);
      recorded.push(snapshot);
    });
    assert.deepEqual(recorded, [digest]);
    assert.deepEqual(result, { migration: digest, vector: [1, 2, 3] });
    const sql = last.calls.map((c) => c.sql);
    assert.ok(sql.includes(bytes.toString()));
    assert.equal(
      sql.includes("CREATE EXTENSION vector WITH SCHEMA public VERSION '0.8.7'"),
      install,
    );
    assert.deepEqual(last.calls.find((c) => c.sql.includes('::public.vector'))?.args, ['[1,2,3]']);
    assert.match(sql.join('\n'), /GRANT SELECT, INSERT, UPDATE, DELETE ON .* TO "writer"/);
    assert.match(sql.join('\n'), /GRANT SELECT ON .* TO "viewer"/);
    assert.equal(sql.at(-1), 'COMMIT');
    await db.verifyMigration(client);
    last.digest = 'changed';
    await assert.rejects(db.verifyMigration(client));
  }
});

test('worker, unapproved migration, inherited grants and invalid identifiers never reach DDL', async () => {
  for (const denial of ['worker', 'grant', 'default-acl', 'identifier']) {
    const run = migrationFixture();
    const client = await open(run, denial === 'worker' ? 'worker' : 'migrator');
    if (denial === 'grant') run.operations = ['read'];
    if (denial === 'identifier') run.target.roles = { ...roles, reader: 'invalid"role' };
    if (denial === 'default-acl') {
      const query = last.query.bind(last);
      last.query = (sql, args) => {
        if (sql.includes('pg_default_acl')) last.fresh = false;
        return query(sql, args);
      };
    }
    await assert.rejects(db.migrate(client, run, () => {}));
    assert.ok(last.calls.every((c) => !/(CREATE (SCHEMA|EXTENSION)|INSERT INTO)/.test(c.sql)));
    assert.ok(last.closed);
  }
});

test('failed vector round trip cannot commit a migration', async () => {
  const run = migrationFixture();
  const client = await open(run, 'migrator');
  last.vector = '[1,2,4]';
  await assert.rejects(db.migrate(client, run, () => {}));
  assert.equal(last.calls.at(-1)?.sql, 'ROLLBACK');
});
