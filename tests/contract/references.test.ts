import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { type Capture, compare, reviewed, stable } from '../../scripts/baseline/captures.ts';
import {
  approve,
  correct,
  decision,
  hash,
  type Proposal,
} from '../../scripts/baseline/corrections.ts';
import { serve } from '../../scripts/baseline/reference-server.ts';
import { interactionBreakpoints, responsive } from '../browser/reference-states.ts';

const sidebar = '<button data-chat="section:users"><svg></svg>Staff Profiles</button>';
const crumb =
  '<div class="spCrumb"><span>Delivery</span><span>/</span><a href="#staff-profiles">Staff Profiles</a></div>';
const data = `<h2>Delivery</h2><!-- Staff Profiles -->const data={staff:'Staff Profiles'};`;
const corrected = '<button data-chat="section:users"><svg></svg>Staffing</button>';
const h = hash('fixture');
const pair = {
  id: 'html-home',
  path: 'design-references/visual-mocks/home.html',
  original: hash(sidebar),
  corrected: hash(corrected),
  change: 'Staffing labels',
};
const proposal: Proposal = { version: 1, pairs: [pair] };
const approval = {
  version: 1,
  author: 'writer',
  reviewer: 'independent',
  date: '2026-12-22',
  digest: hash(JSON.stringify(proposal)),
};

test('only display surfaces change; no unrelated Delivery, data or route changes', () => {
  assert.equal(correct('home.html', sidebar + data), corrected + data);
  assert.equal(
    correct('user-access.html', sidebar + crumb + data),
    corrected +
      '<div class="spCrumb"><span>Administration</span><span>/</span><a href="#staff-profiles">Staffing</a></div>' +
      data,
  );
  assert.throws(() => correct('home.html', sidebar + crumb));
  assert.equal(correct('home.html', 'no change'), 'no change');
  assert.equal(
    correct('home.html', `<title>Staff Profiles · Turas</title><h1>Staff Profiles</h1>`),
    `<title>Staffing · Turas</title><h1>Staffing</h1>`,
  );
});

test('exact independent source review cannot be reused on drift, wrong route or data', () => {
  assert.doesNotThrow(() => approve(proposal, approval));
  for (const invalid of [
    undefined,
    { ...approval, reviewer: 'writer' },
    { ...approval, version: 2 },
    { ...approval, date: '' },
  ])
    assert.throws(() => approve(proposal, invalid));
  for (const change of [
    { original: h },
    { path: 'new.html' },
    { corrected: hash(`${corrected}altered`) },
    { corrected: hash(corrected.replace('users', 'staffing')) },
  ])
    assert.throws(() => approve({ ...proposal, pairs: [{ ...pair, ...change }] }, approval));
});

test('private review reads only a validated regular file', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'review-decision-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(realpathSync(root), 'review.json');
  const alias = join(realpathSync(root), 'alias.json');
  writeFileSync(file, JSON.stringify(approval), { mode: 0o400 });
  assert.deepEqual(decision(file), approval);
  symlinkSync(file, alias);
  assert.throws(() => decision(alias));
});

const original: Capture = {
  version: 1,
  source: pair,
  state: 'home/desktop',
  role: 'original',
  platform: 'mac',
  browser: 'webkit-2413',
  viewport: { width: 1440, height: 900 },
  containers: {},
  dpr: 1,
  font: 'system:123',
  theme: 'system',
  scheme: 'dark',
  fixture: h,
  locale: 'en-US',
  timezone: 'UTC',
  actions: ['load'],
  image: h,
  masks: [],
};
const changed: Capture = { ...original, role: 'corrected', image: hash('new') };
const difference = { pixels: 3, bounds: [3, 4, 5, 6], image: hash('diff') };

test('stable matched pairs and complete independent review required; no update mode', () => {
  assert.throws(() => stable([Buffer.from('a'), Buffer.from('b')]));
  assert.throws(() => stable([Buffer.from('a')]));
  for (const invalid of [
    { browser: 'other' },
    { font: '' },
    { font: 'fallback' },
    { role: 'original' },
    { fixture: hash('other') },
    { masks: ['title'] },
    { actions: [] },
    { image: '' },
    { state: 'other' },
  ])
    assert.throws(() => compare(original, { ...changed, ...invalid } as Capture, difference));
  for (const invalid of [
    { theme: 'unknown' },
    { scheme: 'system' },
    { containers: { staff: -1 } },
    { containers: undefined },
  ]) {
    assert.throws(() =>
      compare(
        { ...original, ...invalid } as Capture,
        { ...changed, ...invalid } as Capture,
        difference,
      ),
    );
  }
  const record = compare(original, changed, difference);
  assert.throws(() => reviewed([record], undefined));
  const review = {
    ...approval,
    digest: hash(JSON.stringify([record])),
    verdict: 'approved',
    reason: 'Staffing label and direct layout effects only',
  };
  assert.doesNotThrow(() => reviewed([record], review));
  assert.throws(() => reviewed([{ ...record, diff: { ...difference, pixels: 5 } }], review));
  assert.throws(() => reviewed([], review));
  assert.throws(() => reviewed([record], { ...review, reviewer: 'writer' }));
});

