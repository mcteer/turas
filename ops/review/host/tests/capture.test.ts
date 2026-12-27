import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, linkSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { initializeRecords, openRecords } from '../../records.ts';
import { attemptId } from '../../release.ts';
import { captureEvidence, readDecision } from '../capture.ts';
import { readPrivate } from '../store.ts';
import { FIXED_NOW as epoch, makeStore } from './host-fixture.ts';
import { nativeRequest } from './native-fixture.ts';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
function setup(t: TestContext) {
  const { root, ledgerPath, checkpointPath } = makeStore(t);
  initializeRecords(ledgerPath, checkpointPath);
  const grant = nativeRequest({ requestedAt: epoch });
  const id = attemptId(grant.approved),
    request = hash(JSON.stringify(grant));
  const body = {
    purpose: 'turas-ci-checks/v1',
    attempt: id,
    issued: epoch,
    expires: epoch + 5000,
  };
  const entry = { request, body };
  const file = join(root, `checks-${id}.json`);
  const state = {
    now: epoch + 1,
    get text() {
      return readPrivate(file);
    },
    set text(text: string) {
      writeFileSync(file, text, { mode: 0o600 });
    },
  };
  state.text = JSON.stringify(entry);
  const records = openRecords(ledgerPath, checkpointPath);
  const pull = (signal = AbortSignal.timeout(5000)) =>
    captureEvidence({
      root,
      results: () => state.text,
      grant,
      records: openRecords(ledgerPath, checkpointPath),
      signal,
      now: () => state.now,
    });
  return { root, grant, records, state, entry, pull };
}

test('repair results require the exact operation, protected bytes and a current grant', (t) => {
  const { entry, root } = setup(t);
  const id = entry.body.attempt;
  const path = join(root, `repair-${id}.json`);
  const { request } = entry;
  const body = { ...entry.body, purpose: 'turas-repair-receipt/v1' };
  assert.equal(readDecision(root, id, request, epoch), null);
  writeFileSync(path, JSON.stringify({ version: 1, kind: 'repair', id, request, body }), {
    mode: 0o600,
  });
  assert.equal(readDecision(root, id, request, epoch)?.raw, JSON.stringify(body));
  assert.throws(() => readDecision(root, id, hash('wrong'), epoch));
  assert.throws(() => readDecision(root, id, request, body.expires));
  assert.throws(() => readDecision(root, '../invalid', request, epoch));
  linkSync(path, join(root, 'other'));
  assert.throws(() => readDecision(root, id, request, epoch));
});

test('decode rejects duplicate members, crossed grants, kinds, stale attempts, invalid windows and envelopes', (t) => {
  const { entry, state, pull } = setup(t);
  for (const patch of [
    { version: 2 },
    { id: hash('other') },
    { request: hash('other') },
    { kind: 'repair' },
    { signature: 'legacy' },
  ]) {
    state.text = JSON.stringify({ ...entry, ...patch });
    assert.throws(() => pull());
  }
  for (const patch of [
    { attempt: hash('other') },
    { purpose: 'other' },
    { issued: epoch - 1 },
    { issued: epoch + 2 },
    { expires: epoch },
    { expires: epoch + 300001 },
  ]) {
    state.text = JSON.stringify({ ...entry, body: { ...entry.body, ...patch } });
    assert.throws(() => pull());
  }
  for (const raw of [
    '',
    '{',
    JSON.stringify(entry).replace('{', '{"request":1,'),
    ' '.repeat(8 * 1024 * 1024 + 1),
  ]) {
    state.text = raw;
    assert.throws(() => pull());
  }
});

test('restart requires live checks, identical capture is idempotent and cancellation has no effect', (t) => {
  const { pull, state, entry, root } = setup(t);
  assert.throws(() => pull(AbortSignal.abort()));
  assert.deepEqual(
    readdirSync(root).filter((x) => x.startsWith('capture-')),
    [],
  );
  const first = pull();
  assert.equal(first.read(), JSON.stringify(entry.body));
  assert.equal(pull().path, first.path);
  assert.equal(readPrivate(first.path), first.read());
  state.text = '';
  assert.throws(first.read);
  assert.throws(() => pull());
});

test('fresh decision supersedes prior capture, rejects same-time changes and prevents rollback', (t) => {
  const { pull, state, entry } = setup(t);
  const older = state.text;
  const first = pull();
  state.text = JSON.stringify({ ...entry, body: { ...entry.body, expires: epoch + 6000 } });
  assert.throws(() => pull());
  state.text = JSON.stringify({ ...entry, body: { ...entry.body, issued: epoch + 1 } });
  const second = pull();
  assert.notEqual(second.path, first.path);
  assert.throws(first.read);
  state.text = older;
  assert.throws(() => pull());
  assert.throws(first.read);
  assert.throws(second.read);
});

test('withdrawn source or expired grant invalidates captured and fresh reads', (t) => {
  for (const what of ['expires', 'decision', 'grant', 'qualification']) {
    const { pull, state, records, grant } = setup(t);
    const first = pull();
    if (what === 'expires') state.now = epoch + 5000;
    else
      records.withdraw(
        what === 'decision'
          ? hash(first.read())
          : what === 'grant'
            ? hash(JSON.stringify(grant))
            : grant.approved.qualification,
      );
    assert.throws(first.read);
    assert.throws(() => pull());
  }
});

test('a changed, linked or unsafe retained copy cannot replace live bytes', (t) => {
  for (const what of ['write', 'link', 'symlink', 'permissions']) {
    const { root, pull } = setup(t);
    const first = pull();
    const file = first.path;
    if (what === 'write') writeFileSync(file, '{}');
    if (what === 'permissions') chmodSync(file, 0o644);
    if (what === 'link') linkSync(file, join(root, 'other'));
    if (what === 'symlink') {
      unlinkSync(file);
      symlinkSync(join(root, 'other'), file);
    }
    assert.throws(first.read);
    assert.throws(() => pull());
  }
});
