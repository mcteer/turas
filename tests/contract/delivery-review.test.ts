import assert from 'node:assert/strict';
import test from 'node:test';
import type { DeliveryGrant } from '../../src/server/delivery-policy.ts';
import { reviewReport, type Submission } from '../../src/server/delivery-review.ts';

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const binding = { workspace: id(1), customer: id(2), workload: id(3), engagement: id(4), epoch: 1 };
const grant: DeliveryGrant = {
  ...binding,
  actor: id(5),
  role: 'User',
  assigned: true,
  active: true,
  from: 1,
  until: 20,
  actions: ['review'],
  audiences: ['delivery'],
};
const report: Submission = {
  ...binding,
  author: id(6),
  revision: id(7),
  baseline: id(8),
  head: id(9),
  health: 'Blocked',
  recovery: 'workaround',
  evidence: [id(10)],
  day: '2026-12-21',
};
const snapshot = {
  baseline: report.baseline,
  head: report.head,
  revision: report.revision,
  reviewer: grant.actor,
  day: '2026-12-21',
  evidence: report.evidence,
  customerVerified: false,
};
test('separate reviewer may record a workaround without declaring recovery', () => {
  assert.deepEqual(reviewReport(grant, report, snapshot, 2), {
    status: 'approve',
    resolved: false,
  });
  assert.deepEqual(reviewReport(grant, { ...report, recovery: 'verified' }, snapshot, 2), {
    status: 'missing-proof',
  });
  assert.deepEqual(
    reviewReport(
      grant,
      { ...report, recovery: 'verified', health: 'On Track' },
      { ...snapshot, customerVerified: true },
      2,
    ),
    { status: 'approve', resolved: true },
  );
});
test('scope loss, self-review and withdrawn proof cannot advance review', () => {
  for (const patch of [
    { author: grant.actor },
    { epoch: 2 },
    { customer: id(11) },
    { workload: id(12) },
  ]) {
    assert.equal(reviewReport(grant, { ...report, ...patch }, snapshot, 2).status, 'unavailable');
  }
  assert.equal(reviewReport(grant, report, snapshot, 20).status, 'unavailable');
  assert.equal(
    reviewReport(grant, report, { ...snapshot, evidence: [] }, 2).status,
    'missing-proof',
  );
});
test('stale head, pending revision and replan conflict even for authorized reviewers', () => {
  for (const field of ['head', 'revision', 'baseline']) {
    assert.equal(
      reviewReport(grant, report, { ...snapshot, [field]: id(11) }, 2).status,
      'conflict',
    );
  }
});
