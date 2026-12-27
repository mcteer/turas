import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { makeStore } from '../host/tests/host-fixture.ts';
import { initializeRecords, openRecords } from '../records.ts';

// Keep fault injection confined to this test process and restore named imports too.
function syncMocks(t: TestContext) {
  syncBuiltinESMExports();
  return () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  };
}
const challenge = 'a'.repeat(64);

test('evidence substituted after descriptor validation is not returned', (t) => {
  const store = makeStore(t);
  store.saveEvidence(challenge, 'original');
  const path = join(store.root, 'evidence', `${challenge}.json`);
  const alternate = fs.readFileSync(path, 'utf8').replace('original', 'switched');
  const stat = fs.fstatSync;
  t.mock.method(fs, 'fstatSync', (fd: number, options: { bigint: true }) => {
    const result = stat(fd, options);
    fs.renameSync(path, `${path}.old`);
    fs.writeFileSync(path, alternate, { mode: 0o600 });
    return result;
  });
  const restore = syncMocks(t);
  try {
    assert.throws(() => store.loadEvidence(challenge), /changed under read/);
  } finally {
    restore();
  }
});

test('writes never follow a symlink or overwrite its target', (t) => {
  const store = makeStore(t);
  const target = join(store.root, 'target');
  fs.writeFileSync(target, 'untouched', { mode: 0o600 });
  fs.symlinkSync(target, join(store.root, 'evidence', `${challenge}.json`));
  assert.throws(() => store.saveEvidence(challenge, 'new'));
  assert.equal(fs.readFileSync(target, 'utf8'), 'untouched');
});

test('a failed partial write preserves the previous evidence and cleans up', (t) => {
  const store = makeStore(t);
  store.saveEvidence(challenge, 'old');
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (file: number | string) => {
    write(file, '{');
    throw Error('interrupted');
  });
  const restore = syncMocks(t);
  try {
    assert.throws(() => store.saveEvidence(challenge, 'new'), /interrupted/);
  } finally {
    restore();
  }
  assert.equal(store.loadEvidence(challenge), 'old');
  assert.deepEqual(fs.readdirSync(join(store.root, 'evidence')), [`${challenge}.json`]);
});

function records(t: TestContext) {
  const { ledgerPath: ledger, checkpointPath: pin } = makeStore(t);
  return {
    ledger,
    pin,
    enroll: () => initializeRecords(ledger, pin),
    open: () => openRecords(ledger, pin),
  };
}

test('short reads complete both files, premature EOF fails closed', (t) => {
  const { enroll, open } = records(t);
  enroll();
  const read = fs.readSync;
  let eof = false;
  t.mock.method(fs, 'readSync', (fd: number, bytes: Buffer, offset = 0, length = bytes.length) =>
    eof && offset > 0 ? 0 : read(fd, bytes, offset, Math.min(length, 7), null),
  );
  const restore = syncMocks(t);
  try {
    open();
    eof = true;
    assert.throws(open);
  } finally {
    restore();
  }
});

test('interrupted enrollment only resumes explicitly with the staged checkpoint', (t) => {
  const { ledger, pin, enroll, open } = records(t);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (src: string, dest: string) => {
    if (dest === pin) throw Error('interrupted');
    rename(src, dest);
  });
  const restore = syncMocks(t);
  try {
    assert.throws(enroll, /interrupted/);
  } finally {
    restore();
  }
  const original = fs.readFileSync(ledger);
  assert.throws(open);
  fs.mkdirSync(`${pin}.lock`);
  assert.throws(enroll);
  fs.rmdirSync(`${pin}.lock`);
  fs.writeFileSync(ledger, '{}');
  assert.throws(enroll);
  fs.writeFileSync(ledger, original);
  enroll();
  open();
  assert.deepEqual(fs.readFileSync(ledger), original);
  assert.throws(enroll);
  fs.unlinkSync(pin);
  assert.throws(enroll); // Even a pristine ledger cannot authenticate itself.
});

test('even a matching enrollment pin cannot authorize an existing history', (t) => {
  const { ledger, pin, enroll, open } = records(t);
  enroll();
  open().reserve(challenge, 'charge', 1);
  fs.unlinkSync(pin);
  fs.writeFileSync(
    `${pin}.enrolling`,
    createHash('sha256').update(fs.readFileSync(ledger)).digest('hex'),
    { mode: 0o600 },
  );
  assert.throws(enroll);
  assert.ok(!fs.existsSync(pin));
});

test('interruption before ledger publication resumes from the staged pair', (t) => {
  const { ledger, pin, enroll, open } = records(t);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (src: string, dest: string) => {
    if (dest === ledger) throw Error('interrupted');
    rename(src, dest);
  });
  const restore = syncMocks(t);
  try {
    assert.throws(enroll, /interrupted/);
  } finally {
    restore();
  }
  assert.ok(!fs.existsSync(ledger) && !fs.existsSync(pin));
  const pending = fs.readFileSync(`${pin}.enrolling`);
  assert.throws(open);
  enroll();
  open();
  assert.deepEqual(fs.readFileSync(pin), pending);
});
