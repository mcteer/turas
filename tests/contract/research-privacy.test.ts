import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { traceSummary } from '../../src/server/run-result.ts';
import { claim, id, scope } from '../integration/research-oracle.ts';
import { rehearse } from '../integration/research-transport.ts';

test('private fields reach neither public provider nor trace export', async () => {
  const grant = { intent: claim, scope, validUntil: 180, primary: 'none', approved: true } as const;
  const fact = {
    handle: id(2),
    verified: true,
    classification: 'public-name',
    term: 'Alder',
    scope,
    expires: 160,
  };
  for (const field of ['query', 'prompt', 'filename', 'attachment', 'error', 'citation']) {
    const marker = randomUUID();
    const trial = rehearse(grant, { ...fact, [field]: marker }, ['sufficient']);
    assert.equal(await trial.request('backup'), 'unavailable');
    assert.deepEqual(trial.calls, []);
    assert.deepEqual(traceSummary({ status: 'complete', [field]: marker }), {
      version: 1,
      status: 'blocked',
    });
  }
});

test('a provider exception becomes an unavailable outcome without exporting diagnostic text', async () => {
  const { investigation } = await import('../../src/server/research-store.ts');
  const marker = randomUUID();
  const inspect = investigation(
    () => true,
    async () => {
      throw Error(marker);
    },
  );
  assert.equal(await inspect(), 'unavailable');
  assert.equal(JSON.stringify(traceSummary({ status: await inspect() })).includes(marker), false);
});
