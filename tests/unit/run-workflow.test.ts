import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { bindWorker, runTurn } from '../../src/server/run-workflow.ts';

test('workflow carries only an opaque generation and never retries unresolved work', async () => {
  const ref = { turn: randomUUID(), generation: 1 };
  let sends = 0;
  const remove = bindWorker(async (input, phase) => {
    assert.deepEqual(input, ref);
    if (phase === 'prepare') return 'ready';
    if (phase === 'dispatch') {
      sends++;
      throw Error('lost acknowledgement');
    }
    assert.fail('unknown dispatch cannot publish');
  });
  try {
    const unexpected = { ...ref, text: 'denied' };
    assert.equal(await runTurn(unexpected), 'blocked');
    assert.equal(await runTurn(ref), 'interrupted');
    assert.equal(sends, 1);
  } finally {
    remove();
  }
  assert.equal(await runTurn(ref), 'blocked');
});

test('revocation after dispatch prevents release and stale generation retries', async () => {
  const ref = { turn: randomUUID(), generation: 1 };
  let active = true;
  const sent: number[] = [];
  const remove = bindWorker(async (input, phase) => {
    if (!active || input.generation !== 1) return 'blocked';
    if (phase === 'prepare') return 'ready';
    if (phase === 'dispatch') {
      sent.push(input.generation);
      active = false;
      return 'verified';
    }
    return 'finished';
  });
  try {
    assert.equal(await runTurn(ref), 'blocked');
    assert.equal(await runTurn({ ...ref, generation: 2 }), 'blocked');
    assert.deepEqual(sent, [1]);
  } finally {
    remove();
  }
});
