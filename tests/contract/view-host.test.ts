import assert from 'node:assert/strict';
import test from 'node:test';
import { withViewHost } from '../integration/view-host.ts';

test('only same-origin read requests reach the bound fixture session', async () => {
  let reads = 0;
  await withViewHost(
    async (_request, send) => {
      reads++;
      send({ status: 'unavailable' });
    },
    async (origin) => {
      const headers = { 'Content-Type': 'application/json', Origin: origin };
      const body = JSON.stringify({ version: 1, action: 'directory' });
      const url = `${origin}/view`;
      for (const request of [
        { method: 'GET' },
        { method: 'POST', headers: { ...headers, Origin: 'https://example.invalid' }, body },
        { method: 'POST', headers, body: '{}' },
        { method: 'POST', headers, body: ' '.repeat(65537) },
      ]) {
        const result = await fetch(url, request);
        assert.ok(result.status >= 400);
      }
      assert.equal(reads, 0);
      const result = await fetch(url, { headers, method: 'POST', body });
      assert.equal(result.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await result.json(), { status: 'unavailable' });
      assert.equal(reads, 1);
    },
  );
});

test('the isolated browser forwards only application pages and flat compiled chunks', async () => {
  const { fixtureTarget } = await import('../integration/view-join.ts');
  for (const path of [
    '/',
    '/current-engagements',
    '/engagement-details?selection=example',
    '/customer-profiles',
    '/customer-profile-details?id=example',
    '/_next/static/chunks/a-0.js',
    '/_next/static/chunks/a_1.css',
  ])
    assert.ok(fixtureTarget(path));
  for (const path of [
    '/session',
    '/_next/static/chunks/../other.js',
    '/_next/static/chunks/%2e%2e/a.js',
    '/_next/static/chunks/nested/a.css',
    '/_next/static/chunks/a.js.map',
    '//other.invalid',
  ])
    assert.ok(!fixtureTarget(path));
});

