const { group: _group, ...base } = claim;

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

test('v2 reads require current service approval for the exact parent and source', async () => {
  const { admitSearch } = await import('../../src/server/research-policy.ts');
  const intent = {
    ...base,
    action: 'read',
    receipt: id(70),
    missing: id(71),
    proof: 'recording',
    source: id(72),
  } as const;
  const approval = { intent, scope, validUntil: 180, primary: 'settled', approved: true } as const;
  assert.deepEqual(admitSearch(intent, approval, scope, 110), intent);
  for (const patch of [
    { version: 1 },
    { source: 'https://example.com' },
    { source: id(73) },
    { receipt: id(74) },
    { redirect: true },
    { url: 'x'.repeat(65537) },
    { proof: 'download' },
  ])
    assert.equal(admitSearch({ ...intent, ...patch }, approval, scope, 110), null);
  assert.equal(admitSearch(intent, approval, { ...scope, policy: 3 }, 110), null);
});

test('offline Context requests pin the destination, exact retention and verified locator', async () => {
  const { contextRequest } = await import('../../src/server/research-search.ts');
  const fact = {
    handle: id(2),
    verified: true,
    classification: 'public-name',
    term: 'Alder',
    scope,
    expires: 160,
  };
  const grant = { intent: claim, scope, validUntil: 180, primary: 'none', approved: true } as const;
  assert.deepEqual(contextRequest(grant, scope, 110, [fact]), {
    endpoint: 'https://api.context.dev/v1/search',
    body: '{"query":"Alder Vercel","index":{"id":"web","highlights":{"maxCharacters":400}},"limit":5,"zdr":"enabled"}',
  });
  const intent = {
    ...base,
    action: 'read',
    receipt: id(70),
    missing: id(71),
    proof: 'original',
    source: id(72),
  } as const;
  const read = { ...grant, intent, primary: 'settled' } as const;
  const record = {
    scope,
    receipt: id(70),
    source: id(72),
    proof: 'original',
    verified: true,
    redirect: false,
    expires: 130,
    url: 'https://event.example/ledger',
  };
  const build = (patch: object) =>
    contextRequest(read, scope, 110, [fact], { ...record, ...patch });
  assert.equal(
    build({})?.body,
    '{"url":"https://event.example/ledger","formats":{"highlights":true},"highlightsParams":{"query":"Alder","maxCharacters":1800},"zdr":"enabled"}',
  );
  for (const patch of [
    { redirect: true },
    { url: 'http://event.example/' },
    { url: 'https://127.0.0.1/' },
    { url: 'https://user@event.example/path' },
    { url: 'https://event.example/path?token=x' },
    { scope: { ...scope, access: 4 } },
    { expires: 110 },
    { source: id(77) },
    { receipt: id(78) },
    { verified: false },
    { proof: 'recording' },
  ])
    assert.equal(build(patch), null);
});
