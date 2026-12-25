/**
 * Live transport smoke for the managed host (feature 003, T038 evidence).
 *
 * Proves the @vercel/sandbox 5.4.1 transport path the host adapters rely on,
 * end to end, against the real provider:
 *   create (pinned image, amd64, non-persistent, custom network policy)
 *   -> mkdir -> writeFiles (nested path, executable mode)
 *   -> readFile round-trip -> sudo command with empty env (cmdId/exit/stdout/stderr)
 *   -> provider command inventory (via `vercel api`, including the provider-internal
 *      tar command emitted by writeFiles)
 *   -> deny-all policy update -> stop (final session state) -> session/snapshot inventory
 *   -> delete -> post-removal absence (404 + empty inventories).
 *
 * Run from the repository root after `npm ci` in ops/review:
 *   node ops/review/host/tests/sdk-smoke.ts
 * Exits 0 only when every observation matches the expected shape.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { Sandbox } from '@vercel/sandbox';
import { resolveCredentials } from '../vercel-auth.ts';

const run = promisify(execFile);
const PROJECT_ID = 'prj_QA7qjF0H4M9rwVb4sPJlgsK7IQc0';
const IMAGE =
  'vercel/sandbox/node@sha256:38e81e1550943713766c41299957532bc25453430e29d026988ee12754a7ebb4';
const name = `turas-smoke-${Date.now().toString(36)}`;
const signal = AbortSignal.timeout(240_000);
const out: Record<string, unknown> = { name };

async function cliGet(path: string): Promise<unknown> {
  const { stdout } = await run(
    'vercel',
    ['api', '--raw', '--dangerously-skip-permissions', '-X', 'GET', path],
    { signal, maxBuffer: 8 * 1024 * 1024 },
  );
  return JSON.parse(stdout);
}

const credentials = await resolveCredentials(process.cwd());
assert.equal(credentials.projectId, PROJECT_ID);

try {
  // 1. Create with the adopted qualification's pinned image and policy.
  const sandbox = await Sandbox.create({
    name,
    ...credentials,
    image: IMAGE,
    architecture: 'amd64',
    timeout: 300_000,
    persistent: false,
    networkPolicy: { allow: ['registry.npmjs.org'] },
    signal,
  });
  const session = sandbox.currentSession();
  assert.match(session.sessionId, /^sbx_[a-zA-Z0-9]{12,64}$/);
  assert.equal(sandbox.name, name);
  assert.equal(sandbox.image, IMAGE);
  assert.equal(sandbox.architecture, 'amd64');
  assert.equal(sandbox.persistent, false);
  out.create = { sessionId: session.sessionId, status: session.status };

  // 2. Workspace and upload (nested path, executable mode preserved).
  await session.mkDir('/opt/turas', { signal });
  await session.writeFiles(
    [
      { path: '/opt/turas/hello.txt', content: Buffer.from('smoke\n') },
      {
        path: '/opt/turas/scripts/baseline/probe.sh',
        content: Buffer.from('#!/bin/bash\necho sdk-smoke\n'),
        mode: 0o755,
      },
    ],
    { signal },
  );

  // 3. Read-back round trip.
  const read = await session.readFileToBuffer({ path: '/opt/turas/hello.txt' });
  assert.equal(read?.toString(), 'smoke\n');
  out.readback = { bytes: read?.length };

  // 4. Guest-style command: sudo, explicit empty env, waited, logged.
  const cmd = await sandbox.runCommand({
    cmd: '/bin/bash',
    args: ['scripts/baseline/probe.sh'],
    cwd: '/opt/turas',
    sudo: true,
    env: {},
    signal,
  });
  assert.match(cmd.cmdId, /^cmd_[a-zA-Z0-9]{12,64}$/);
  assert.equal(cmd.exitCode, 0);
  assert.equal(await cmd.stdout(), 'sdk-smoke\n');
  assert.equal(await cmd.stderr(), '');
  out.command = { id: cmd.cmdId, exitCode: cmd.exitCode, durationMs: cmd.durationMs };

  // 5. Provider command inventory: the host command plus the provider-internal
  //    tar command emitted by writeFiles; nothing else.
  const listing = (await cliGet(
    `/v2/sandboxes/sessions/${session.sessionId}/cmd?project=${PROJECT_ID}&name=${name}`,
  )) as { commands: { id: string; name: string }[] };
  const ids = listing.commands.map((c) => c.id);
  assert.ok(ids.includes(cmd.cmdId), 'host command present in provider inventory');
  const internal = listing.commands.filter((c) => c.id !== cmd.cmdId);
  assert.ok(
    internal.every((c) => c.name === 'tar'),
    `only provider-internal commands remain: ${JSON.stringify(internal.map((c) => c.name))}`,
  );
  out.inventory = { total: ids.length, internal: internal.length };

  // 6. Deny-all update, observed through a fresh authenticated read. The
  // SDK's NetworkPolicy is a string union for the blanket modes.
  await session.update({ networkPolicy: 'deny-all' }, { signal });
  const inspected = await Sandbox.get({ name, ...credentials, signal });
  const policy = inspected.currentSession().networkPolicy;
  assert.equal(policy, 'deny-all');
  out.deny = { policy };

  // 7. Stop: final session state must carry stoppedAt and usage.
  const stopped = await sandbox.stop({ signal });
  assert.equal(stopped.id, session.sessionId);
  assert.equal(stopped.status, 'stopped');
  assert.ok(Number.isSafeInteger(stopped.stoppedAt));
  out.stop = { stoppedAt: stopped.stoppedAt, status: stopped.status };

  // 8. Per-sandbox inventories: the session appears stopped; no snapshots.
  const sessions = await sandbox.listSessions({ limit: 50, signal });
  const found = sessions.sessions.find((s) => s.id === session.sessionId);
  assert.ok(found && found.status === 'stopped' && found.stoppedAt);
  const snapshots = await sandbox.listSnapshots({ limit: 50, signal });
  assert.equal(snapshots.snapshots.length, 0);
  out.retirement = { sessions: sessions.sessions.length, snapshots: snapshots.snapshots.length };

  // 9. Delete, then prove absence everywhere.
  await sandbox.delete({ signal });
  await assert.rejects(
    () => Sandbox.get({ name, ...credentials, signal }),
    /404|not found/i,
  );
  const history = await cliGet(
    `/v2/sandboxes/sessions?project=${PROJECT_ID}&name=${name}&limit=50`,
  );
  assert.equal((history as { sessions: unknown[] }).sessions.length, 0);
  out.removed = true;

  console.log(JSON.stringify({ ok: true, ...out }, null, 2));
  process.exitCode = 0;
} catch (error) {
  console.error(
    JSON.stringify(
      { ok: false, name, error: String(error), stack: error instanceof Error ? error.stack : undefined },
      null,
      2,
    ),
  );
  // Best-effort cleanup so a failed smoke never leaves a running sandbox.
  try {
    await Sandbox.get({ name, ...credentials, signal: AbortSignal.timeout(10_000) }).then((s) =>
      s.delete({ signal: AbortSignal.timeout(30_000) }),
    );
  } catch {
    /* already gone */
  }
  process.exitCode = 1;
}