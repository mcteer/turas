import assert from 'node:assert/strict';
import test from 'node:test';
import { parseDelivery, parseRequest } from '../../src/server/view-contract.ts';

const id = 'bb998877-1111-4222-8333-111111111111';
const turn = { version: 1, action: 'turn', chat: id, turn: id, text: ' What is a rollback? ' };
const profile = {
  version: 1,
  action: 'profile',
  selection: id,
  tab: 'Maturity',
  period: { from: '2026-01-01T00:00:00Z', to: '2026-12-01T00:00:00Z' },
};
test('typed reads accept a bounded cursor and authorized selection shape', () => {
  assert.ok(parseRequest({ version: 1, action: 'directory' }));
  assert.ok(parseRequest({ version: 1, action: 'directory', assessed: true, cursor: id }));
  assert.equal(parseRequest({ version: 1, action: 'directory', assessed: 'admin' }), null);
  assert.ok(parseRequest({ version: 1, action: 'directory', cursor: id }));
  assert.deepEqual(parseRequest(profile), profile);
  const inquiry = { version: 1, action: 'engagement', selection: id };
  const remember = {
    ...inquiry,
    action: 'rememberList',
    state: { search: 'release', team: 'All', tab: 'Blocked', key: 1, direction: -1, scroll: 150 },
  };
  assert.deepEqual(parseRequest(remember), remember);
  for (const bad of [
    { actor: id },
    { key: 4 },
    { direction: 0 },
    { tab: 'all' },
    { scroll: -1 },
    { team: 'admin' },
    { search: 'x'.repeat(181) },
  ])
    assert.equal(parseRequest({ ...remember, state: { ...remember.state, ...bad } }), null);
  const save = {
    ...inquiry,
    action: 'saveEntry',
    entry: { action: 'note', key: id, expected: id, text: 'Status requested' },
  };
  const prepare = { ...save, review: { action: 'prepare', chat: id } };
  assert.deepEqual(parseRequest(prepare), prepare);
  const review = {
    ...inquiry,
    action: 'report',
    review: prepare.review,
    report: {
      action: 'review',
      key: id,
      expected: id,
      baseline: id,
      day: '2026-12-10',
      evidence: [id],
      revision: id,
      decision: 'return',
      reason: 'Missing independent verification',
    },
  };
  assert.deepEqual(parseRequest(review), review);
  const target = {
    version: 1,
    action: 'reviewTarget',
    customer: 'Alder',
    title: 'Engineering recovery',
    due: '2026-03-04',
  };
  assert.deepEqual(parseRequest(target), target);
  for (const patch of [
    { due: '2027-02-29' },
    { customer: '' },
    { title: ' ' },
    { owner: id },
    { customer: id, scope: id },
  ]) {
    assert.equal(parseRequest({ ...target, ...patch }), null);
  }
  const outcome = {
    ...inquiry,
    action: 'outcome',
    review: prepare.review,
    outcome: {
      key: id,
      due: '2027-01-02',
      evidence: id,
      followUp: { day: '2027-01-03', action: 'Repeat recovery' },
    },
  };
  assert.deepEqual(parseRequest(outcome), outcome);
  assert.equal(parseRequest({ ...outcome, review: undefined }), null);
  for (const patch of [
    { due: '2027-02-29' },
    { owner: id },
    { expected: id },
    { observed: {} },
    { evidence: '' },
    { followUp: { day: '2027-01-02', action: ' ' } },
    { followUp: { day: '2027-01-03', action: 'Verify', owner: id } },
  ]) {
    assert.equal(parseRequest({ ...outcome, outcome: { ...outcome.outcome, ...patch } }), null);
  }
  const coverage = {
    ...inquiry,
    action: 'coverage',
    review: prepare.review,
    coverage: {
      key: id,
      expected: id,
      contact: 'Ari',
      day: '2027-01-02',
      commitment: 'Check restoration',
    },
  };
  assert.deepEqual(parseRequest(coverage), coverage);
  assert.equal(parseRequest({ ...coverage, review: undefined }), null);
  for (const patch of [
    { lead: id },
    { contact: '' },
    { day: '2027-02-29' },
    { commitment: ' ' },
    { commitment: 'x'.repeat(751) },
  ]) {
    assert.equal(parseRequest({ ...coverage, coverage: { ...coverage.coverage, ...patch } }), null);
  }
  assert.equal(parseRequest({ ...review, review: undefined }), null);
  assert.equal(parseRequest({ ...review, report: { ...review.report, reviewer: id } }), null);
  for (const action of ['cancel', 'confirm']) {
    const reply = { ...save, review: { action, chat: id, token: id } };
    assert.deepEqual(parseRequest(reply), reply);
    assert.equal(parseRequest({ ...reply, review: { action, chat: id } }), null);
    assert.equal(parseRequest({ ...reply, review: { ...reply.review, actor: id } }), null);
  }
  assert.equal(parseRequest({ ...prepare, review: { ...prepare.review, token: id } }), null);
  for (const request of [inquiry, save, { version: 1, action: 'engagements' }]) {
    assert.deepEqual(parseRequest(request), request);
    assert.equal(parseRequest({ ...request, actor: id }), null);
  }
  assert.equal(parseRequest({ ...save, entry: { ...save.entry, author: id } }), null);
  assert.equal(parseRequest({ ...save, entry: { ...save.entry, text: ' ' } }), null);
  assert.deepEqual(parseRequest(turn), { ...turn, text: turn.text.trim() });
});
test('client fields cannot expand authority or select a write', () => {
  for (const key of ['role', 'scope', 'audience', 'workspace', 'actor', 'destination', 'access'])
    assert.equal(parseRequest({ ...profile, [key]: id }), null);
  for (const bad of [
    { ...turn, action: 'reviewRequirement' },
    { ...profile, selection: 'Alder' },
    { ...profile, tab: 'invalid' },
    { ...profile, version: 2 },
    { ...profile, period: { ...profile.period, from: profile.period.to } },
    { ...turn, hint: 'wrong' },
    null,
    [],
  ])
    assert.equal(parseRequest(bad), null);
});
test('turn bounds count unicode characters and reject oversized or empty input', () => {
  assert.ok(parseRequest({ ...turn, text: '😀'.repeat(2000) }));
  for (const text of ['   ', 'x'.repeat(2001), `${' '.repeat(65536)}x`])
    assert.equal(parseRequest({ ...turn, text }), null);
});
test('delivery projection rejects extras, invalid facts and oversized pages', () => {
  const fact = {
    status: 'recovery-open',
    observedAt: profile.period.from,
    proofNeeded: 'exercise',
  };
  assert.deepEqual(parseDelivery([fact]), [fact]);
  for (const bad of [
    [{ ...fact, internal: 'hidden' }],
    [{ ...fact, status: 'granted' }],
    [{ ...fact, observedAt: 'yesterday' }],
    Array(101).fill(fact),
    [null],
    {},
  ])
    assert.equal(parseDelivery(bad), null);
});

