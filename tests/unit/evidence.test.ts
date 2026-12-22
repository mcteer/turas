import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { append, digest, observation, validate } from '../../scripts/baseline/evidence.ts';
import { initial, transition, validateRows } from '../../scripts/baseline/ledger.ts';

test('unique work and exclusive claims, explicit blockers, stale downstream', () => {
  const rows = initial();
  assert.equal(rows.length, 5);
  validateRows(rows);
  for (const invalid of [
    [...rows.slice(1), rows[1]],
    rows.map((r) => ({ ...r, owner: '' })),
    rows.map((r) => ({ ...r, version: 2 })),
    rows.map((r) => ({ ...r, files: ['same'] })),
  ])
    assert.throws(() => validateRows(invalid as typeof rows));
  assert.throws(() => transition(rows, 'BASE01', 'verified'));
  assert.throws(() => transition(rows, 'BASE01', 'blocked'));
  transition(rows, 'BASE01', 'active');
  transition(rows, 'BASE01', 'review');
  rows[0].evidence = [crypto.randomUUID()];
  transition(rows, 'BASE01', 'verified');
  transition(rows, 'BASE02', 'active');
  transition(rows, 'BASE01', 'active');
  assert.equal(rows[1].status, 'blocked');
  assert.deepEqual(rows[0].evidence, []);
});
test('reject invalid dependency snapshots, aliases, duplicate links and missing proof fields', () => {
  const rows = initial();
  rows[1].status = 'active';
  assert.throws(() => validateRows(rows));
  const conflict = initial();
  conflict[0].files = ['a/b'];
  conflict[1].files = ['a/./b'];
  assert.throws(() => validateRows(conflict));
  const duplicate = initial();
  const id = crypto.randomUUID();
  duplicate[0].evidence = [id, id];
  assert.throws(() => validateRows(duplicate));
  const valid = observation('BASE02', 'test', 'pass');
  validate(valid);
  for (const key of Object.keys(valid))
    assert.throws(() => validate({ ...valid, [key]: undefined }), key);
  for (const invalid of [
    { storage: '../x' },
    { corrects: 'unknown' },
    { tools: { node: ' ' } },
    { timestamp: '2026' },
    { run: ' ' },
    { raw: 'private-marker' },
  ])
    assert.throws(() => validate({ ...valid, ...invalid }));
});
test('digest excludes unsafe inputs by refusing ambiguous lists before hashing', () => {
  assert.equal(
    digest([
      ['a', 'x'],
      ['b', 'y'],
    ]),
    digest([
      ['b', 'y'],
      ['a', 'x'],
    ]),
  );
  for (const path of [
    '../x',
    '/a',
    'a',
    'node_modules/x',
    '.env.local',
    '.next/out',
    'input.sha256',
  ])
    assert.throws(
      () =>
        digest([
          ['a', 'x'],
          [path, 'y'],
        ]),
      path,
    );
});
test('path-bound hashing and immutable failure history', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'proof-')));
  try {
    assert.notEqual(digest([['a', 'b']]), digest([['b', 'a']]));
    const failed = observation('BASE02', 'build', 'fail');
    append(root, failed);
    assert.throws(() => append(root, { ...failed, status: 'pass' }));
    append(root, { ...observation('BASE02', 'build', 'pass'), corrects: failed.id });
    assert.throws(() => append(root, { ...failed, id: '../escape' }));
    assert.throws(() =>
      append(root, { ...observation('BASE02', 'build', 'pass'), corrects: crypto.randomUUID() }),
    );
    assert.throws(() =>
      append(root, { ...observation('BASE01', 'build', 'pass'), corrects: failed.id }),
    );
  } finally {
    rmSync(root, { recursive: true });
  }
});
