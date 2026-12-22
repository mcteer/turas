// Independent contract examples. Never use these as a substitute for captured target evidence.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fstatSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { compareStarts, finalize, reviewedInputs } from '../../scripts/baseline/proofs.ts';
import { assertFrozen } from '../../scripts/baseline/storage-manifest.ts';

// Only a trusted operator's post-cleanup evidence collector may supply these records.
// Never use fixture defaults or make connections during proof reconciliation.
if (import.meta.main) {
  test('two real fresh destinations, interrupted recovery and linked cleanups', () => {
    const stat = fstatSync(0);
    assert.ok(stat.isFile() && (stat.mode & 0o777) === 0o400 && stat.size < 65536);
    const { manifest, a, b, recovery, cleanup } = JSON.parse(readFileSync(0, 'utf8'));
    assertFrozen(manifest);
    assert.equal(a.case, 'fresh-a');
    assert.equal(b.case, 'fresh-b');
    assert.equal(recovery.case, 'recovery-a');
    assert.equal(recovery.run, a.run);
    assert.equal(recovery.target, a.target);
    assert.equal(recovery.receiptCount, 1);
    assert.equal(recovery.key, 'recovery');
    assert.equal(recovery.replayKey, recovery.key);
    assert.equal(recovery.generation, 1);
    assert.equal(recovery.nextGeneration, 2);
    assert.ok(Number.isSafeInteger(recovery.assignmentRevision) && recovery.assignmentRevision > 0);
    assert.ok(
      Number.isSafeInteger(recovery.nextAssignmentRevision) &&
        recovery.nextAssignmentRevision > recovery.assignmentRevision,
    );
    assert.equal(recovery.repeatedResult, 'processed:5:ALDER');
    assert.equal(recovery.revokedResult, 'unavailable');
    assert.deepEqual(cleanup.map((item: { case: string }) => item.case).sort(), [
      'cleanup-a',
      'cleanup-b',
    ]);
    for (const key of ['rolledBack', 'reconciled', 'revoked', 'reset', 'repeated'])
      assert.equal(recovery[key], true);
    assert.equal(cleanup.length, 2);
    assert.match(recovery.id, /^[a-zA-Z0-9_-]{1,128}$/);
    assert.equal(new Set([a, b, recovery, ...cleanup].map((x) => x.id)).size, 5);
    const grants = new Set<string>();
    for (const proof of [a, b, recovery, ...cleanup]) {
      assert.equal(proof.mode, 'real');
      assert.match(proof.input, /^[a-f0-9]{64}$/);
      assert.equal(proof.input, a.input);
      assert.deepEqual(proof.manifest, manifest);
      assert.match(proof.grant, /^[a-f0-9]{64}$/);
      assert.ok(!grants.has(proof.grant));
      grants.add(proof.grant);
    }
    const pair = compareStarts(a, b, manifest);
    finalize(pair, cleanup);
  });
}

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
export function example(alias: 'a' | 'b') {
  return {
    id: `proof-${alias}`,
    run: `run-${alias}`,
    target: hash(alias),
    manifest: { version: 1, digest: hash('manifest') },
    empty: true,
    roles: true,
    postgres: 18,
    extension: '0.8.7',
    ...reviewedInputs,
    vector: [1, 2, 3],
    workerProcess: true,
    receipt: `receipt-${alias}`,
    count: 1,
    result: 'processed',
    bytes: 'ALDER',
    length: 5,
    allowed: ['Admin', 'User', 'Partner'],
    denials: ['cross-workspace', 'unassigned', 'absent', 'revoked', 'delayed'].map((scenario) => ({
      scenario,
      response: 'unavailable',
    })),
  };
}