test('completed review calendars are profile-only and never increase the active count', async () => {
  const { allowedViewResult } = await import('../../src/server/view-contract.ts');
  const scope = parseRequest({ ...profile, tab: 'Engagements' });
  assert.ok(scope);
  const review = { days: 30, due: '2026-03-04', state: 'reviewed', outcome: 'corrective' };
  const calendar = { profile: id, title: 'Engineering recovery', reviews: [review] };
  const response = { status: 'complete', engagements: [], followUps: [calendar] };
  assert.ok(allowedViewResult(scope, response));
  assert.equal(allowedViewResult({ version: 1, action: 'engagements' }, response), false);
  for (const patch of [
    { profile: 'bb998877-1111-4222-8333-111111111112' },
    { reviews: [] },
    { reviews: [review, review] },
    { reviews: [{ ...review, state: 'overdue' }] },
    { reviews: [{ ...review, outcome: null }] },
    { reviews: [{ ...review, actor: id }] },
    { title: '' },
    { reason: 'private' },
  ])
    assert.equal(
      allowedViewResult(scope, { ...response, followUps: [{ ...calendar, ...patch }] }),
      false,
    );
  assert.equal(allowedViewResult(scope, { ...response, followUps: [calendar, calendar] }), false);
});

test('transfer confirmation accepts only a selection, current head, intent and bound chat', async () => {
  const { allowedViewResult } = await import('../../src/server/view-contract.ts');
  const transfer = { key: id, expected: id };
  const action = {
    version: 1,
    action: 'transfer',
    selection: id,
    transfer,
    review: { chat: id, action: 'prepare' },
  };
  const parsed = parseRequest(action);
  assert.ok(parsed);
  assert.deepEqual(parsed, action);
  const completed = { status: 'complete', general: 'Transfer recorded.' };
  assert.equal(allowedViewResult(parsed, completed), false);
  for (const patch of [
    { review: undefined },
    { review: { chat: id, action: 'confirm' } },
    { transfer: { ...transfer, owner: id } },
    { transfer: { ...transfer, expected: 'stale' } },
  ])
    assert.equal(parseRequest({ ...action, ...patch }), null);
  const confirmed = parseRequest({ ...action, review: { chat: id, action: 'confirm', token: id } });
  assert.ok(confirmed);
  assert.equal(allowedViewResult(confirmed, completed), true);
  assert.equal(allowedViewResult(confirmed, { ...completed, general: 'Coverage updated.' }), false);
});
