import assert from 'node:assert/strict';
import test from 'node:test';
import { decideEntry, entryCommand } from '../../src/server/delivery-command.ts';
import { authorizeDelivery, type DeliveryGrant } from '../../src/server/delivery-policy.ts';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const scope = { workspace: id(1), customer: id(2), engagement: id(3), workload: id(4) };
const request = {
  ...scope,
  actor: id(5),
  epoch: 7,
  action: 'activity',
  audience: 'delivery',
} as const;
const grant: DeliveryGrant = {
  ...request,
  role: 'User',
  active: true,
  assigned: true,
  from: 1,
  until: 20,
  actions: ['activity', 'note', 'read'],
  audiences: ['delivery', 'team'],
};
const raw = {
  action: 'activity',
  key: id(6),
  expected: id(7),
  day: '2026-12-01',
  hours: 1,
  minutes: 20,
  work: ' Test ',
  diagnosis: '',
  solution: '',
  result: '',
};
const parse = (input: unknown) => entryCommand(input, '2026-12-01', '2026-12-21');
test('delivery checks scope, assignment, expiry and current epoch before any result', () => {
  assert.ok(authorizeDelivery(grant, request, 1));
  for (const patch of [
    { active: false },
    { assigned: false },
    { actor: id(8) },
    { actions: [] },
    { audiences: [] },
    { workspace: id(8) },
    { customer: id(8) },
    { engagement: id(8) },
    { workload: id(8) },
    { epoch: 8 },
    { until: 1 },
    { from: 2 },
  ]) {
    assert.equal(authorizeDelivery({ ...grant, ...patch }, request, 1), false);
  }
  assert.equal(authorizeDelivery(null, request, 2), false);
  assert.equal(authorizeDelivery({ ...grant, role: 'Admin', actions: [] }, request, 2), false);
  assert.equal(
    authorizeDelivery(
      { ...grant, role: 'Partner' },
      { ...request, action: 'note', audience: 'team' },
      2,
    ),
    false,
  );
});
test('entry rejects forged fields, invalid dates and impossible durations', () => {
  for (const patch of [
    { actor: id(9) },
    { day: '2026-11-31' },
    { day: '2026-12-22' },
    { hours: 0, minutes: 0 },
    { hours: 24, minutes: 1 },
    { minutes: 60 },
    { hours: 0.1 },
    { work: ' ' },
    { work: 'x'.repeat(751) },
    { result: 'x'.repeat(3001) },
  ]) {
    assert.equal(parse({ ...raw, ...patch }), null);
  }
  assert.ok(parse({ ...raw, hours: 24, minutes: 0, day: '2026-12-21' }));
  const note = { action: 'note', key: id(6), expected: id(7), text: 'x'.repeat(2000) };
  assert.ok(parse(note));
  assert.equal(parse({ ...note, text: ' ' }), null);
  assert.equal(parse({ ...note, text: `${note.text}x` }), null);
});
test('lost reply reconciles before stale head check and never after revocation', () => {
  const command = parse(raw);
  assert.ok(command);
  const first = decideEntry(grant, request, 2, command, id(7), null);
  assert.ok(first.status === 'apply');
  const receipt = { key: raw.key, digest: first.digest, effect: id(9) };
  const replay = parse({ ...raw, work: 'Test' });
  assert.ok(replay);
  assert.deepEqual(decideEntry(grant, request, 2, replay, id(8), receipt), {
    status: 'committed',
    effect: id(9),
  });
  // A later grant cannot inherit a confirmation issued before revocation.
  assert.equal(
    decideEntry({ ...grant, epoch: 9 }, { ...request, epoch: 9 }, 2, replay, id(8), receipt).status,
    'conflict',
  );
  assert.equal(decideEntry(grant, request, 2, command, id(8), null).status, 'conflict');
  assert.equal(decideEntry(grant, request, 20, command, id(8), receipt).status, 'unavailable');
  const changed = parse({ ...raw, work: 'Changed' });
  assert.ok(changed);
  assert.equal(decideEntry(grant, request, 2, changed, id(7), receipt).status, 'conflict');
  assert.equal(decideEntry(grant, request, 2, changed, id(7), undefined).status, 'pending');
});

