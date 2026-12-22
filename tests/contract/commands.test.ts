import assert from 'node:assert/strict';
import test from 'node:test';
import { outcome, run } from '../../scripts/baseline/command.ts';

test('native failures, refusal, missing tests and timeouts stay distinct', () => {
  assert.equal(outcome({ code: 0, tests: 1 }), 0);
  assert.equal(outcome({ code: 1 }), 1);
  assert.equal(outcome({ code: 2 }), 2);
  for (const status of [
    { code: null },
    { code: 0, tests: 0 },
    { code: 0, skipped: 1 },
    { code: 0, timeout: true },
    { code: 0, expectedDenial: true },
  ])
    assert.notEqual(outcome(status), 0);
  assert.equal(outcome({ code: 2, expectedDenial: true, effects: 0 }), 0);
  assert.equal(run('absent-binary-for-baseline', []).code, 2);
  const result = run(process.execPath, ['-e', `console.log('private-marker');process.exit(1)`]);
  assert.equal(result.code, 1);
  assert.ok(!JSON.stringify(result).includes('private-marker'));
});
