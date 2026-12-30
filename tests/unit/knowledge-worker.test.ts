import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { backlogAlert, retryAt, vectorOK } from '../../src/server/knowledge-jobs.ts';
import { dispatch, type Job, type Port } from '../../src/worker/knowledge.ts';

const row = (): Job => ({
  workspace: randomUUID(),
  generation: randomUUID(),
  passage: randomUUID(),
  source: randomUUID(),
  epoch: 1,
  policy: 1,
  fence: 1,
  digest: createHash('sha256').update('sample').digest('hex'),
  destination: 'isolated',
  text: 'sample',
  until: 50000,
});
test('embedding fences reject malformed vectors, invalid delays and old backlog readings', () => {
  const valid = Array(1536).fill(1);
  assert.ok(vectorOK(valid));
  for (const bad of [
    [],
    valid.slice(1),
    [NaN, ...valid.slice(1)],
    Array(1536).fill(0),
    Array(1536).fill(1e80),
    Array(1536).fill(1e-32),
    new Array(1536),
  ])
    assert.ok(!vectorOK(bad));
  assert.deepEqual(
    [1, 2, 3, 4].map((n) => retryAt(0, n, 0.5)),
    [60000, 300000, 1800000, null],
  );
  assert.equal(backlogAlert({ time: 0, age: 900001 }, { time: 60000, age: 960001 }), true);
  assert.equal(backlogAlert({ time: 0, age: 900000 }, { time: 60000, age: 960001 }), false);
  assert.equal(backlogAlert({ time: 0, age: 900001 }, { time: 120000, age: 1020001 }), false);
});
test('one input per request, two simultaneous calls, unknown outcomes never redispatch', async () => {
  const jobs = Array.from({ length: 6 }, row);
  const sent = new Set<string>(),
    settled: string[] = [];
  let active = 0,
    peak = 0;
  const port: Port = {
    async claim() {
      return jobs.shift() ?? null;
    },
    async intent(job) {
      assert.ok(!sent.has(job.passage));
      sent.add(job.passage);
      return randomUUID();
    },
    async settle(_j, _id, result) {
      settled.push(result.kind);
      return true;
    },
    async send(text, signal) {
      assert.equal(text, 'sample');
      assert.ok(!signal.aborted);
      active++;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active--;
      throw Error('unknown');
    },
  };
  await dispatch(port, () => 1, new AbortController().signal, 6);
  assert.equal(peak, 2);
  assert.equal(sent.size, 6);
  assert.deepEqual(settled, Array(6).fill('unknown'));
});

test('revocation before dispatch and ambiguous responses cannot establish success', async () => {
  for (const mode of ['revoked', 'mismatch', 'abort', 'late', 'success']) {
    const job = row();
    let now = 1,
      calls = 0,
      state = '';
    const cancel = new AbortController();
    const port: Port = {
      claim: async () => job,
      intent: async () => (mode === 'revoked' ? null : randomUUID()),
      settle: async (_j, _id, result) => {
        state = result.kind;
        return true;
      },
      send: async () => {
        calls++;
        if (mode === 'abort') {
          cancel.abort();
          return new Promise<never>(() => {});
        }
        if (mode === 'late') now = job.until;
        return {
          kind: 'success',
          receipt: randomUUID(),
          model: mode === 'mismatch' ? 'other' : 'openai/text-embedding-3-small',
          vector: Array(1536).fill(1),
          micros: null,
        };
      },
    };
    await dispatch(port, () => now, cancel.signal, 1);
    assert.equal(calls, mode === 'revoked' ? 0 : 1);
    assert.equal(state, mode === 'revoked' ? '' : mode === 'success' ? 'success' : 'unknown');
  }
});