test('responsive matrix covers heights, compound rules, and both rail and drawer container thresholds', () => {
  const states = responsive(
    'staff-profiles',
    [
      {
        width: [840, 841],
        height: [920, 921],
        container: [595, 596, 910, 911],
        combined: [{ width: 1061, height: 850 }],
      },
    ],
    268,
  );
  for (const [width, height] of [
    [1440, 920],
    [1440, 921],
    [595, 900],
    [596, 900],
    [863, 900],
    [864, 900],
    [1178, 900],
    [1179, 900],
    [1061, 850],
  ])
    assert.ok(states.some((s) => s.width === width && s.height === height));
});

test('qualifying nested and interaction-only rules are checked while the panels are open', () => {
  const nested = responsive(
    'context-management',
    [{ width: [840, 841], height: [], container: [], combined: [] }],
    268,
  );
  for (const width of [760, 761, 1028, 1029])
    for (const height of [790, 791])
      assert.ok(nested.some((s) => s.width === width && s.height === height));
  const activity = interactionBreakpoints('engagement-details', 'activity');
  assert.deepEqual(
    activity.map((p) => p.width).filter((n) => n < 1440),
    [400, 401, 525, 526],
  );
  assert.deepEqual(
    activity.map((p) => p.height).filter((n) => n < 900),
    [760, 761, 830, 831],
  );
  for (const [screen, state, expected] of [
    ['customer-profile-details', 'milestones', [520, 521, 550, 551]],
    ['context-management', 'search', [335, 336, 590, 591, 858, 859, 1128, 1129]],
    ['financials', 'period', [536, 537, 1181, 1182]],
  ] as const)
    assert.deepEqual(
      interactionBreakpoints(screen, state).map((p) => p.width),
      expected,
    );
});

test('references command refuses missing review and snapshot flags without touching originals', () => {
  const root = mkdtempSync(join(tmpdir(), 'reference-'));
  try {
    writeFileSync(join(root, 'home.html'), sidebar);
    for (const args of [[], ['--update-snapshots']]) {
      const run = spawnSync(
        process.execPath,
        [resolve('scripts/baseline/references.ts'), ...args],
        { cwd: root, encoding: 'utf8', timeout: 10000 },
      );
      assert.equal(run.status, 2);
      assert.match(run.stdout, /references: blocked/);
      assert.deepEqual(readdirSync(root), ['home.html']);
      assert.equal(readFileSync(join(root, 'home.html'), 'utf8'), sidebar);
    }
  } finally {
    rmSync(root, { recursive: true });
  }
});

test('dedicated loopback origin exposes only reviewed files and GET', async () => {
  const server = await serve(new Map([['home.html', sidebar]]));
  try {
    const html = await fetch(`${server.origin}/home.html`);
    assert.equal(await html.text(), sidebar);
    for (const path of ['/', '/AGENTS.md', '/home.html?x', '/HOME.html', '/%2ehome.html'])
      assert.equal((await fetch(server.origin + path)).status, 404);
    assert.equal((await fetch(`${server.origin}/home.html`, { method: 'POST' })).status, 404);
  } finally {
    await server.close();
  }
  await assert.rejects(fetch(server.origin));
});

test('replay preserves host provenance and requires identical output across platforms', async () => {
  const { verifyReplay } = await import('../../scripts/baseline/captures.ts');
  const baseline = compare(original, changed, difference);
  const replay = compare(
    { ...original, platform: 'linux' },
    { ...changed, platform: 'linux' },
    difference,
  );
  const check = (current: typeof replay) => verifyReplay([baseline], [current], 'mac', 'linux');
  check(replay);
  assert.equal(replay.original.platform, 'linux');
  assert.equal(baseline.original.platform, 'mac');
  assert.throws(() => verifyReplay([baseline], [replay], 'wrong', 'linux'));
  assert.throws(() => verifyReplay([baseline], [replay], 'mac', 'wrong'));
  assert.throws(() => verifyReplay([baseline], [], 'mac', 'linux'));
  for (const patch of [
    { browser: 'other' },
    { font: 'fallback' },
    { image: hash('drift') },
    { actions: ['other'] },
    { platform: 'mac' },
  ]) {
    assert.throws(() =>
      check({
        ...replay,
        original: { ...replay.original, ...patch },
        corrected: { ...replay.corrected, ...patch },
      }),
    );
  }
  assert.throws(() => check({ ...replay, diff: { ...difference, pixels: 1 } }));
});