test('coverage confirmation binds the exact contact, lead, account, commitments and current epoch', async () => {
  const { prepareCoverage, confirmCoverage } = await import(
    '../../src/server/delivery-continuity.ts'
  );
  const lead = { ...grant, actions: ['coverage'] as const };
  const proposal = {
    key: id(10),
    expected: id(11),
    contact: id(12),
    day: '2026-12-01',
    commitments: [{ day: '2026-12-04', action: 'Confirm independent drill' }],
  };
  const state = {
    ...scope,
    epoch: 7,
    lead: grant.actor,
    head: proposal.expected,
    previous: id(13),
    today: proposal.day,
    eligible: [{ revision: id(12), kind: 'TAM' as const }],
    prior: null,
  };
  let prepared = prepareCoverage(lead, state, proposal, 2);
  assert.ok(prepared);
  assert.equal(prepareCoverage(lead, state, { ...proposal, actor: id(50) }, 2), null);
  assert.equal(prepareCoverage(lead, state, { ...proposal, commitments: [] }, 2), null);
  for (const delta of [
    { lead: id(30) },
    { epoch: 8 },
    { eligible: [] },
    { customer: id(50) },
    { head: id(29) },
  ])
    assert.equal(
      confirmCoverage(lead, { ...state, ...delta }, prepared, prepared.token, 3).status,
      'unavailable',
    );
  assert.equal(confirmCoverage(lead, state, prepared, null, 3).status, 'cancelled');
  assert.equal(confirmCoverage(lead, state, prepared, prepared.token, 4).status, 'unavailable');
  const cancelled = prepared.token;
  prepared = prepareCoverage(lead, state, proposal, 3);
  assert.ok(prepared);
  assert.notEqual(prepared.token, cancelled);
  assert.equal(confirmCoverage(lead, state, prepared, prepared.token, 20).status, 'unavailable');
  assert.equal(
    confirmCoverage(
      lead,
      state,
      {
        ...prepared,
        command: { ...prepared.command, commitments: [{ day: '2026-12-04', action: 'Other' }] },
      },
      prepared.token,
      3,
    ).status,
    'unavailable',
  );
  const applied = confirmCoverage(lead, state, prepared, prepared.token, 3);
  assert.equal(applied.status, 'apply');
  if (applied.status !== 'apply') return;
  assert.equal(applied.retire, state.previous);
  const after = {
    ...state,
    head: id(19),
    previous: proposal.contact,
    prior: { key: proposal.key, digest: applied.digest, effect: id(19) },
  };
  assert.equal(confirmCoverage(lead, after, prepared, prepared.token, 4).status, 'committed');
  assert.equal(confirmCoverage(null, after, prepared, prepared.token, 4).status, 'unavailable');
});

test('explicit review binds the displayed change to the original chat, current grant and locked decision', async () => {
  const { prepareDeliveryReview } = await import('../../src/server/delivery-command.ts');
  const command = parse(raw);
  assert.ok(command);
  const resolved = decideEntry(grant, request, 3, command, raw.expected, null);
  assert.equal(resolved.status, 'apply');
  if (resolved.status !== 'apply') return;
  const decision = { ...resolved, command };
  const binding = { ...request, chat: id(8) };
  const prepare = () => prepareDeliveryReview(grant, binding, decision, 3);
  const review = prepare();
  assert.ok(review);
  const confirm = { action: 'confirm', token: review.preview.token };
  assert.equal(review.preview.audience, 'delivery');
  assert.deepEqual(review.preview.command, command);
  for (const changed of [
    { actor: id(10) },
    { epoch: 8 },
    { chat: id(9) },
    { engagement: id(11) },
  ]) {
    assert.equal(
      review.consume(grant, { ...binding, ...changed }, confirm, decision, 4),
      'unavailable',
    );
  }
  assert.equal(
    review.consume(grant, binding, { ...confirm, text: 'Yes' }, decision, 4),
    'unavailable',
  );
  assert.equal(
    review.consume(grant, binding, confirm, { ...decision, digest: 'f'.repeat(64) }, 4),
    'unavailable',
  );
  assert.equal(review.consume(grant, binding, confirm, decision, 20), 'unavailable');
  const separate = prepare();
  assert.ok(separate);
  const click = { action: 'confirm', token: separate.preview.token };
  assert.equal(separate.consume(grant, binding, click, decision, 5), 'confirmed');
  assert.equal(separate.consume(grant, binding, click, decision, 6), 'unavailable');
  const cancel = prepare();
  assert.ok(cancel);
  assert.equal(
    cancel.consume(grant, binding, { action: 'cancel', token: cancel.preview.token }, decision, 4),
    'cancelled',
  );
  assert.equal(
    cancel.consume(grant, binding, { action: 'confirm', token: cancel.preview.token }, decision, 5),
    'unavailable',
  );
});
