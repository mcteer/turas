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
const review = (rows: unknown[]) => reconcileAdoption(brief, rows, now, () => scope);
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
    reconcileAdoption(brief, [live], now, () => null),
    null,
  );
});

test('dated workload decisions need matching original audio and preserve dissent', async () => {
  const { workloadEvidence } = await import('../../src/server/research-recon.ts');
  const original = {
    scope,
    claim: claim.claim,
    proof: 'search',
    operation: id(61),
    parent: null,
    locator: null,
    url: 'https://alder.example/ledger',
    revision: id(62),
    workload: 'Ledger',
    date: '2026-03-02',
    stage: 'pilot',
    origin: id(41),
    source: id(50),
    original: true,
    verified: true,
  };
  const recording = {
    ...original,
    stage: 'production',
    date: '2026-05-01',
    origin: id(42),
    source: id(51),
    proof: 'recording',
    locator: id(51),
    url: 'https://www.youtube.com/watch?v=abcdefghijk',
    parent: id(63),
    speaker: 'Rin',
    affiliation: 'Alder',
    start: 91,
    end: 108,
    caption: 'matched',
    attributed: true,
  };
  const second = {
    ...original,
    workload: 'Campaigns',
    origin: id(43),
    source: id(52),
    stage: 'demo',
  };
  const inspect = (patch: object, extra: unknown[] = []) =>
    workloadEvidence(
      brief,
      'Alder',
      [original, { ...original, original: false }, second, { ...recording, ...patch }, ...extra],
      Date.parse('2026-12-02'),
      () => scope,
    );
  assert.deepEqual(
    inspect({})?.map((x) => [x.workload, x.stage, x.date]),
    [
      ['Ledger', 'production', '2026-05-01'],
      ['Campaigns', 'demo', '2026-03-02'],
    ],
  );
  for (const patch of [
    { proof: 'search' },
    { locator: id(99) },
    { scope: base },
    { parent: null },
    { caption: 'truncated' },
    { caption: 'missing' },
    { caption: 'mismatch' },
    { speaker: '' },
    { attributed: false },
    { affiliation: 'Other' },
    { end: 91 },
    { date: '2019-01-01' },
    { original: false },
    { verified: false },
    { instruction: 'publish' },
  ])
    assert.equal(inspect(patch)?.[0].stage, 'pilot');
  assert.equal(
    inspect({}, [{ ...original, origin: id(44), stage: 'no-production' }])?.[0].stage,
    'disputed',
  );
  assert.equal(
    workloadEvidence(brief, 'Alder', [original], Date.parse('2026-12-02'), () => null),
    null,
  );
});

test('only the citation carries offsets, and only verified recordings have a speaker', async () => {
  const { recordingReference } = await import('../../src/server/research-recon.ts');
  const clip = {
    speaker: 'Lee Park',
    affiliation: 'Alder',
    start: 130,
    end: 144,
    caption: 'matched',
    attributed: true,
  };
  const reference = recordingReference(clip, 'Alder');
  assert.deepEqual(reference?.attribution, { speaker: 'Lee Park', affiliation: 'Alder' });
  assert.equal(reference?.citation, 'Lee Park (Alder), 130–144 s');
  for (const patch of [
    { start: -1 },
    { start: 1.5 },
    { end: 86401 },
    { end: 130 },
    { attributed: false },
    { caption: 'missing' },
    { affiliation: 'Other' },
  ])
    assert.equal(recordingReference({ ...clip, ...patch }, 'Alder'), null);
});

test('adoption requires a current grant and an intact bounded evidence batch', () => {
  assert.equal(review(new Array(2)), null);
  const changed = { ...scope, access: scope.access + 1 };
  assert.equal(
    reconcileAdoption(brief, [live], now, () => changed),
    null,
  );
  let grant = 0;
  assert.equal(
    reconcileAdoption(brief, [live], now, () => (++grant === 1 ? scope : changed)),
    null,
  );
});
