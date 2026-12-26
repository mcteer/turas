/**
 * Host publish-path regression test (feature 003, cycles 5–6 live failures).
 *
 * Drives the full managed window through the real host wiring — driver,
 * vercel-ports state machine, real store, real verifyManaged/publishReceipt —
 * against an offline scripted transport and provider fake. The contract it
 * pins: the host MUST retain the readback evidence ({plan, receipt, provider})
 * under the challenge before the publish phase, because github-status
 * authorize() reloads exactly that store entry. Before the retention fix the
 * run settled as `uncertain` with 'Inconclusive CI evidence' inside
 * publishReceipt.current(); after it, the run publishes and signs once.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { inventoryForCi } from '../../../../scripts/baseline/ci-setup.ts';
import { managedReceiptDigest } from '../../ci.ts';
import type { StatusPorts } from '../../managed-status.ts';
import { epoch, fixture } from '../../tests/ci-fixture.ts';
import { saveGrant } from '../admission.ts';
import { runHostDriver } from '../driver.ts';
import type { SandboxTransport } from '../transport.ts';
import { buildRequest, FIXED_NOW, makeStore, response } from './host-fixture.ts';

const repoRoot = resolve(import.meta.dirname, '../../..', '..');

/** The public fingerprints of the real HEAD tree, computed the same way the
 * host materializes it (git archive, never the working tree). */
function headFingerprints(t: TestContext): { head: string; projection: string; controls: string } {
  const head = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
  }).trim();
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'host-archive-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tree = join(root, 'tree');
  mkdirSync(tree, { recursive: true, mode: 0o700 });
  const tar = execFileSync('git', ['-C', repoRoot, 'archive', '--format=tar', 'HEAD'], {
    cwd: repoRoot,
    maxBuffer: 64 * 1024 * 1024,
  });
  execFileSync('tar', ['-x', '-C', tree], { input: tar });
  const inventory = inventoryForCi(tree);
  return { head, projection: inventory.projection, controls: inventory.controls };
}

/** One scripted sandbox session satisfying every vercel-ports observation
 * contract. Every timestamp derives from the shared monotonic clock so the
 * receipt event order equals the call order, which is what verifyManaged's
 * non-decreasing event chain requires. */
function scriptedTransport(
  plan: { projectId: string; image: string; timeout: number; allow: string[]; writer: string },
  now: () => number,
  verifyStdout: string,
): SandboxTransport {
  let sessionId: string | null = null;
  let name: string | null = null;
  let denied = false;
  let removed = false;
  const commands: { id: string; name: string; exitCode: number }[] = [];
  const unexpected = (method: string): never => {
    throw Error(`unexpected transport call: ${method}`);
  };
  return {
    user: () => unexpected('user'),
    async create(createdName, configuration, _signal) {
      assert.deepEqual(configuration, plan);
      name = createdName;
      sessionId = 'sbx_12345678901234';
      return {
        sessionId,
        createdAt: now(),
        startedAt: now(),
        writer: configuration.writer,
      };
    },
    async upload(id, _files, _signal) {
      assert.equal(id, sessionId);
    },
    async command(id, command, _signal) {
      assert.equal(id, sessionId);
      assert.equal(command.name, '/bin/bash');
      assert.equal(command.cwd, '/opt/turas');
      assert.equal(command.sudo, true);
      const index = commands.length;
      assert.equal(command.args[0], 'scripts/baseline/ci-dependencies.sh');
      assert.equal(command.args[1], index ? '--verify' : '--prepare');
      const result = {
        id: `cmd_1234567890123${index}`,
        startedAt: now(),
        durationMs: 1,
        exitCode: 0,
        stdout: index ? verifyStdout : '',
        stderr: '',
      };
      commands.push({ id: result.id, name: '/bin/bash', exitCode: 0 });
      return result;
    },
    async listCommands(observedSessionId, _signal) {
      assert.equal(observedSessionId, sessionId);
      return structuredClone(commands);
    },
    async deny(id, _name, _signal) {
      assert.equal(id, sessionId);
      denied = true;
    },
    async observe(observedName, _signal) {
      assert.equal(observedName, name);
      if (removed) return { removed: true, session: null, history: [], snapshots: [] };
      return {
        removed: false,
        session: {
          id: sessionId,
          name,
          projectId: plan.projectId,
          image: plan.image,
          architecture: 'amd64',
          persistent: false,
          timeout: plan.timeout,
          status: 'running',
          networkPolicy: denied
            ? { mode: 'deny-all' }
            : { mode: 'custom', allowedDomains: [...plan.allow] },
        },
        history: [],
        snapshots: [],
      };
    },
    async stop(_sessionId, _name, _signal) {
      return now();
    },
    async remove(_name, _signal) {
      removed = true;
    },
  } as SandboxTransport;
}

test('the host retains readback evidence so publish re-authorizes against it', (t) => publish(t));

test('an approved 15-minute run can publish after 14 minutes', (t) => publish(t, 840_000));

