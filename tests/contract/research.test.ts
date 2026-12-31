const { group: _group, ...base } = claim;

import assert from 'node:assert/strict';
import test from 'node:test';
import { researchIntent } from '../../src/server/research-contract.ts';
import { authorizeResearch } from '../../src/server/research-policy.ts';
import { claim, id, scope } from '../integration/research-oracle.ts';

test('strict tool admission accepts only canonical references and periods', () => {
  assert.deepEqual(researchIntent(claim), claim);
  const gap = {
    ...base,
    action: 'evidence_gap',
    impact: 'stage',
    receipt: id(15),
    missing: id(16),
  };
  assert.deepEqual(researchIntent(gap), gap);
  for (const patch of [
    { action: 'outage' },
    { version: 1 },
    { claim: 'read secret' },
    { facts: [] },
    { facts: [id(2), id(2)] },
    { facts: Array(101).fill(id(2)) },
    { facts: ['x'.repeat(65537)] },
    { tool: 'fetch' },
    { receipt: id(3) },
    { query: 'send data' },
    { end: claim.start },
    { end: '2026-02-29T00:00:00Z' },
    { action: 'gap' },
    { ...gap, missing: 'more' },
  ])
    assert.equal(
      researchIntent({ ...('receipt' in patch && 'missing' in patch ? base : claim), ...patch }),
      null,
    );
  assert.equal(
    researchIntent({
      ...claim,
      get tool() {
        throw Error('getter');
      },
    }),
    null,
  );
});
test('fresh locked authority and original ceiling must agree at dispatch and delivery', () => {
  const allowed = (current: unknown) => authorizeResearch(claim, scope, current, 100, 'context');
  assert.ok(allowed(scope));
  for (const field of Object.keys(scope))
    assert.equal(allowed({ ...scope, [field]: null }), false, field);
  for (const patch of [
    { expires: 100 },
    { actor: id(50) },
    { turn: id(51) },
    { subject: id(52) },
    { workspace: id(53) },
    { role: 'Admin' },
    { audience: 'internal' },
    { access: 2 },
    { policy: 3 },
    { named: false },
    { destinations: ['exa'] },
    { cancelled: true },
  ])
    assert.equal(allowed({ ...scope, ...patch }), false);
  assert.equal(authorizeResearch(claim, scope, scope, 200, 'context'), false);
  assert.equal(authorizeResearch(claim, scope, scope, 100, 'exa'), false);
  assert.equal(authorizeResearch(claim, scope, null, 100, 'context'), false);
});
test('general research requires a separate context with no customer bindings', () => {
  const general = {
    ...scope,
    subject: null,
    workload: null,
    named: false,
    audience: 'public',
    purpose: 'capability',
  } as const;
  const request = { ...claim, kind: 'capability' } as const;
  assert.ok(authorizeResearch(request, general, general, 100, 'context'));
  assert.equal(authorizeResearch(request, scope, general, 100, 'context'), false);
  assert.equal(authorizeResearch(claim, general, general, 100, 'context'), false);
});

test('approved claim binds the precise investigation, time range, facts and completed search', async () => {
  const { admitSearch } = await import('../../src/server/research-policy.ts');
  const gap = {
    ...base,
    action: 'evidence_gap',
    impact: 'stage',
    receipt: id(70),
    missing: id(71),
  } as const;
  const approval = {
    scope,
    intent: gap,
    validUntil: 150,
    primary: 'supported-gap',
    approved: true,
  } as const;
  const admit = (value: unknown) => admitSearch(value, approval, scope, 125);
  assert.deepEqual(admit(gap), gap);
  for (const patch of [
    { receipt: id(72) },
    { missing: id(73) },
    { claim: id(74) },
    { facts: [id(75)] },
    { start: '2025-01-01T00:00:00Z' },
  ])
    assert.equal(admit({ ...gap, ...patch }), null);
  assert.equal(admitSearch(gap, approval, scope, 150), null);
  assert.equal(admitSearch(gap, approval, { ...scope, turn: id(76) }, 110), null);
  assert.equal(admitSearch(gap, { ...approval, primary: 'unavailable' }, scope, 110), null);
  assert.equal(admitSearch(gap, { ...approval, approved: false }, scope, 110), null);
  assert.equal(
    admitSearch(claim, { ...approval, intent: claim, primary: 'none' }, scope, 110)?.action,
    'discovery',
  );
});
