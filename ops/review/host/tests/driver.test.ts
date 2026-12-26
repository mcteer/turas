/**
 * Driver wiring tests (feature 003). These exercise the full host wiring —
 * grant admission, public-tree materialization at the real candidate head,
 * native budget reservation, scope verification and provider reads — against
 * offline fakes. The deep managed execution itself is covered by
 * tests/managed.test.ts; here the provider 404s so the run must settle as
 * blocked while still proving the one-attempt budget and evidence retention.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { inventoryForCi } from '../../../../scripts/baseline/ci-setup.ts';
import { openRecords } from '../../records.ts';
import { saveGrant } from '../admission.ts';
import { runHostDriver } from '../driver.ts';
import {
  buildRequest,
  FIXED_NOW,
  fakeStatus,
  makeStore,
  notFoundFetch,
  throwingTransport,
} from './host-fixture.ts';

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

test('a missing grant fails closed before any I/O', async (t) => {
  await assert.rejects(
    runHostDriver({
      store: makeStore(t),
      repository: repoRoot,
      cwd: repoRoot,
      githubToken: async () => 'tok',
      now: () => FIXED_NOW,
    }),
    /no active grant/,
  );
});

test('a foreign repository fails closed', async (t) => {
  const store = makeStore(t);
  saveGrant(store, buildRequest({ repository: 'other/application' }), () => FIXED_NOW);
  await assert.rejects(
    runHostDriver({
      store,
      repository: repoRoot,
      cwd: repoRoot,
      githubToken: async () => 'tok',
      now: () => FIXED_NOW,
    }),
    /repository mismatch/,
  );
});

for (const change of ['expired', 'replaced']) {
  test(`a grant ${change} during setup leaves the attempt available`, async (t) => {
    const store = makeStore(t);
    const identity = headFingerprints(t);
    const request = buildRequest(identity);
    let at = FIXED_NOW;
    saveGrant(store, request, () => at);
    const deps = {
      store,
      repository: repoRoot,
      cwd: repoRoot,
      githubToken: async () => 'tok',
      now: () => at,
      credentials: { token: 'vt', teamId: 'team_test', projectId: 'prj_test' },
      transport: throwingTransport(),
      fetchImpl: notFoundFetch,
      status: fakeStatus(identity.head),
    };
    const pending = runHostDriver(deps);
    if (change === 'expired') at = request.approved.expires;
    else saveGrant(store, { ...request, challenge: 'a'.repeat(64) }, () => at);
    assert.equal((await pending).state, 'blocked');
    const records = () => openRecords(store.ledgerPath, store.checkpointPath);
    assert.equal(records().effect(request.operation, 'native'), undefined);
    assert.equal(store.loadEvidence(request.challenge), null);

    // A fresh grant for the same head can still consume the one allowed attempt.
    const fresh = buildRequest({
      ...identity,
      issued: at - 1000,
      requestedAt: at,
      expires: at + 60000,
    });
    saveGrant(store, fresh, () => at);
    assert.equal((await runHostDriver(deps)).state, 'blocked');
    assert.equal(records().effect(fresh.operation, 'native')?.reserved, 1);
  });
}

test('a provider outage blocks the run, charges one attempt and retains evidence', async (t) => {
  const store = makeStore(t);
  const { head, projection, controls } = headFingerprints(t);
  const request = buildRequest({ head, projection, controls });
  saveGrant(store, request, () => FIXED_NOW);
  const deps = {
    store,
    repository: repoRoot,
    cwd: repoRoot,
    githubToken: async () => 'tok',
    now: () => FIXED_NOW,
    credentials: { token: 'vt', teamId: 'team_test', projectId: 'prj_test' },
    transport: throwingTransport(),
    fetchImpl: notFoundFetch,
    status: fakeStatus(head),
  };
  const result = await runHostDriver(deps);
  assert.equal(result.state, 'blocked');
  assert.deepEqual(store.loadEvidence(request.challenge), { state: 'blocked' });
  // The native attempt was charged exactly once; a second driver run cannot
  // reserve again and must fail before touching the provider.
  await assert.rejects(runHostDriver(deps));
});
