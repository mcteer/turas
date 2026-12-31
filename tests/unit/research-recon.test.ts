import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcileAdoption } from '../../src/server/research-recon.ts';
import { scope as base, claim, id } from '../integration/research-oracle.ts';

const scope = { ...base, expires: Date.parse('2026-12-03T00:00:00Z') };
const brief = { scope, claim };
const pilot = {
  scope,
  claim: claim.claim,
  passage: id(22),
  origin: id(23),
  revision: id(24),
  event: '2026-03-01T10:00:00Z',
  checked: '2026-12-01T00:00:00Z',
  stage: 'pilot',
  support: 'direct',
  authority: 'original',
} as const;
const live = {
  ...pilot,
  origin: id(30),
  passage: id(31),
  stage: 'production',
  event: '2026-07-12T00:00:00Z',
} as const;
const now = Date.parse('2026-12-02T00:00:00Z');
const review = (rows: unknown[]) => reconcileAdoption(brief, rows, now, () => true);
test('copies count once and a pilot does not establish a rollout', () => {
  const rows = [pilot, ...[25, 26].map((n) => ({ ...pilot, passage: id(n), authority: 'copy' }))];
  assert.deepEqual(review(rows), {
    pilot: [pilot.passage],
    production: [],
    status: 'unknown',
    origins: 1,
  });
  assert.deepEqual(review([...rows, live]), {
    pilot: [pilot.passage],
    production: [live.passage],
    status: 'supported',
    origins: 2,
  });
});
test('mentions and adjacent teams cannot establish production', () => {
  for (const patch of [
    { support: 'framework' },
    { authority: 'copy' },
    { support: 'metadata' },
    { scope: { ...scope, workload: id(71) } },
    { scope: { ...scope, subject: id(72) } },
    { claim: id(42) },
    { checked: '2027-01-03T00:00:00Z' },
    { event: claim.end },
    { event: '2025-12-31T23:59:59Z' },
  ])
    assert.deepEqual(review([{ ...live, ...patch }])?.production, []);
});
test('conflicting evidence suppresses the conclusion, revocation suppresses every reference', () => {
  const contrary = { ...live, stage: 'no-production', origin: id(32), passage: id(33) };
  assert.equal(review([live, contrary])?.status, 'disputed');
  assert.deepEqual(review([live, contrary])?.production, []);
  assert.equal(
    reconcileAdoption(brief, [live], now, () => false),
    null,
  );
});
