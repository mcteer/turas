import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { type ManagedPorts, runManaged } from '../managed.ts';
import { initializeRecords, openRecords, preflightId } from '../records.ts';
import { dispatchBinding } from '../release.ts';
import { epoch, fixture } from './ci-fixture.ts';

const hash = (b: string | Uint8Array) => createHash('sha256').update(b).digest('hex');
export function managedFixture(t: TestContext, ref?: string, omit?: string, attempt = 1) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'managed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = join(root, 'ledger'),
    anchor = join(root, 'checkpoint');
  initializeRecords(ledger, anchor);
  const reopen = () => openRecords(ledger, anchor);
  const f = fixture(attempt);
  const { approved, receipt, provider } = f;
  if (ref !== undefined) approved.candidate.repository = 'mcteer/turas';
  const plan = f.boundary.plan;
  approved.ref = receipt.ref = ref ?? `refs/heads/ci/managed/${'7'.repeat(64)}`;
  const files = [
    '.github/dependabot.yml',
    'scripts/baseline/ci-bootstrap.sh',
    'scripts/baseline/ci-dependencies.sh',
    'src/example.ts',
    'vercel.json',
  ]
    .filter((path) => path !== omit)
    .map((path) => ({
      path,
      content: Buffer.from('fixture'),
    }));
  const manifest = files.map((x) => [x.path, hash(x.content)]);
  const projection = hash(JSON.stringify(manifest)),
    controls = hash(JSON.stringify(manifest.filter(([path]) => path !== 'src/example.ts')));
  approved.candidate.projection = receipt.projection = f.summary.projection = projection;
  approved.controls = receipt.controls = f.summary.controls = controls;
  const stdout = `TURAS_CI_V2 ${JSON.stringify(f.summary)}\n`;
  for (const c of receipt.commands) c.args.splice(2, 2, projection, controls);
  receipt.commands[1].output = hash(stdout);
  provider.commands = structuredClone(receipt.commands);
  const operation = hash('one dispatch');
  const request = {
    approved,
    plan,
    challenge: receipt.challenge,
    requestedAt: epoch + 5001,
    operation,
  };
  const {
    invocationId: _,
    candidate: { pr: __, ...candidate },
    ...pin
  } = approved;
  const binding = dispatchBinding({ ...pin, candidate }, preflightId(candidate));
  const records = reopen();
  const budget = { unit: 'attempts' as const, limit: 1, scope: 'test' };
  records.reserveNative(operation, binding, 1, budget);
  const events: string[] = [];
  const { id } = receipt.session;
  let deny = false;
  const commands: string[] = [];
  const ports: ManagedPorts = {
    records,
    now: () => epoch + 6900,
    admission: async () => structuredClone(request),
    files: async () => files,
    create: async (name, configuration) => {
      assert.deepEqual(configuration, plan);
      events.push('create');
      receipt.session.name = provider.sessions[0].name = name;
      return id;
    },
    inspect: async (name) => ({
      id,
      name,
      projectId: plan.projectId,
      image: plan.image,
      architecture: 'amd64',
      persistent: false,
      timeout: plan.timeout,
      writers: [plan.writer],
      commands: [...commands],
      policy: deny ? { mode: 'deny-all' } : { mode: 'custom', allowedDomains: plan.allow },
      mounts: [],
      ports: [],
      credentials: [],
      snapshots: [],
      environment: {},
      resumed: false,
    }),
    upload: async (s, rows) => {
      assert.equal(s, id);
      assert.deepEqual(
        rows.map((x) => x.path),
        files.map((x) => `/opt/turas/${x.path}`),
      );
      events.push('upload');
    },
    command: async (s, c) => {
      assert.equal(s, id);
      const i = commands.length;
      assert.deepEqual(c, {
        name: '/bin/bash',
        cwd: '/opt/turas',
        sudo: true,
        env: {},
        args: [
          'scripts/baseline/ci-dependencies.sh',
          i ? '--verify' : '--prepare',
          projection,
          controls,
        ],
      });
      assert.equal(deny, i === 1);
      events.push(i ? 'verify' : 'prepare');
      const command = receipt.commands[i];
      commands.push(command.id);
      return { id: command.id, exitCode: 0, stdout: i ? stdout : '', stderr: '' };
    },
    deny: async (s) => {
      assert.equal(s, id);
      events.push('deny');
      deny = true;
    },
    retire: async (name, session, signal) => {
      signal.throwIfAborted();
      assert.equal(name, receipt.session.name);
      assert(session === null || session === id);
      events.push('retire');
      return { name, remaining: [], snapshots: [] };
    },
    readback: async (name) => {
      assert.equal(name, receipt.session.name);
      assert.equal(events.at(-1), 'retire');
      events.push('readback');
      return structuredClone({ receipt, provider }) as Awaited<
        ReturnType<ManagedPorts['readback']>
      >;
    },
    publish: async (p, digest, status) => {
      assert.equal(p.challenge, request.challenge);
      assert.equal(digest, hash(JSON.stringify(receipt)));
      assert.equal(status, 0);
      events.push('publish');
    },
  };
  const run = (signal?: AbortSignal) => runManaged(request, ports, signal);
  return { f, events, files, request, ports, run, reopen, operation, binding, budget };
}