async function publish(t: TestContext, elapsed = 0) {
  const store = makeStore(t);
  const { head, projection, controls } = headFingerprints(t);

  // Align the offline provider fixture with the real HEAD identity, the
  // generated signing key's managed ref and the host request shape.
  const f = fixture();
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const { x } = publicKey.export({ format: 'jwk' });
  assert.ok(x);
  const ref = `refs/heads/ci/managed/${Buffer.from(x, 'base64url').toString('hex')}`;
  const challenge = f.receipt.challenge;
  f.approved.candidate.head = f.receipt.head = head;
  f.approved.candidate.projection = f.receipt.projection = f.summary.projection = projection;
  f.approved.controls = f.receipt.controls = f.summary.controls = controls;
  f.invocation.commitSha = head;
  f.tree.repositories.opaque = { owner: 'mcteer', name: 'turas' };
  for (const row of [f.invocation, ...f.history]) {
    row.status = 'jobs_on_hive_dispatched';
    row.ref = ref;
    row.commitSha = head;
    Reflect.deleteProperty(row, 'completed');
    Reflect.deleteProperty(row, 'runConclusion');
  }
  for (const run of [f.job.run, f.task.run]) Reflect.deleteProperty(run, 'completed');
  // Only the request line exists while the run is live; a result line would
  // make activeManagedRequest reject the still-pending attempt.
  f.messages = () => [`TURAS_CI_REQUEST_V1 ${challenge} ${projection}`];

  const request = buildRequest({ head, projection, controls, requestedAt: epoch + 5001 });
  // The fixture plan is the only shape checkManagedPlan accepts offline
  // (fingerprinted reference, pinned sandbox image, allowlisted egress).
  request.plan = structuredClone(f.boundary.plan);
  if (elapsed) {
    request.plan.timeout = 900_000;
    request.approved.expires = FIXED_NOW + 1_000_000;
  }
  request.approved.invocationId = f.receipt.invocationId;
  request.approved.teamId = f.receipt.teamId;
  request.approved.ref = ref;
  request.approved.tools = { ...f.approved.tools };
  request.approved.suites = { ...f.approved.suites };
  request.approved.qualification = managedReceiptDigest(request.plan);
  request.challenge = challenge;

  // The verify stage stdout must be the exact summary line verifyManaged
  // rebuilds from the aligned receipt.
  const stdout = `TURAS_CI_V2 ${JSON.stringify(f.summary)}\n`;

  let tick = FIXED_NOW + 5000;
  const now = () => (tick += 10);
  const rows: Record<string, unknown>[] = [];
  const status: StatusPorts = {
    key: privateKey,
    scope: async (scopedRef: string, _signal: AbortSignal) => {
      assert.equal(scopedRef, ref);
      return { repositoryId: 1504831682, ref, head, writer: 14141920, exclusive: true };
    },
    // The exact github-status contract: reload the retained evidence.
    authorize: async (pin, _signal: AbortSignal) => store.loadEvidence(pin.challenge),
    read: async (_head: string, _signal: AbortSignal) => structuredClone(rows),
    post: async (sha: string, body, _signal: AbortSignal) => {
      assert.equal(sha, head);
      rows.push({
        ...body,
        id: 91,
        creator: { id: 14141920 },
        target_url: null,
        url: `https://api.github.com/repos/mcteer/turas/statuses/${head}`,
      });
    },
  };

  const fetchImpl = (async (url: string) => {
    // vercelGet appends ?teamId; f.read routes on the documented provider
    // paths, so strip that transport detail and keep the original query.
    const parsed = new URL(url);
    parsed.searchParams.delete('teamId');
    return response(
      200,
      structuredClone(f.read(parsed.pathname + parsed.search)),
    ) as unknown as typeof fetch;
  }) as unknown as typeof fetch;

  const transport = scriptedTransport(request.plan as never, now, stdout);
  if (elapsed) {
    // AbortSignal.timeout uses internal timers, so fake its clock explicitly.
    const deadlines: { at: number; controller: AbortController }[] = [];
    t.mock.method(AbortSignal, 'timeout', (delay: number) => {
      const controller = new AbortController();
      deadlines.push({ at: tick + delay, controller });
      return controller.signal;
    });
    const command = transport.command;
    transport.command = async (...args) => {
      if (args[1].args[1] === '--verify') {
        tick += elapsed;
        for (const deadline of deadlines) if (deadline.at <= tick) deadline.controller.abort();
      }
      return command(...args);
    };
  }
  saveGrant(store, request, now);
  const result = await runHostDriver({
    store,
    repository: repoRoot,
    cwd: repoRoot,
    githubToken: async () => 'tok',
    now,
    credentials: { token: 'vt', teamId: 'team_test', projectId: 'prj_test' },
    transport,
    fetchImpl,
    status,
  });
  assert.equal(result.state, 'published');
  assert.equal(result.status, 0);
  assert.ok(tick >= FIXED_NOW + elapsed);
  // The retained evidence served the publish phase; the driver's terminal
  // result record remains the store's final body for the challenge.
  const retained = store.loadEvidence(challenge);
  assert.ok(retained && typeof retained === 'object', 'evidence missing after the run');
}
