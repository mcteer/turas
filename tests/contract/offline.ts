import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readScoped } from '../../src/server/operation.ts';
import { validateEnvelopeMetadata, verifySession } from '../integration/admission.ts';
import { type CleanupAdapter, cleanup } from '../integration/cleanup.ts';
import { jobFor } from '../integration/fixtures.ts';
import { initialize } from '../integration/migrate.ts';
import {
  requireCondition as ensure,
  type Grant,
  type Job,
  operations,
  type Request,
  sha,
  type Target,
} from '../integration/run.ts';
import type { JobStore } from '../integration/worker.ts';

const admit = (request: unknown, grant: unknown) =>
  validateEnvelopeMetadata({ request, grant, credentialRoot: '/synthetic/credentials' });

// No pg client, filesystem adapter, external authority or real proof can originate here.
function fixedTarget(id: string): Target {
  return {
    id,
    kind: 'dedicated-test',
    project: 'fixture',
    branch: `br-${id}`,
    endpoint: `ep-${id}`,
    host: `ep-${id}.fixture.neon.tech`,
    database: `db_${id}`,
    pooled: false,
    tls: 'verify-full',
    roles: { migrator: 'schema_owner', worker: 'operator', reader: 'limited' },
    root: `/synthetic/${id}/files`,
    journal: `/synthetic/${id}/journal`,
  };
}
type Fault = 'migration' | 'insert' | 'receipt-unavailable' | 'partial-cleanup' | 'foreign-file';
type Row = { job: Job; status: string; receipt: string | null };
export function offline() {
  const target = fixedTarget('a');
  const request: Request = { run: 'run-a', name: 'recovery-a', actor: 'operator', target };
  const grant: Grant = {
    run: request.run,
    name: request.name,
    actor: request.actor,
    version: 1,
    id: 'grant',
    revision: 1,
    expires: Date.now() + 60_000,
    uid: 42,
    operations: [...operations['recovery-a']],
    aliases: { A: target, B: fixedTarget('b') },
    verified: ['fresh-a', 'fresh-b'],
    isolatedHost: target.host,
    input: sha('input'),
    manifest: { version: 1, digest: sha('manifest') },
    start: 'start-a',
    assignmentRevision: 1,
    nextAssignmentRevision: 2,
  };
  const effects = { connections: 0, writes: 0, files: 0 };
  const session = {
    database: target.database,
    host: target.host,
    currentUser: target.roles.worker,
    sessionUser: target.roles.worker,
    tls: true,
    postgres: 18,
    leastPrivilege: true,
  };
  const files = new Set<string>();
  const rows = new Map<string, Row>();
  const controls = { run: 'other-run', sample: 'sample-1', file: 'unrelated', migration: 1 };
  let active = true;
  let tail = Promise.resolve();
  const store: JobStore = {
    async prepare(job) {
      ensure(files.has(job.fileId));
    },
    async authorize() {
      ensure(active && grant.expires > Date.now());
    },
    async locked(job, effect) {
      const previous = tail;
      const lock = Promise.withResolvers<void>();
      tail = lock.promise;
      await previous;
      try {
        const row = rows.get(job.key);
        ensure(row && h.fault !== 'receipt-unavailable');
        const staged = structuredClone(row);
        const result = await effect(staged, async (receipt) => {
          staged.status = 'completed';
          staged.receipt = receipt;
        });
        if (row.status !== staged.status) {
          rows.set(job.key, staged);
          h.commits++;
          effects.writes++;
        }
        return result;
      } finally {
        lock.resolve();
      }
    },
  };
  const adapter: CleanupAdapter = {
    check() {
      ensure(grant.expires > Date.now());
    },
    async exclusive(effect) {
      await tail;
      await effect();
    },
    async verifyOwners() {
      ensure(h.fault !== 'foreign-file');
    },
    journal(pending) {
      h.pending = pending;
    },
    async removeRows() {
      ensure(h.pending);
      rows.clear();
      effects.writes++;
    },
    removeFiles() {
      ensure(h.pending);
      files.clear();
      effects.files++;
      ensure(h.fault !== 'partial-cleanup');
    },
    async verifyClean() {
      ensure(!files.size && !rows.size);
    },
  };
  const h = {
    request,
    grant,
    effects,
    session,
    files,
    rows,
    controls,
    store,
    cleanup: adapter,
    fault: undefined as Fault | undefined,
    commits: 0,
    pending: false,
    initialized: false,
    receipts: () => Array.from(rows.values()).flatMap((row) => (row.receipt ? [row.receipt] : [])),
    status: (job: Job) => rows.get(job.key)?.status,
    revoke() {
      active = false;
    },
    expire() {
      grant.expires = 0;
    },
    renewCleanup() {
      grant.revision++;
      grant.expires = Date.now() + 60_000;
    },
    async migrate(): Promise<void> {
      await initialize(
        async () => {
          ensure(!h.initialized);
        },
        async () => {
          ensure(h.fault !== 'migration');
          h.initialized = true;
        },
      );
    },
    async seed(): Promise<Job> {
      if (!h.initialized) await h.migrate();
      const job = jobFor(request.run, randomUUID());
      files.add(job.fileId);
      effects.files++;
      ensure(h.fault !== 'insert');
      rows.set(job.key, { job, status: 'queued', receipt: null });
      effects.writes++;
      return job;
    },
    async reset(input: unknown, authority: unknown) {
      admit(input, authority);
      effects.connections++;
      verifySession(target, 'worker', session);
      await cleanup(adapter);
    },
  };
  return h;
}

/** A refusal counts only if the injected effect boundary independently observed no mutations. */
export async function denials() {
  const h = offline();
  const { request, grant } = h;
  for (const bad of [
    undefined,
    {},
    { ...grant, expires: 0 },
    { ...grant, operations: ['read'] },
    { ...grant, aliases: { A: request.target, B: request.target } },
  ])
    await assert.rejects(h.reset(request, bad));
  for (const patch of [
    { run: 'other' },
    { actor: 'unassigned' },
    { name: 'reset' },
    { target: { ...request.target, roles: { ...request.target.roles, worker: 'wrong_role' } } },
  ])
    await assert.rejects(h.reset({ ...request, ...patch }, grant));
  let lookups = 0;
  const key = jobFor(request.run, randomUUID());
  const denial = await readScoped(
    { ...key, workspace: 'W2' },
    {
      async authorize(binding) {
        return binding.workspace === key.workspace && binding.actor === key.actor;
      },
      async lookup() {
        lookups++;
        return null;
      },
      read() {
        throw Error('unexpected file read');
      },
      verify() {
        throw Error('unexpected file access');
      },
    },
  );
  assert.deepEqual(denial, { status: 'unavailable' });
  assert.equal(lookups, 0);
  for (const patch of [
    { kind: 'live' },
    { kind: 'shared' },
    { kind: 'unknown' },
    { pooled: true },
    { tls: 'disable' },
    { root: '../escape' },
    { host: 'unknown.invalid' },
  ]) {
    const target = { ...request.target, ...patch };
    await assert.rejects(
      h.reset({ ...request, target }, { ...grant, aliases: { ...grant.aliases, A: target } }),
    );
  }
  assert.deepEqual(h.effects, { connections: 0, writes: 0, files: 0 });
  h.session.currentUser = 'unexpected';
  await assert.rejects(h.reset(request, grant));
  assert.deepEqual(h.effects, { connections: 1, writes: 0, files: 0 });
}
