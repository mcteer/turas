import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { checkedResult, interruption, traceSummary } from '../../src/server/run-result.ts';

const today = '2026-12-29';
const source = { id: randomUUID(), revision: randomUUID(), observed: '2026-12-27', checked: today };
const basis = { sources: [source], receipts: [randomUUID()], required: [source.id], today };
const result = {
  version: 1,
  owner: 'Turi',
  outcome: 'complete',
  evidence: [source],
  receipts: basis.receipts,
  coverage: 'full',
  uncertainty: 'none',
  gaps: [],
  actions: [],
  reasons: [],
};

test('a completed answer requires exactly admitted facts and current receipts', () => {
  assert.deepEqual(
    checkedResult(result, basis, () => true),
    result,
  );
  assert.equal(
    checkedResult(result, basis, () => false),
    null,
  );
  for (const change of [
    { owner: 'other' },
    { evidence: [] },
    { evidence: [source, source] },
    { evidence: [{ ...source, revision: randomUUID() }] },
    { receipts: [randomUUID()] },
    { receipts: [] },
    { evidence: [{ ...source, checked: '2026-12-32' }] },
    { actions: ['review'] },
    { coverage: 'partial' },
    { claim: 'invented' },
  ])
    assert.equal(
      checkedResult({ ...result, ...change }, basis, () => true),
      null,
    );
  const limited = {
    ...result,
    outcome: 'partial',
    coverage: 'partial',
    gaps: ['source'],
    uncertainty: 'incomplete',
    reasons: ['missing'],
  };
  assert.deepEqual(
    checkedResult(limited, basis, () => true),
    limited,
  );
  assert.equal(
    checkedResult({ ...limited, reasons: [] }, basis, () => true),
    null,
  );
});
test('unverified output is discarded and public interruption never appends partial text', () => {
  assert.deepEqual(interruption(false), { status: 'unavailable' });
  assert.deepEqual(interruption(true), { status: 'interrupted' });
  for (const channel of ['text', 'toolError', 'query', 'filename', 'attachment']) {
    const marker = 'private-' + randomUUID();
    const raw = { ...result, [channel]: marker };
    assert.equal(
      checkedResult(raw, basis, () => true),
      null,
    );
    assert.deepEqual(traceSummary(raw), { version: 1, status: 'blocked' });
    assert.ok(!JSON.stringify(traceSummary({ ...raw, outcome: marker })).includes(marker));
  }
});
