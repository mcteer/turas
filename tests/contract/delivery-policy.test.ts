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
  assert.equal(decideEntry(grant, request, 2, command, id(8), null).status, 'conflict');
  assert.equal(decideEntry(grant, request, 20, command, id(8), receipt).status, 'unavailable');
  const changed = parse({ ...raw, work: 'Changed' });
  assert.ok(changed);
  assert.equal(decideEntry(grant, request, 2, changed, id(7), receipt).status, 'conflict');
  assert.equal(decideEntry(grant, request, 2, changed, id(7), undefined).status, 'pending');
});
