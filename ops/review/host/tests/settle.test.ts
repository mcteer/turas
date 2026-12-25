/**
 * Native reservation settlement test (feature 003, T038 repeat campaign).
 *
 * Quickstart §3.2 requires "fresh and repeated success for the exact frozen
 * final commit" with the repeat issued as an authorized native rerun. The
 * budget layer already models this (records.test.ts native-ci scope, limit 2:
 * a settled attempt frees exactly one further reservation). The host driver
 * must therefore (1) budget two attempts per head scope and (2) settle the
 * count-only reservation when the run reaches its terminal published
 * observation, binding settlement to the dispatch identity, the terminal
 * receipt digest and the independent shutdown (retirement) observation.
 *
 * Before the fix the driver reserved limit 1 and never settled, so every head
 * stayed quarantined after one attempt and the mandated repeat could not
 * reserve. An unsettled (uncertain) attempt must still quarantine its head.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { inventoryForCi } from '../../../../scripts/baseline/ci-setup.ts';
import { managedReceiptDigest } from '../../ci.ts';
import type { StatusPorts } from '../../managed-status.ts';
import { openRecords } from '../../records.ts';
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
 * contract (mirrors publish.test.ts: receipt event order equals call order). */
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
      return { sessionId, createdAt: now(), startedAt: now(), writer: configuration.writer };
    },
    async upload(id, _files, _signal) {
      assert.equal(id, sessionId);
    },
    async command(id, command, _signal) {
      assert.equal(id, sessionId);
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

test('a published run settles its native reservation so the authorized repeat can reserve', async (t) => {
  const store = makeStore(t);
  const { head, projection, controls } = headFingerprints(t);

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
  f.messages = () => [`TURAS_CI_REQUEST_V1 ${challenge} ${projection}`];

  const request = buildRequest({ head, projection, controls, requestedAt: epoch + 5001 });
  request.plan = structuredClone(f.boundary.plan);
  request.approved.invocationId = f.receipt.invocationId;
  request.approved.teamId = f.receipt.teamId;
  request.approved.ref = ref;
  request.approved.tools = { ...f.approved.tools };
  request.approved.suites = { ...f.approved.suites };
  request.approved.qualification = managedReceiptDigest(request.plan);
  request.challenge = challenge;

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
    const parsed = new URL(url);
    parsed.searchParams.delete('teamId');
    return response(
      200,
      structuredClone(f.read(parsed.pathname + parsed.search)),
    ) as unknown as typeof fetch;
  }) as unknown as typeof fetch;

  saveGrant(store, request, now);
  const result = await runHostDriver({
    store,
    repository: repoRoot,
    cwd: repoRoot,
    githubToken: async () => 'tok',
    now,
    credentials: { token: 'vt', teamId: 'team_test', projectId: 'prj_test' },
    transport: scriptedTransport(request.plan as never, now, stdout),
    fetchImpl,
    status,
  });
  assert.equal(result.state, 'published');

  // The count-only settlement binds the terminal receipt digest and the
  // independent shutdown observation to the dispatch identity.
  const records = openRecords(store.ledgerPath, store.checkpointPath);
  const effect = records.effect(request.operation, 'native');
  assert.equal(effect?.state, 'confirmed');
  assert.equal(effect?.counted, true);
  assert.ok(result.state === 'published');
  // Receipts are globally unique across effects; the native settlement
  // charges the terminal result record, not the publication receipt digest.
  assert.equal(effect?.receipt, createHash('sha256').update(JSON.stringify(result)).digest('hex'));

  // The head scope now admits exactly one further attempt: the authorized
  // native rerun (quickstart §3.2). A third attempt requires a new head.
  const scope = `managed.${head}`;
  assert.equal(records.remaining(scope), 1);
  records.reserveNative('9'.repeat(64), '8'.repeat(64), 1, {
    unit: 'attempts',
    limit: 2,
    scope,
  });
  assert.equal(records.remaining(scope), 0);
  assert.throws(() =>
    records.reserveNative('7'.repeat(64), '6'.repeat(64), 1, { unit: 'attempts', limit: 2, scope }),
  );
});
