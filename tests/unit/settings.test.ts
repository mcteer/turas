import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inputs, prepare } from '../../scripts/baseline/prepare.ts';
import { settings } from '../../src/server/settings.ts';

import { syntheticCase } from '../contract/cases.ts';

test('offline operation ignores protected settings; missing and malformed settings refuse without disclosure', () => {
  assert.equal(settings('idle').operation, 'idle');
  for (const grant of [syntheticCase, undefined, 'private-marker', {}, { id: 'private-marker' }]) {
    assert.throws(
      () => settings('storage', grant),
      (e) =>
        e instanceof Error &&
        /owner.*storageGrant/.test(e.message) &&
        !e.message.includes('marker'),
    );
  }
  assert.equal(settings('idle', 'private-marker').operation, 'idle');
  assert.throws(() => settings('storage', { run: '-option', expires: Date.now() + 60_000 }));
  const inherited = Object.create({ run: 'synthetic-run', expires: Date.now() + 60_000 });
  assert.throws(() => settings('storage', inherited));
  const accessor = Object.defineProperties(
    {},
    {
      run: { get: () => 'synthetic-run', enumerable: true },
      expires: { value: Date.now() + 60_000, enumerable: true },
    },
  );
  assert.throws(() => settings('storage', accessor));
});
test('only reviewed clean trees under pinned isolation are admitted once', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'clean-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of [
    'package.json',
    'package-lock.json',
    'tsconfig.json',
    'biome.json',
    'next.config.ts',
  ])
    writeFileSync(join(root, name), '{}');
  const review = {
    digest: inputs(root),
    node: 'v24.24.0',
    npm: '11.21.3',
    isolated: true,
    run: crypto.randomUUID(),
  };
  const used = new Set<string>();
  for (const change of [
    { node: 'v26' },
    { npm: '10' },
    { isolated: false },
    { digest: 'wrong' },
    { run: '' },
    { run: 'zzzzzzzz-1234-4000-8000-000000000000' },
  ])
    assert.throws(() => prepare(root, { ...review, ...change }, used));
  assert.equal(prepare(root, review, used), review.digest);
  assert.throws(() => prepare(root, review, used));
  for (const name of ['.env.local', 'misc.ts', 'token.pem', 'next-env.d.ts']) {
    const file = join(root, name);
    writeFileSync(file, 'private-marker');
    assert.throws(() => inputs(root));
    rmSync(file);
  }
  mkdirSync(join(root, 'src'));
  symlinkSync('../package.json', join(root, 'src', 'a.ts'));
  assert.throws(() => inputs(root));
});
