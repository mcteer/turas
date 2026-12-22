import { X509Certificate } from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs/promises';
import { type ConnectionOptions, checkServerIdentity, type TLSSocket } from 'node:tls';
import type { Client, ClientConfig } from 'pg';
import { type Session, verifySession } from './admission.ts';
import { requireCondition as ensure, type Role, type Run, sha } from './run.ts';

// Check effective rights (including PUBLIC). A role membership can confer SET ROLE even
// when its privileges aren't inherited. Check every required right separately: PostgreSQL
// treats comma-separated privilege lists as OR, not AND.
const sessionSQL = `
  SELECT current_database() AS database, session_user AS "sessionUser", current_user AS "currentUser",
    current_setting('server_version_num')::int / 10000 AS postgres,
    NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
    AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = r.oid OR roleid = r.oid)
    AND has_database_privilege(current_database(), 'CREATE') = ($1 = 'migrator')
    AND NOT has_database_privilege(current_database(), 'TEMP')
    AND NOT EXISTS (SELECT FROM pg_namespace n WHERE has_schema_privilege(n.oid, 'CREATE')
      AND NOT ($1 = 'migrator' AND (n.nspname = 'baseline' OR (n.nspname = 'public' AND $2))))
    AND ($1 = 'migrator' OR (
      has_schema_privilege(to_regnamespace('baseline'), 'USAGE')
      AND NOT EXISTS (
        SELECT FROM unnest(ARRAY['samples','jobs','assignments','history']) AS t(name)
        CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) AS p(priv)
        LEFT JOIN pg_class c ON c.relnamespace = to_regnamespace('baseline') AND c.relname = t.name
        WHERE c.oid IS NULL OR c.relkind <> 'r' OR c.relowner = r.oid
          OR has_table_privilege(c.oid, priv || ' WITH GRANT OPTION')
          OR has_table_privilege(c.oid, priv) <> (priv = 'SELECT' OR
            ($1 = 'worker' AND t.name <> 'history' AND priv IN ('INSERT','UPDATE','DELETE')))
          OR has_any_column_privilege(c.oid, 'REFERENCES, SELECT WITH GRANT OPTION, INSERT WITH GRANT OPTION, UPDATE WITH GRANT OPTION')
          OR (($1 = 'reader' OR t.name = 'history') AND has_any_column_privilege(c.oid, 'INSERT, UPDATE'))
      )
    )) AS "leastPrivilege"
  FROM pg_roles r WHERE rolname = current_user`;

// The owner starts this runner with --network none and one container-specific
// --add-host entry. Never add its trust anchor to the process or cloud trust store.
export async function localTLS(host: string, fingerprint?: string): Promise<ConnectionOptions> {
  const addresses = await dns.lookup(host, { all: true });
  ensure(
    addresses.length === 1 && addresses[0].family === 4 && addresses[0].address === '127.0.0.1',
  );
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const file = await fs.open('/etc/turas/server.crt', O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const st = await file.stat();
    ensure(
      st.isFile() &&
        st.uid === 0 &&
        st.nlink === 1 &&
        (st.mode & 0o022) === 0 &&
        st.size > 0 &&
        st.size <= 16384,
    );
    const bytes = await file.readFile();
    ensure(bytes.length === st.size);
    const pin = new X509Certificate(bytes);
    if (fingerprint !== undefined) ensure(sha(pin.raw) === fingerprint);
    const ca = pin.toString();
    ensure(
      bytes.toString('utf8').trim() === ca.trim() &&
        pin.issuer === pin.subject &&
        pin.verify(pin.publicKey),
    );
    return {
      servername: host,
      rejectUnauthorized: true,
      ca,
      checkServerIdentity(name, peer) {
        // Even a certificate signed by the mounted key is not the approved leaf.
        if (name !== host || !pin.raw.equals(peer.raw))
          return Error('unexpected local database certificate');
        return checkServerIdentity(name, peer);
      },
    };
  } finally {
    await file.close();
  }
}

async function session(client: Client, run: Run, role: Role) {
  run.check();
  const socket = client.connection.stream as TLSSocket & { servername: string };
  if (run.target.project === 'orbstack') ensure(socket.remoteAddress === '127.0.0.1');
  const { rows } = await client.query<Session>(sessionSQL, [
    role,
    run.operations.includes('extension'),
  ]);
  ensure(rows.length === 1);
  verifySession(run.target, role, {
    ...rows[0],
    host: socket.servername,
    tls: socket.authorized === true && socket.encrypted === true,
  });
  run.check();
}

/** Only admitted bindings reach pg. Do not let driver environment defaults add options. */
export async function open(run: Run, role: Role): Promise<Client> {
  return checkout(run, role, async (config) => {
    const { Client } = await import('pg');
    return new Client(config);
  });
}

/** Isolate driver construction so offline contracts can exercise the real session checks. */
export async function checkout(
  run: Run,
  role: Role,
  create: (config: ClientConfig) => Client | Promise<Client>,
  additionalKeys: readonly string[] = [],
): Promise<Client> {
  run.check();
  // pg selects its native driver at import time. Synthetic keys can only add refusals.
  const keys = [...Object.keys(process.env), ...additionalKeys];
  ensure(!keys.some((key) => key === 'NODE_PG_FORCE_NATIVE' || key.startsWith('PG')));
  const { host, database, roles } = run.target;
  const password = run.credentials[role];
  ensure(password && host && database && roles[role]);
  const client = await create({
    host,
    database,
    user: roles[role],
    password,
    port: 5432,
    ssl:
      run.target.project === 'orbstack'
        ? await localTLS(host)
        : { servername: host, rejectUnauthorized: true },
    options: '-c search_path=pg_catalog',
    connectionTimeoutMillis: 5000,
    statement_timeout: 10000,
    lock_timeout: 5000,
    idle_in_transaction_session_timeout: 15000,
    query_timeout: 15000,
  });
  client.on('error', () => {
    void client.end().catch(() => {});
  });
  try {
    run.check();
    await client.connect();
    await session(client, run, role);
    return client;
  } catch {
    await client.end();
    throw Error('storage session refused');
  }
}

/** Revalidate on reuse, including before replay and delivery. */
export async function recheck(client: Client, run: Run, role: Role): Promise<void> {
  try {
    await session(client, run, role);
  } catch {
    await client.end();
    throw Error('storage session refused');
  }
}

/** The caller owns a successful checkout. Never retry a possibly acknowledged commit. */
export async function transaction<T>(
  client: Client,
  run: Run,
  role: Role,
  fn: () => Promise<T>,
): Promise<T> {
  let begun = false;
  try {
    run.check();
    await client.query('BEGIN');
    begun = true;
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [run.run]);
    await session(client, run, role);
    const value = await fn();
    await session(client, run, role);
    run.check();
    const result = await client.query('COMMIT');
    begun = false;
    ensure(result.command === 'COMMIT');
    return value;
  } catch (error) {
    try {
      if (begun) await client.query('ROLLBACK');
    } finally {
      await client.end();
    }
    throw error;
  }
}
