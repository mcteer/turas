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
  for (const role of ['Admin', 'User'] as const) {
    assert.equal(
      reviewReport({ ...grant, role, assigned: false }, report, snapshot, 2).status,
      'unavailable',
    );
  }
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

test('report inputs are proposals only and decisions bind the exact current evidence', async () => {
  const { reportCommand } = await import('../../src/server/delivery-review.ts');
  const base = {
    key: id(20),
    expected: report.head,
    baseline: report.baseline,
    day: report.day,
    evidence: report.evidence,
  };
  const proposed = {
    ...base,
    action: 'submit',
    complete: [id(12), id(13)],
    summary: '  Workaround tested ',
    health: 'Blocked',
    recovery: 'workaround',
    blocker: 'Orders delayed',
    next: 'Rin to verify',
  };
  const decision = {
    ...base,
    action: 'review',
    revision: report.revision,
    decision: 'approve',
    reason: 'Proof checked',
  };
  assert.deepEqual(reportCommand(proposed), { ...proposed, summary: 'Workaround tested' });
  assert.deepEqual(reportCommand(decision), decision);
  for (const bad of [
    { ...proposed, author: id(6) },
    { ...proposed, customerVerified: true },
    { ...proposed, summary: ' ' },
    { ...proposed, complete: [id(12), id(12)] },
    { ...proposed, evidence: [] },
    { ...decision, reason: ' ' },
    { ...decision, revision: null },
    { ...decision, day: '2026-02-29' },
    { ...decision, decision: 'publish' },
  ])
    assert.equal(reportCommand(bad), null);
});

test('pending reports are inert and reviewed against a locked, complete objective set', async () => {
  const { decideReport } = await import('../../src/server/delivery-review.ts');
  const input = {
    action: 'submit',
    key: id(22),
    expected: report.head,
    baseline: report.baseline,
    day: report.day,
    evidence: report.evidence,
    complete: [id(12)],
    summary: 'Blocked',
    health: 'Blocked',
    recovery: 'open',
    blocker: 'Orders delayed',
    next: 'Review',
  };
  const locked = {
    ...snapshot,
    scope: { ...binding, actor: report.author },
    objectives: [id(12)],
    start: '2026-01-01',
    prior: null,
    pending: null,
  };
  const submitter = { ...grant, actor: report.author, actions: ['submit'] as const };
  const proposal = decideReport(submitter, input, locked, 2);
  assert.equal(proposal.status, 'apply');
  if (proposal.status !== 'apply') return;
  assert.equal(proposal.state, 'pending');
  assert.equal(
    decideReport(submitter, { ...input, complete: [id(13)] }, locked, 2).status,
    'missing-proof',
  );
  const verified = { ...input, recovery: 'verified' };
  assert.equal(decideReport(submitter, verified, locked, 2).status, 'missing-proof');
  assert.equal(
    decideReport(submitter, verified, { ...locked, customerVerified: true }, 2).status,
    'apply',
  );
  const recorded = {
    ...locked,
    head: id(23),
    prior: { key: input.key, digest: proposal.digest, effect: report.revision },
  };
  for (const change of [
    { workspace: id(51) },
    { customer: id(52) },
    { engagement: id(53) },
    { workload: id(54) },
    { epoch: 2 },
    { actor: id(56) },
  ]) {
    const scope = { ...locked.scope, ...change };
    for (const source of [locked, recorded])
      assert.equal(decideReport(submitter, input, { ...source, scope }, 2).status, 'unavailable');
  }
  assert.equal(
    decideReport(submitter, input, { ...recorded, baseline: id(55) }, 2).status,
    'conflict',
  );
  assert.equal(
    decideReport(submitter, input, { ...recorded, objectives: [] }, 2).status,
    'missing-proof',
  );
  const proven = decideReport(submitter, verified, { ...locked, customerVerified: true }, 2);
  assert.equal(proven.status, 'apply');
  if (proven.status === 'apply') {
    const prior = { ...recorded.prior, digest: proven.digest };
    assert.equal(
      decideReport(submitter, verified, { ...recorded, prior }, 2).status,
      'missing-proof',
    );
  }
  assert.equal(decideReport(submitter, input, recorded, 2).status, 'committed');
  assert.equal(
    decideReport({ ...submitter, assigned: false }, input, recorded, 2).status,
    'unavailable',
  );
  assert.equal(
    decideReport(submitter, { ...input, next: 'Changed' }, recorded, 2).status,
    'conflict',
  );
  assert.equal(decideReport(null, input, recorded, 2).status, 'unavailable');
  const review = {
    action: 'review',
    key: id(24),
    expected: report.head,
    baseline: report.baseline,
    day: report.day,
    evidence: report.evidence,
    revision: report.revision,
    decision: 'approve',
    reason: 'Rechecked',
  };
  const frame = { ...locked, scope: { ...binding, actor: grant.actor }, pending: report };
  assert.equal(
    decideReport(submitter, input, { ...locked, pending: report }, 2).status,
    'conflict',
  );
  assert.equal(decideReport(grant, review, frame, 2).status, 'apply');
  // An unrelated entry invalidates confirmation but leaves the pending revision available.
  const refreshed = { ...frame, head: id(25), pending: { ...report, head: id(25) } };
  assert.equal(decideReport(grant, review, refreshed, 2).status, 'conflict');
  assert.equal(
    decideReport(grant, { ...review, expected: refreshed.head }, refreshed, 2).status,
    'apply',
  );
  assert.equal(decideReport(grant, { ...review, revision: id(26) }, frame, 2).status, 'conflict');
  assert.equal(decideReport(grant, review, { ...frame, head: id(25) }, 2).status, 'conflict');
  assert.equal(decideReport(grant, review, { ...frame, evidence: [] }, 2).status, 'missing-proof');
  assert.equal(decideReport(grant, { ...review, decision: 'return' }, frame, 2).status, 'apply');
});
