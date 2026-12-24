import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const command = (...args: string[]) =>
  spawnSync(process.execPath, [fileURLToPath(new URL('../main.ts', import.meta.url)), ...args], {
    encoding: 'utf8',
    timeout: 30000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

test('staged operator rehearses review, redacted guard, denial and restart without a deployment', () => {
  const run = command('--rehearse');
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, '');
  assert.deepEqual(JSON.parse(run.stdout), {
    scope: 'controlled',
    review: 'passed',
    preview: 'in_progress',
    publication: 'confirmed',
    writes: 1,
    adverse: 'failed',
    outage: 'blocked',
    withdrawn: 'blocked',
    reopened: 'blocked',
    cleanup: true,
  });
});

test('no implicit live path, arbitrary adapters, credentials, or release commands', () => {
  for (const args of [[], ['--rehearse', 'private-marker'], ['deploy'], ['merge'], ['--live']]) {
    const run = command(...args);
    assert.equal(run.status, 2);
    assert.equal(run.stderr, '');
    assert.deepEqual(JSON.parse(run.stdout), {
      state: 'blocked',
      owner: 'operator',
      next: 'Restore evidence',
    });
  }
});
