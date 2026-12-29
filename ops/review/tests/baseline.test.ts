import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { verifyBaseline } from '../baseline.ts';
import { baselineFixture } from './baseline-fixture.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const decision = {
  version: 2,
  candidate: hash('candidate'),
  attempt: hash('latest task'),
  reference: hash('protected decision'),
  revision: 'c'.repeat(40),
  input: hash('frozen package'),
  state: 'passed',
};
const blocked = { status: 2, version: 2, args: [] };

// Node runs this file in its own process. Observe only this test's private scratch.
function scratch(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(os.tmpdir()), 'baseline-test-'));
  t.mock.method(os, 'tmpdir', () => root);
  t.after(() => {
    try {
      assert.deepEqual(readdirSync(root), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  return root;
}

function staged(root: string) {
  const names = readdirSync(root);
  assert.equal(names.length, 1);
  const dir = join(root, names[0]);
  assert.equal(lstatSync(dir).mode & 0o777, 0o700);
  return dir;
}

test('real default verifier sees private frozen bytes and returns only its exact decision', async (t) => {
  const root = scratch(t);
  const { bundle, detached } = baselineFixture(decision);
  const result = verifyBaseline(bundle, detached, new AbortController().signal);
  const dir = staged(root);
  for (const [file, value] of [
    ['evidence/ledger.json', bundle],
    ['approval.json', detached],
  ] as const) {
    const path = join(dir, file);
    assert.equal(lstatSync(path).mode & 0o777, 0o400);
    assert.equal(readFileSync(path, 'utf8'), JSON.stringify(value));
  }
  const receipt = await result;
  assert.deepEqual(receipt, { status: 0, version: 2, args: [], decision });
  assert.notEqual(receipt.decision, bundle.decision);
});

test('default CLI denies drift, expired authority, mixed modes and reapproved missing proofs', async (t) => {
  scratch(t);
  const { bundle, detached } = baselineFixture(decision);
  const signal = new AbortController().signal;
  for (const change of [
    { version: 1 },
    { validUntil: 1 },
    { candidate: hash('other') },
    { attempt: hash('old') },
    { reference: hash('another') },
    { approvedDigest: hash('different') },
    { scope: 'local-001' },
    { unexpected: 'x'.repeat(1024) },
  ])
    assert.deepEqual(await verifyBaseline(bundle, { ...detached, ...change }, signal), blocked);
  bundle.observations.pop();
  detached.approvedDigest = hash(JSON.stringify(bundle));
  assert.deepEqual(await verifyBaseline(bundle, detached, signal), blocked);
});

test('in-flight memory or staged byte drift cannot substitute a decision or approval', async (t) => {
  const root = scratch(t);
  for (const target of ['bundle', 'detached', 'approval.json', 'evidence/ledger.json']) {
    const { bundle, detached } = baselineFixture(decision);
    const result = verifyBaseline(bundle, detached, new AbortController().signal);
    if (target === 'bundle') {
      assert.ok(bundle.decision);
      bundle.decision.reference = hash('substitute');
    } else if (target === 'detached') detached.candidate = hash('other');
    else {
      const file = join(staged(root), target);
      const data = readFileSync(file, 'utf8');
      rmSync(file);
      // Whitespace does not change parsed values, but these aren't the frozen bytes.
      writeFileSync(file, `${data}\n`, { mode: 0o400, flag: 'wx' });
    }
    assert.deepEqual(await result, blocked, target);
    assert.deepEqual(readdirSync(root), []);
  }
});

test('pre-abort, in-flight cancellation and deadline all retire the verifier and private stage', async (t) => {
  const root = scratch(t);
  const { bundle, detached } = baselineFixture(decision);
  assert.deepEqual(await verifyBaseline(bundle, detached, AbortSignal.abort()), blocked);
  const controller = new AbortController();
  const pending = verifyBaseline(bundle, detached, controller.signal);
  staged(root);
  controller.abort(Error('private cancellation detail'));
  assert.deepEqual(await pending, blocked);
  assert.deepEqual(readdirSync(root), []);
  assert.deepEqual(await verifyBaseline(bundle, detached, AbortSignal.timeout(1)), blocked);
});