test('knowledge intents are bound to one authorized browser session', async () => {
  const { randomUUID } = await import('node:crypto');
  const { knowledgeTurn } = await import('../integration/knowledge-turn.ts');
  const subject = randomUUID(),
    receipt = randomUUID();
  const session = () =>
    knowledgeTurn(async () => ({ status: 'partial', coverage: 'pending', receipt }));
  const first = session(),
    second = session();
  const request = {
    version: 1,
    subject,
    action: 'contribute',
    audience: 'delivery',
    category: 'process',
    text: 'outage',
    observed: '2026-12-20T08:30:00.000Z',
  };
  await withViewHost(
    async () => assert.fail(),
    async (origin) => {
      const call = async (body: unknown) =>
        fetch(origin + '/view', {
          method: 'POST',
          headers: { Origin: origin, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
      const bind = { version: 3, action: 'intent', subject };
      const issued = await call(bind);
      assert.equal(issued.status, 200);
      assert.equal(issued.headers.get('cache-control'), 'no-store');
      const { key } = await issued.json();
      assert.ok(key);
      const envelope = { version: 3, action: 'knowledge', request: { ...request, key } };
      for (const bad of [
        { ...envelope, role: 'Admin' },
        { ...envelope, request: { ...request, key, actor: randomUUID() } },
      ])
        assert.equal((await call(bad)).status, 400);
      assert.deepEqual(await (await call(envelope)).json(), {
        status: 'partial',
        coverage: 'pending',
        receipt,
      });
      assert.deepEqual(await second(envelope, new AbortController().signal), { status: 'blocked' });
    },
    undefined,
    0,
    undefined,
    first,
  );
});

test('the isolated management listener requires a separate supervisor ticket on every request', async () => {
  const { randomUUID } = await import('node:crypto');
  const ticket = randomUUID();
  await withViewHost(
    async () => {},
    async (origin) => {
      for (const key of ['', randomUUID(), ticket]) {
        const res = await fetch(origin + '/view', {
          method: 'POST',
          headers: { origin, 'content-type': 'application/json', 'x-view-ticket': key },
          body: '{}',
        });
        assert.equal(res.status, key === ticket ? 200 : 403);
        await res.body?.cancel();
      }
    },
    undefined,
    { ticket, ephemeral: true },
    undefined,
    async () => ({ status: 'blocked' }),
  );
});

test('engagement responses reject hidden fields and mismatched actions before release', async () => {
  const selection = '00000000-0000-4000-8000-000000000001';
  const row = {
    selection,
    profile: selection,
    customer: 'Example',
    title: 'Release',
    team: 'FDE',
    lead: 'Lead',
    health: null,
    percent: null,
    day: null,
    summary: 'Unknown',
    assigned: true,
  } as const;
  const { allowedViewResult } = await import('../../src/server/view-contract.ts');
  const state = {
    search: 'release',
    tab: 'All',
    team: 'FDE',
    key: 0,
    direction: 1,
    scroll: 80,
  } as const;
  const remember = { version: 1, action: 'rememberList', selection, state } as const;
  const position = { ...state, selection };
  const other = { ...row, selection: '00000000-0000-4000-8000-000000000003' };
  const list = { status: 'complete', engagements: [row, other] };
  assert.ok(allowedViewResult(remember, { ...list, position }));
  for (const response of [
    list,
    { ...list, position: { ...position, selection: other.selection } },
    { ...list, position: { ...position, search: 'private' } },
    { ...list, position: { ...position, scroll: 0 } },
    { ...list, position, engagements: [row, row] },
    { ...list, position, engagements: [other] },
  ])
    assert.ok(!allowedViewResult(remember, response));
  assert.ok(allowedViewResult({ version: 1, action: 'engagements' }, list));
  assert.ok(
    !allowedViewResult({ version: 1, action: 'engagements' }, { ...list, engagements: [row, row] }),
  );
  const directory = { version: 1, action: 'directory' } as const;
  const tile = { selection, group: selection, label: 'Team', customer: 'Example' };
  const page = { status: 'complete', items: [tile] };
  assert.ok(allowedViewResult(directory, page));
  assert.ok(!allowedViewResult(directory, list));
  assert.ok(!allowedViewResult(directory, { ...page, items: [{ ...tile, notes: 'private' }] }));
  assert.ok(!allowedViewResult(directory, { ...page, cursor: 'invalid' }));
  const hidden = { ...row, notes: ['internal only'] };
  await withViewHost(
    async (request, send) => {
      send({
        status: 'complete',
        engagements: request.action === 'engagements' ? [hidden] : [row],
      });
    },
    async (origin) => {
      for (const request of [
        { action: 'engagements' },
        { action: 'engagement', selection },
        {
          action: 'profile',
          tab: 'Engagements',
          selection: '00000000-0000-4000-8000-000000000002',
          period: { from: '2026-01-01T00:00:00Z', to: '2026-04-01T00:00:00Z' },
        },
      ]) {
        const result = await fetch(origin + '/view', {
          method: 'POST',
          headers: { Origin: origin, 'Content-Type': 'application/json' },
          body: JSON.stringify({ version: 1, ...request }),
        });
        assert.equal(result.status, 500);
        assert.equal(await result.text(), '');
      }
    },
  );
});

test('review schedules require reviewer scope and cannot claim operation before review', async () => {
  const { allowedViewResult } = await import('../../src/server/view-contract.ts');
  const selection = '00000000-0000-4000-8000-000000000001';
  const request = { version: 1, action: 'engagement', selection } as const;
  const today = '2026-03-04';
  const row = {
    selection,
    profile: selection,
    customer: 'Example',
    title: 'Release',
    team: 'FDE',
    lead: 'Lead',
    health: null,
    percent: null,
    day: null,
    summary: 'Unknown',
    assigned: true,
    head: selection,
    start: today,
    target: null,
    today,
    goal: 'Release',
    report: 'No approved report.',
    reportDay: null,
    history: [],
    context: null,
    reviewedEffort: null,
    minutes: null,
    commitment: null,
    blocker: null,
    recovery: null,
    objectives: null,
    log: [],
    notes: null,
    canNote: false,
    canLog: false,
  };
  const allowed = (fields: object) =>
    allowedViewResult(request, { status: 'complete', engagement: { ...row, ...fields } });
  const reporting = { baseline: selection, evidence: selection, action: 'review', pending: null };
  const due = { days: 30, due: today, state: 'due', outcome: null };
  assert.ok(allowed({ reporting, reviews: [due] }));
  assert.ok(!allowed({ reviews: [due] }));
  assert.ok(!allowed({ reporting: { ...reporting, action: 'submit' }, reviews: [due] }));
  assert.ok(!allowed({ reporting, reviews: [{ ...due, outcome: 'independent' }] }));
  assert.ok(!allowed({ reporting, reviews: [{ ...due, privateNotes: 'Restricted' }] }));
  assert.ok(!allowed({ reporting, reviews: [due, due] }));
  assert.ok(
    allowed({ reporting, reviews: [{ ...due, state: 'reviewed', outcome: 'corrective' }] }),
  );
});
