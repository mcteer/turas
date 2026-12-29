import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  customerDigest,
  readAssessment,
  readPosture,
  readReviewBasis,
  reviewOutcome,
  reviewRequirement,
  submitProposal,
  validateCustomerRequest,
} from '../../src/server/data-customer.ts';
import {
  issuanceGrants,
  type ReviewGrant,
  reviewDeadlines,
  validateEnvelope,
  validateRequest,
} from '../../src/server/data-policy.ts';
import {
  canUseSource,
  decideReport,
  independentHandoff,
  recordCoverage,
  validateRecord,
} from '../../src/server/data-records.ts';
import {
  dimensionScores,
  permittedExemption,
  projectAssessment,
} from '../../src/server/data-rubric.ts';

function subject(index: number) {
  const suffix = String(index).padStart(12, '0');
  return {
    customerId: `11111111-1111-4111-8111-${suffix}`,
    scope: {
      id: `22222222-2222-4222-8222-${suffix}`,
      revisionId: `33333333-3333-4333-8333-${suffix}`,
    },
    track: 'engineering',
  };
}

const first = subject(1);
const period = { from: '2024-02-28T00:00:00.000Z', to: '2024-03-01T00:00:00.000Z' };
const asOf = '2024-02-29T12:00:00.000Z';
const request = {
  version: 1,
  action: 'readPosture',
  subjects: [first],
  mode: 'current',
  period,
  audience: 'delivery',
  projection: 'brief',
};

test('direct assessment read refuses a customer outside the server scope before storage', async () => {
  let opened = false;
  const identity = {
    workspace: randomUUID(),
    principal: randomUUID(),
    actor: randomUUID(),
    access: 1,
    policy: 1,
    destination: 'profile' as const,
    allowedAudience: 'internal' as const,
    customers: [subject(2).customerId],
  };
  const results: unknown[] = [];
  await readAssessment(
    async () => {
      opened = true;
      throw Error('storage reached');
    },
    identity,
    first.customerId,
    first.scope.id,
    null,
    (value) => results.push(value),
  );
  assert.equal(opened, false);
  assert.deepEqual(results, [null]);
});

test('direct assessment read requires the internal audience before storage', async () => {
  let opened = false;
  const identity = {
    workspace: randomUUID(),
    principal: randomUUID(),
    actor: randomUUID(),
    access: 1,
    policy: 1,
    destination: 'profile' as const,
    allowedAudience: 'delivery' as const,
    customers: [first.customerId],
  };
  const results: unknown[] = [];
  await readAssessment(
    async () => {
      opened = true;
      throw Error('storage reached');
    },
    identity,
    first.customerId,
    first.scope.id,
    null,
    (value) => results.push(value),
  );
  assert.equal(opened, false);
  assert.deepEqual(results, [null]);
});

test('readPosture accepts current and historical shapes but no missing or unknown fields', () => {
  assert.equal(validateRequest(request), true);
  assert.equal(
    validateRequest({
      ...request,
      subjects: [first, { ...subject(2), track: 'business' }],
      mode: { asOf },
      audience: 'internal',
      projection: 'detail',
    }),
    true,
  );
  for (const value of [null, false, [], JSON.stringify(request), {}, { ...request, extra: true }]) {
    assert.equal(validateRequest(value), false);
  }
  for (const key of Object.keys(request)) {
    const missing: Record<string, unknown> = { ...request };
    delete missing[key];
    assert.equal(validateRequest(missing), false, key);
  }
  for (const patch of [
    { version: 2 },
    { version: '1' },
    { action: 'readAll' },
    { mode: 'historical' },
    { mode: {} },
    { mode: { asOf, now: asOf } },
    { audience: 'public' },
    { projection: '*' },
    { period: { ...period, inclusive: true } },
    { subjects: first },
    { subjects: [null] },
    { subjects: [{ ...first, track: 'all' }] },
    { subjects: [{ ...first, scope: { id: first.scope.id } }] },
    { subjects: [{ ...first, scope: { ...first.scope, head: true } }] },
  ]) {
    assert.equal(validateRequest({ ...request, ...patch }), false, JSON.stringify(patch));
  }
});

test('callers cannot supply identity, authority, a destination or a query predicate', () => {
  for (const patch of [
    { role: 'Admin' },
    { actor: first.customerId },
    { workspaceId: first.customerId },
    { session: {} },
    { approved: true },
    { now: asOf },
    { destination: 'export' },
    { predicate: 'TRUE' },
    { subjects: [{ ...first, grantId: first.customerId }] },
  ]) {
    assert.equal(validateRequest({ ...request, ...patch }), false, JSON.stringify(patch));
  }
});

test('all customer, scope and revision references must be UUIDs', () => {
  for (const bad of [null, 1, '', first.customerId.slice(1), `z${first.customerId.slice(1)}`]) {
    for (const invalid of [
      { ...first, customerId: bad },
      { ...first, scope: { ...first.scope, id: bad } },
      { ...first, scope: { ...first.scope, revisionId: bad } },
    ]) {
      assert.equal(validateRequest({ ...request, subjects: [invalid] }), false);
    }
  }
});

test('period and asOf require real UTC instants; a period must be nonempty and ordered', () => {
  for (const bad of [
    null,
    0,
    '2024-02-29',
    '2024-02-29T12:00:00',
    '2024-02-30T12:00:00.000Z',
    '2023-02-29T12:00:00.000Z',
    '2024-02-29T12:60:00.000Z',
  ]) {
    assert.equal(validateRequest({ ...request, mode: { asOf: bad } }), false);
    for (const key of ['from', 'to']) {
      assert.equal(validateRequest({ ...request, period: { ...period, [key]: bad } }), false);
    }
  }
  for (const invalid of [
    { from: period.from },
    { from: period.from, to: period.from },
    { from: period.to, to: period.from },
  ]) {
    assert.equal(validateRequest({ ...request, period: invalid }), false);
  }
});

test('accept 20 distinct scopes; reject empty, duplicate or oversized sets without truncating', () => {
  const subjects = Array.from({ length: 20 }, (_, i) => subject(i + 1));
  assert.equal(validateRequest({ ...request, subjects }), true);
  const duplicate = { track: first.track, scope: { ...first.scope }, customerId: first.customerId };
  for (const invalid of [[], [first, duplicate], [...subjects, subject(21)]]) {
    const before = structuredClone(invalid);
    assert.equal(validateRequest({ ...request, subjects: invalid }), false);
    assert.deepEqual(invalid, before);
  }
});

test('envelope bounds each nested list independently at 100 entries', () => {
  const list = Array.from({ length: 100 }, (_, i) => i);
  const value = { groups: [{ members: list }, { members: [...list] }] };
  assert.equal(validateEnvelope(value), true);
  value.groups[1].members.push(100);
  assert.equal(validateEnvelope(value), false);
  assert.equal(value.groups[1].members.length, 101);
});

test('envelope counts serialized UTF-8 bytes including escapes and rejects 64 KiB plus one', () => {
  const value = { text: 'é\n' };
  const limit = 64 * 1024;
  value.text += 'a'.repeat(limit - Buffer.byteLength(JSON.stringify(value)));
  assert.equal(Buffer.byteLength(JSON.stringify(value)), limit);
  assert.equal(validateEnvelope(value), true);
  value.text += 'b';
  assert.equal(validateEnvelope(value), false);
  assert.equal(Buffer.byteLength(JSON.stringify(value)), limit + 1);
});

function rejectsRecordChanges(record: object, patches: object[]) {
  assert.equal(validateRecord(record), true);
  for (const patch of patches) {
    assert.equal(validateRecord({ ...record, ...patch }), false, JSON.stringify(patch));
  }
}

const member = {
  teamId: randomUUID(),
  teamRevisionId: randomUUID(),
  workloadId: randomUUID(),
  workloadRevisionId: randomUUID(),
};
const operator = {
  type: 'relationship',
  id: randomUUID(),
  revisionId: randomUUID(),
  partyRef: 'procurement-operator',
  role: 'operator',
  teamId: member.teamId,
  responsibility: 'Run and reconcile manual approvals',
  validFrom: period.from,
  validTo: period.to,
  designationEvidenceId: null,
} as const;
const proof = { evidenceRevisionId: randomUUID(), locator: 'Exercise log, line 5' };

test('DATA03 profile admits all four footprints without inventing owners or eligibility', () => {
  const profile = {
    type: 'profile',
    displayName: 'Alder',
    lifecycle: 'active',
    effectiveFrom: period.from,
    footprint: 'mixed',
    entryMotion: 'web-first',
    existingCapabilities: '  Manual approvals  ',
    businessSponsorId: null,
    technicalOwnerId: null,
    strategicOwnerId: null,
  };
  for (const footprint of ['greenfield', 'web', 'agent-gateway', 'mixed']) {
    const record = { ...profile, footprint };
    const before = structuredClone(record);
    assert.equal(validateRecord(record), true);
    assert.deepEqual(record, before);
  }
  rejectsRecordChanges(profile, [
    { footprint: 'cloud' },
    { entryMotion: 'unknown' },
    { displayName: ' \t' },
    { effectiveFrom: '2024-02-30T00:00:00Z' },
    { maturity: 'Scale' },
  ]);
});

test('DATA03 scope membership pins both revisions and disallows duplicate stable pairs', () => {
  const scope = {
    type: 'scope',
    kind: 'pair',
    risk: 'medium',
    effectiveFrom: period.from,
    members: [member],
  };
  const changed = { ...member, workloadRevisionId: randomUUID() };
  const other = { ...changed, workloadId: randomUUID() };
  const before = structuredClone(scope);
  const successor = { ...scope, effectiveFrom: asOf, members: [changed] };
  assert.equal(validateRecord(successor), true);
  assert.deepEqual(scope, before);
  for (const kind of ['group', 'portfolio']) {
    const group = { ...scope, kind, members: [member, other] };
    rejectsRecordChanges(group, [{ members: [] }, { members: [member, changed] }]);
  }
  rejectsRecordChanges(scope, [
    { members: [] },
    { members: [member, other] },
    { members: [{ ...member, teamRevisionId: null }] },
    { members: [{ ...member, workloadRevisionId: 1 }] },
  ]);
});

test('DATA03 product reports retain unfamiliar spelling, unknown vendor and version, and dated kind', () => {
  const product = {
    type: 'product',
    workloadRevisionId: member.workloadRevisionId,
    reportedName: '  Vendor? / ALDer+  ',
    vendor: null,
    productId: null,
    feature: 'Manual routing',
    reportedVersion: null,
    environment: null,
    kind: 'observed-use',
    entitlementState: null,
    observedFrom: period.from,
    observedTo: null,
  };
  for (const kind of ['interest', 'entitlement', 'proposal', 'observed-use']) {
    const record = { ...product, kind, entitlementState: kind === 'entitlement' ? 'active' : null };
    const before = structuredClone(record);
    assert.equal(validateRecord(record), true);
    assert.deepEqual(recordCoverage([[record]], true), { status: 'complete', items: [before] });
  }
  rejectsRecordChanges(product, [
    { kind: 'released' },
    { entitlementState: 'active' },
    { reportedName: ' ' },
    { observedTo: period.from },
  ]);
});

const handoff = {
  type: 'handoff',
  scopeRevisionId: first.scope.revisionId,
  deliveryMode: 'co-built',
  deliveryLeadId: randomUUID(),
  operatorId: operator.revisionId,
  acceptanceTest: 'Reconcile approvals after restoration',
  deliveryState: 'complete',
  acceptedAt: asOf,
  acceptedBy: operator.revisionId,
  exerciseKind: 'recovery',
  performerId: operator.revisionId,
  exercisedAt: asOf,
  result: 'passed',
  fdeIntervention: false,
  riskNotes: null,
  nextReviewAt: null,
  proof,
};

test('DATA03 independence requires a dated receiving operator, passed exercise and no intervention', () => {
  rejectsRecordChanges(operator, [
    { validTo: operator.validFrom },
    { responsibility: ' ' },
    { role: 'Admin' },
  ]);
  for (const deliveryMode of ['customer-led', 'partner-assisted', 'co-built']) {
    const record = { ...handoff, deliveryMode };
    assert.equal(validateRecord(record), true);
    assert.equal(independentHandoff(record, operator, member.teamId), true);
  }
  rejectsRecordChanges(handoff, [
    { acceptedBy: null },
    { acceptedAt: null },
    { proof: null },
    { performedBy: operator.id },
    { performerId: null },
    { exercisedAt: null },
    { proof: { ...proof, locator: ' ' } },
  ]);
  const untested = {
    ...handoff,
    exerciseKind: null,
    performerId: null,
    exercisedAt: null,
    result: null,
    fdeIntervention: null,
    proof: null,
  };
  for (const record of [
    untested,
    { ...handoff, result: 'failed' },
    { ...handoff, fdeIntervention: true },
  ]) {
    assert.equal(validateRecord(record), true);
    assert.equal(independentHandoff(record, operator, member.teamId), false);
  }
  for (const change of [
    { revisionId: randomUUID() },
    { validTo: asOf },
    { validFrom: period.to, validTo: null },
    { role: 'delivery-lead' },
    { teamId: randomUUID() },
  ]) {
    assert.equal(independentHandoff(handoff, { ...operator, ...change }, member.teamId), false);
  }
});

test('DATA03 exhausted hours and completed delivery do not close recovery without dated proof', () => {
  const open = {
    type: 'observation',
    scopeRevisionId: first.scope.revisionId,
    kind: 'commitment',
    text: 'Delivery complete; zero hours left. Manual fallback not exercised.',
    observedAt: asOf,
    ownerId: operator.revisionId,
    dueAt: null,
    status: 'recovery-open',
    originalRule: null,
    customerImpact: 'Approvals stall during an outage',
    proofNeeded: 'Manual fallback, reconciliation and restoration',
    recoveryProof: null,
  };
  rejectsRecordChanges(open, [
    { ownerId: null },
    { customerImpact: ' ' },
    { proofNeeded: null },
    { status: 'recovery-closed' },
  ]);
  const recoveryProof = { ...proof, exercisedAt: asOf, result: 'passed' };
  const closed = { ...open, text: 'Fallback exercised', status: 'recovery-closed', recoveryProof };
  rejectsRecordChanges(closed, [
    { recoveryProof: { ...recoveryProof, result: 'failed' } },
    { recoveryProof: { ...recoveryProof, exercisedAt: null } },
    { recoveryProof: { ...recoveryProof, evidenceRevisionId: null } },
  ]);
});

const evidence = {
  type: 'evidence',
  origin: 'operator-log',
  recordType: 'exercise',
  externalKey: 'manual-fallback',
  externalRevision: 'v1',
  scopeId: first.scope.id,
  scopeRevisionId: first.scope.revisionId,
  sourceType: 'exercise-log',
  exercise: null,
  dimensionLevels: null,
  creationEvidenceId: null,
  claimKind: 'observation',
  observerId: operator.revisionId,
  observedAt: asOf,
  capturedAt: period.to,
  verificationMethod: null,
  verifiedAt: null,
  confidence: 'unknown',
  risk: 'medium',
  audience: 'delivery',
  classification: 'customer',
  expiresAt: null,
  locator: proof.locator,
  excerpt: '  Fallback passed.\n',
  protectedRef: null,
};

test('DATA03 exercise attribution is dated, verified and tied to a specific passage and test', () => {
  const exercise = {
    kind: 'recovery',
    performerId: operator.revisionId,
    acceptanceTest: 'Rollback',
    result: 'passed',
  };
  const log = { ...evidence, exercise, verificationMethod: 'witnessed', verifiedAt: period.to };
  rejectsRecordChanges(log, [
    { locator: null },
    { verifiedAt: null, verificationMethod: null },
    { claimKind: 'public-report' },
    { exercise: { ...exercise, result: 'complete' } },
    { exercise: { ...exercise, acceptanceTest: ' ' } },
    { exercise: { ...exercise, performerId: null } },
    { exercise: { ...exercise, kind: 'delivery' } },
  ]);
  assert.equal(validateRecord({ ...log, exercise: { ...exercise, result: 'failed' } }), true);
});

test('DATA03 evidence retains its original dated passage or a pinned protected version, never authority', () => {
  const protectedRef = { version: 'object-v1', digest: 'a'.repeat(64) };
  for (const claimKind of [
    'confirmed-fact',
    'observation',
    'public-report',
    'estimate',
    'question',
  ]) {
    const record = {
      ...evidence,
      claimKind,
      verificationMethod: 'log review',
      verifiedAt: period.to,
    };
    assert.equal(validateRecord(record), true);
  }
  const pinned = { ...evidence, excerpt: null, protectedRef };
  rejectsRecordChanges(pinned, [
    { protectedRef: null },
    { protectedRef: { ...protectedRef, digest: 'bad' } },
    { protectedRef: { ...protectedRef, version: 'https://example.invalid/file?token=marker' } },
  ]);
  rejectsRecordChanges(evidence, [
    { capturedAt: period.from },
    { verificationMethod: 'review' },
    { verifiedAt: period.to },
    { verificationMethod: 'review', verifiedAt: period.from },
    { expiresAt: asOf },
    { excerpt: '\n' },
    { protectedRef },
    { authorized: true },
    { current: true },
  ]);
});

test('DATA03 keeps opposing sources and original operators, marks missing pages partial and drops denied buffers', () => {
  const later = { ...operator, revisionId: randomUUID(), validFrom: period.to, validTo: null };
  const opposition = {
    ...evidence,
    externalKey: 'independent-control',
    excerpt: 'Fallback failed reconciliation.',
  };
  const rows = [
    { operator, source: evidence },
    {
      operator: later,
      source: { ...opposition, observerId: later.revisionId, observedAt: period.to },
    },
  ];
  const before = structuredClone(rows);
  const pages = [[rows[0]], [rows[1]]];
  assert.deepEqual(recordCoverage(pages, true), { status: 'complete', items: before });
  assert.deepEqual(recordCoverage([pages[0], null, pages[1]], true), {
    status: 'partial',
    items: before,
  });
  assert.deepEqual(recordCoverage([pages[0], null], false), { status: 'unavailable' });
  assert.deepEqual(rows, before);
});

// The server resolves the exact original report identity, permission and head under lock.
// Neither these decisions nor the competing digests are fields on a submitted record.
const sourceInput = {
  customerId: first.customerId,
  scopeId: first.scope.id,
  digest: 'a'.repeat(64),
  authorized: true,
  current: true,
};
const original = {
  customerId: first.customerId,
  scopeId: first.scope.id,
  digest: sourceInput.digest,
  generation: 4,
  conflicts: [] as string[],
};

test('DATA03 prior report identity precedes stale checks; only distinct conflicts advance generation', () => {
  const before = structuredClone(original);
  assert.deepEqual(decideReport(sourceInput, null), { status: 'apply', generation: 1 });
  const stale = { ...sourceInput, current: false };
  assert.deepEqual(decideReport(stale, null), { status: 'stale' });
  assert.deepEqual(decideReport(stale, original), { status: 'duplicate', generation: 4 });
  const competing = { ...stale, digest: 'b'.repeat(64) };
  assert.deepEqual(decideReport(competing, original), {
    status: 'reconciliation_required',
    generation: 5,
  });
  assert.deepEqual(original, before);
  const disputed = { ...original, generation: 5, conflicts: [competing.digest] };
  assert.deepEqual(decideReport(competing, disputed), { status: 'duplicate', generation: 5 });
  assert.deepEqual(decideReport(sourceInput, disputed), { status: 'duplicate', generation: 5 });
  const another = { ...stale, digest: 'c'.repeat(64) };
  assert.deepEqual(decideReport(another, disputed), {
    status: 'reconciliation_required',
    generation: 6,
  });
  const twice = { ...original, generation: 6, conflicts: [competing.digest, another.digest] };
  assert.deepEqual(decideReport(competing, twice), { status: 'duplicate', generation: 6 });
  assert.deepEqual(twice.digest, original.digest);
});

test('DATA03 a hidden or cross-scope report cannot be rebound, replaced or probed by digest', () => {
  const before = structuredClone(original);
  const denied = { status: 'unavailable' };
  assert.deepEqual(decideReport({ ...sourceInput, authorized: false }, null), denied);
  for (const patch of [
    { authorized: false },
    { customerId: randomUUID() },
    { scopeId: randomUUID() },
  ]) {
    const input = { ...sourceInput, ...patch };
    assert.deepEqual(decideReport(input, original), denied);
    assert.deepEqual(decideReport({ ...input, digest: 'd'.repeat(64) }, original), denied);
  }
  assert.deepEqual(original, before);
});

test('DATA03 current proof needs present access, exact generation and an unconflicted admitted revision', () => {
  const source = {
    authorized: true,
    state: 'admitted',
    generation: 4,
    conflicts: [] as string[],
    expiresAt: period.to,
  };
  assert.equal(canUseSource(source, 4, asOf), true);
  assert.equal(canUseSource(source, 4, period.to), false);
  assert.equal(canUseSource(source, 3, asOf), false);
  assert.equal(canUseSource({ ...source, authorized: false }, 4, asOf), false);
  for (const state of ['pending', 'withdrawn', 'disputed', 'superseded']) {
    assert.equal(canUseSource({ ...source, state }, 4, asOf), false);
  }
  // Conflict history includes resolved digests: even a refreshed generation cannot revive it.
  const conflicted = { ...source, generation: 5, conflicts: ['b'.repeat(64)] };
  assert.equal(canUseSource(conflicted, 4, asOf), false);
  assert.equal(canUseSource(conflicted, 5, asOf), false);
  assert.equal(canUseSource(source, 4, asOf), true);
});

// The server derives the complete code set before selecting grants. S2.evals is
// reviewed as inapplicable and S2.recovery is unknown; neither leaves the set.
const includedCodes = [
  'S1.owner',
  'S1.approval',
  'S1.checks',
  'S1.use',
  'S1.benefit',
  'S2.controls',
  'S2.denial',
  'S2.failure',
  'S2.evals',
  'S2.monitor',
  'S2.recovery',
];
function issuanceFixture() {
  const context = {
    workspace: randomUUID(),
    customer: first.customerId,
    membershipId: randomUUID(),
    scopeId: first.scope.id,
    rubricId: randomUUID(),
    authorized: true,
    access: 3,
    expectedAccess: 3,
    now: Date.parse('2026-12-20T12:00:00Z'),
    submitters: [randomUUID(), randomUUID()],
  };
  const { workspace, customer, membershipId, scopeId, rubricId, now } = context;
  const grantorId = randomUUID();
  const grants: ReviewGrant[] = includedCodes.map((requirementCode) => ({
    workspace,
    customer,
    membershipId,
    scopeId,
    rubricId,
    requirementCode,
    grantorId,
    id: randomUUID(),
    version: 1,
    validFrom: now,
    validTo: now + 1000,
    revokedAt: null,
  }));
  return { context, grants };
}

test('DATA04 dispatch retains original authority, not the shorter command attempt', () => {
  const {
    context: { now },
    grants,
  } = issuanceFixture();
  const long = grants.map((g) => ({ ...g, validTo: now + 90000 }));
  assert.deepEqual(reviewDeadlines(now, now + 60000, long), {
    attempt: now + 30000,
    dispatch: now + 60000,
  });
  assert.deepEqual(reviewDeadlines(now, now + 120000, long), {
    attempt: now + 30000,
    dispatch: now + 90000,
  });
  for (const patch of [{ validTo: now + 1000 }, { revokedAt: now + 1000 }]) {
    assert.deepEqual(reviewDeadlines(now, now + 120000, long.with(2, { ...long[2], ...patch })), {
      attempt: now + 1000,
      dispatch: now + 1000,
    });
  }
  assert.equal(reviewDeadlines(now, now, long), null);
  assert.equal(reviewDeadlines(now, now + 1000, []), null);
  assert.equal(
    reviewDeadlines(now, now + 1000, long.with(0, { ...long[0], revokedAt: now })),
    null,
  );
});

test('DATA04 initial issuance binds one distinct current grant per code, including unknown and exempt findings', () => {
  const { context, grants } = issuanceFixture();
  const expected = Object.fromEntries(grants.map((g) => [g.requirementCode, g.id]));
  assert.deepEqual(issuanceGrants(context, includedCodes, grants.toReversed()), expected);
  for (const [index, grant] of grants.entries()) {
    assert.equal(
      issuanceGrants(context, includedCodes, grants.toSpliced(index, 1)),
      null,
      grant.requirementCode,
    );
    const split = grants.with(index, { ...grant, membershipId: randomUUID() });
    assert.equal(issuanceGrants(context, includedCodes, split), null, grant.requirementCode);
  }
  const swapped = grants.with(1, { ...grants[1], id: grants[0].id });
  assert.equal(issuanceGrants(context, includedCodes, swapped), null);
});

test('DATA04 qualification cannot supply access, survive a stale binding or authorize a submitter', () => {
  const { context, grants } = issuanceFixture();
  for (const patch of [
    { authorized: false },
    { access: context.access + 1 },
    { submitters: [...context.submitters, context.membershipId] },
    { workspace: randomUUID() },
    { customer: randomUUID() },
    { scopeId: randomUUID() },
    { rubricId: randomUUID() },
    { now: grants[0].validTo },
  ]) {
    assert.equal(issuanceGrants({ ...context, ...patch }, includedCodes, grants), null);
  }
  for (const patch of [
    { validFrom: context.now + 1 },
    { validTo: context.now },
    { revokedAt: context.now },
    { requirementCode: 'S3.path' },
    { scopeId: randomUUID() },
    { rubricId: randomUUID() },
  ]) {
    const changed = grants.with(3, { ...grants[3], ...patch });
    assert.equal(issuanceGrants(context, includedCodes, changed), null);
  }
});

const exemption = {
  reviewerId: randomUUID(),
  reviewedAt: '2026-12-20T12:00:00Z',
  reason: 'Reviewed deterministic non-agentic workflow',
  authorized: true,
};
const workload = { agentic: false, creationRequired: false, usesModel: false, proven: true };
const dimensions = [
  ['A', 0, 'unknown'],
  ['P', 0, 'absent'],
  ['G', 1, 'once'],
  ['V', 2, 'repeated'],
  ['C', null, 'inapplicable'],
  ['B', 3, 'independent'],
  ['L', 4, 'improving'],
] as const;
function dimensionFixture() {
  return dimensions.map(([dimension, score, basis]) => ({
    dimension,
    score,
    basis,
    proof:
      basis === 'unknown'
        ? null
        : { revisionId: randomUUID(), basis, authorized: true, current: true },
    review: basis === 'inapplicable' ? exemption : null,
  }));
}

test('DATA04 seven separate dimensions preserve both zero bases, levels 1–4 and reviewed null', () => {
  const rows = dimensionFixture();
  assert.deepEqual(dimensionScores(rows.toReversed(), workload), {
    A: { score: 0, basis: 'unknown' },
    P: { score: 0, basis: 'absent' },
    G: { score: 1, basis: 'once' },
    V: { score: 2, basis: 'repeated' },
    C: { score: null, basis: 'inapplicable' },
    B: { score: 3, basis: 'independent' },
    L: { score: 4, basis: 'improving' },
  });
  assert.equal(dimensionScores(rows.with(1, rows[0]), workload), null);
  for (const [index, row] of rows.entries()) {
    assert.equal(dimensionScores(rows.toSpliced(index, 1), workload), null);
    if (!row.proof) continue;
    for (const proof of [
      null,
      { ...row.proof, authorized: false },
      { ...row.proof, current: false },
    ]) {
      assert.equal(
        dimensionScores(rows.with(index, { ...row, proof }), workload),
        null,
        row.dimension,
      );
    }
  }
  assert.equal(dimensionScores(rows.with(2, { ...rows[2], score: 4 }), workload), null);
  assert.equal(dimensionScores(rows.with(6, { ...rows[6], proof: rows[2].proof }), workload), null);
});

test('DATA04 only proven non-model evals and non-agentic C outside creation allow dated exemptions', () => {
  const rows = dimensionFixture();
  for (const code of ['C', 'S2.evals']) {
    assert.equal(permittedExemption(code, exemption, workload), true);
    assert.equal(permittedExemption(code, exemption, { ...workload, proven: false }), false);
    for (const review of [
      null,
      { ...exemption, reviewerId: '' },
      { ...exemption, reviewedAt: '' },
      { ...exemption, reason: ' ' },
      { ...exemption, authorized: false },
    ]) {
      assert.equal(permittedExemption(code, review, workload), false);
    }
  }
  assert.equal(permittedExemption('S2.evals', exemption, { ...workload, usesModel: true }), false);
  for (const code of ['S1.checks', 'S2.failure', 'S2.recovery', 'V', 'G']) {
    assert.equal(permittedExemption(code, exemption, workload), false);
  }
  for (const patch of [{ agentic: true }, { creationRequired: true }]) {
    assert.equal(dimensionScores(rows, { ...workload, ...patch }), null);
  }
  assert.equal(dimensionScores(rows.with(4, { ...rows[4], review: null }), workload), null);
  assert.equal(dimensionScores(rows.with(4, { ...rows[4], score: 0 }), workload), null);
});

// The trusted evaluator supplies effective results; scores and proposed targets are not gates.
const monitor = {
  code: 'S2.monitor',
  ownerId: randomUUID(),
  reason: 'expired',
  risk: 'medium',
  action: 'Renew cost alerts',
  acceptanceTest: 'Trigger and acknowledge a budget alert',
  baseline: '20 minutes',
  target: '10 minutes',
  measurementGap: null,
  reviewTrigger: 'Next deployment',
};
const recovery = {
  code: 'S2.recovery',
  ownerId: randomUUID(),
  reason: 'unknown',
  risk: 'high',
  action: 'Exercise manual fallback',
  acceptanceTest: 'Reconcile one approval and restore service',
  baseline: null,
  target: null,
  measurementGap: 'No rehearsal duration',
  reviewTrigger: 'After rehearsal',
};

test('DATA04 scoped gaps retain actionable detail in journey order; a proposed target confers no stage', () => {
  const owner = {
    ...recovery,
    code: 'S1.owner',
    action: 'Name the operator',
    acceptanceTest: 'Confirm ownership',
  };
  const scope = {
    scopeRevisionId: first.scope.revisionId,
    track: 'engineering',
    coverage: 'complete',
    verifiedStage: null,
    proposedTarget: 3,
  } as const;
  const gaps = [recovery, monitor, owner];
  const before = structuredClone(gaps);
  assert.deepEqual(projectAssessment({ ...scope, gaps }), {
    ...scope,
    firstUnmet: 'S1.owner',
    gaps: [owner, monitor, recovery],
  });
  assert.deepEqual(gaps, before);
  assert.equal(projectAssessment({ ...scope, scopeRevisionId: '', gaps }), null);
  for (const patch of [
    { ownerId: '' },
    { action: ' ' },
    { acceptanceTest: '' },
    { reviewTrigger: '' },
    { measurementGap: null },
    { measurementGap: 'missing', baseline: '2', target: '1' },
  ]) {
    assert.equal(projectAssessment({ ...scope, gaps: [owner, { ...recovery, ...patch }] }), null);
  }
});

test('DATA04 business scope reports linked creation first; missing coverage withholds dependent conclusions', () => {
  const linked = { ...recovery, code: 'S5.loop', action: 'Verify two complete creation cycles' };
  const fallback = { ...recovery, code: 'S6.fallback', reason: 'failed' };
  const scope = {
    scopeRevisionId: subject(2).scope.revisionId,
    track: 'business',
    coverage: 'complete',
    verifiedStage: 3,
    proposedTarget: 6,
    gaps: [fallback, linked],
  } as const;
  assert.deepEqual(projectAssessment(scope), {
    ...scope,
    firstUnmet: 'S5.loop',
    gaps: [linked, fallback],
  });
  const partial = projectAssessment({ ...scope, coverage: 'partial' });
  assert.ok(partial);
  assert.equal(partial.coverage, 'partial');
  assert.equal(partial.verifiedStage, null);
  assert.equal(partial.firstUnmet, null);
  assert.equal('customerStage' in partial, false);
});

test('DATA04 operational attestations require exact verified evidence, seven ordered levels and a typed cycle', () => {
  const levels = [
    'once',
    'repeated',
    'independent',
    'improving',
    'inapplicable',
    'absent',
    'unknown',
  ];
  const log = {
    ...evidence,
    verificationMethod: 'inspected',
    verifiedAt: period.to,
    dimensionLevels: levels,
    creationEvidenceId: operator.revisionId,
  };
  rejectsRecordChanges(log, [
    { dimensionLevels: levels.slice(1) },
    { dimensionLevels: levels.with(0, 'inapplicable') },
    { dimensionLevels: levels.with(1, 'high') },
    { creationEvidenceId: 'any' },
    { locator: null },
    { claimKind: 'public-report' },
    { verificationMethod: null, verifiedAt: null },
  ]);
});

function fallbackRequests() {
  const ref = () => ({ id: randomUUID(), revisionId: randomUUID() });
  const { origin, recordType, externalKey, externalRevision, ...details } = evidence;
  const source = { origin, recordType, externalKey, externalRevision };
  const subject = { ...first, track: 'business' };
  const assessmentRevisionId = randomUUID(),
    requirementCode = 'S2.recovery',
    rubricId = randomUUID();
  const proposal = ref(),
    report = ref(),
    intakeStateId = randomUUID();
  const a = { evidence: report, generation: 2, locator: details.locator };
  const b = { ...a, locator: 'Exercise log, line 8' };
  const opposition = [{ evidence: ref(), generation: 2, locator: 'Failed drill' }];
  const observation = { ...details, additionalLocators: [b.locator], opposition };
  const common = { version: 1, subject };
  const change = {
    ...common,
    key: randomUUID(),
    expectedHead: null,
    assessmentRevisionId,
    source,
    observation,
    audience: details.audience,
  };
  const propose = { ...change, action: 'proposeEvidence', rubricId, requirementCode };
  const edit = {
    ...change,
    action: 'editProposal',
    key: randomUUID(),
    proposal,
    evidence: report,
    source: { ...source, externalRevision: 'v2' },
  };
  const reissue = {
    ...common,
    action: 'reproposeEvidence',
    key: randomUUID(),
    expectedHead: randomUUID(),
    priorProposal: proposal,
    evidence: report,
    rubricId,
    requirementCode,
    audience: details.audience,
  };
  const basisRequest = { ...common, action: 'readReviewBasis', proposal, requirementCode };
  const review = {
    ...basisRequest,
    action: 'reviewRequirement',
    key: randomUUID(),
    expectedHead: assessmentRevisionId,
    intakeStateId,
    rubricId,
    verdict: 'accept',
    rationale: 'Manual route reconciled',
    supports: [a, b].map((x) => ({
      ...x,
      disposition: 'affirmed',
      explanation: '  Independently checked.  ',
    })),
    contradicts: opposition.map((x) => ({
      ...x,
      disposition: 'resolved',
      explanation: 'Subsequent exercise fixed this.',
    })),
  };
  const lookup = {
    version: 1,
    action: 'readReceipt',
    key: review.key,
    customerId: first.customerId,
    operation: review.action,
    targetId: randomUUID(),
  };
  const basis = {
    subject,
    proposal,
    assessmentRevisionId,
    requirementCode,
    rubricId,
    intakeStateId,
    reviewerId: randomUUID(),
    submitterId: randomUUID(),
    qualified: true,
    current: true,
    verified: true,
    supports: [a, b],
    contradicts: opposition,
  };
  return { propose, edit, reissue, basisRequest, review, lookup, basis };
}

test('DATA05 seven closed v1 requests distinguish new evidence, edited tips and unchanged re-proposals', () => {
  const { propose, edit, reissue, basisRequest, review, lookup } = fallbackRequests();
  for (const input of [request, propose, edit, reissue, basisRequest, review, lookup]) {
    assert.equal(validateCustomerRequest(input), true, input.action);
    assert.equal(validateCustomerRequest({ ...input, actor: randomUUID() }), false);
    for (const key of Object.keys(input)) {
      const partial: Record<string, unknown> = { ...input };
      delete partial[key];
      assert.equal(validateCustomerRequest(partial), false, `${input.action} missing ${key}`);
    }
  }
  for (const bad of [
    { ...propose, audience: 'internal' },
    { ...propose, observation: { ...propose.observation, scopeRevisionId: randomUUID() } },
    { ...propose, observation: { ...propose.observation, additionalLocators: [proof.locator] } },
    { ...edit, proposal: { ...edit.proposal, revisionId: null } },
    { ...reissue, source: propose.source },
    { ...reissue, expectedHead: null },
    { ...basisRequest, queue: true },
    { ...lookup, operation: 'readPosture' },
  ])
    assert.equal(validateCustomerRequest(bad), false);
});

test('DATA05 review binds every distinct passage, typed decision and verbatim explanation across retries', () => {
  const { review, basis } = fallbackRequests();
  const { supports, contradicts } = review;
  const workspace = randomUUID();
  const digest = (v: unknown) => customerDigest(workspace, basis.reviewerId, v);
  const original = digest(review);
  assert.equal(digest({ ...review, supports: supports.toReversed() }), original);
  assert.notEqual(
    digest({
      ...review,
      supports: supports.with(0, { ...supports[0], explanation: supports[0].explanation.trim() }),
    }),
    original,
  );
  const dispute = { ...review, verdict: 'dispute' };
  assert.notEqual(digest(dispute), original);
  const unresolved = contradicts.map((p) => ({ ...p, disposition: 'unresolved' }));
  assert.notEqual(digest({ ...dispute, contradicts: unresolved }), digest(dispute));
  for (const patch of [
    { locator: '' },
    { explanation: '  ' },
    { generation: 0 },
    { disposition: 'resolved' },
    { evidence: { id: randomUUID() } },
  ])
    assert.equal(
      validateCustomerRequest({ ...review, supports: [{ ...supports[0], ...patch }] }),
      false,
    );
  assert.equal(
    validateCustomerRequest({
      ...review,
      supports: [...supports, { ...supports[0], explanation: 'Changed' }],
    }),
    false,
  );
  assert.equal(
    validateCustomerRequest({
      ...review,
      contradicts: [{ ...contradicts[0], disposition: 'affirmed' }],
    }),
    false,
  );
  assert.equal(validateCustomerRequest({ ...review, contradicts: unresolved }), false);
  assert.equal(reviewOutcome({ ...dispute, contradicts: unresolved }, basis), 'disputed');
  assert.equal(reviewOutcome(review, basis), 'accepted');
  for (const mismatch of [
    { contradicts: [] },
    { supports: supports.slice(1) },
    { supports: supports.with(1, { ...supports[1], generation: 3 }) },
    { proposal: { ...review.proposal, revisionId: randomUUID() } },
    { expectedHead: randomUUID() },
    { intakeStateId: randomUUID() },
  ])
    assert.equal(reviewOutcome({ ...review, ...mismatch }, basis), 'review_required');
});

test('DATA05 pending, Admin intake and verified proof alone cannot substitute for an independent decision', () => {
  const { review, basis } = fallbackRequests();
  for (const verdict of ['accept', 'dispute']) {
    const decision = { ...review, verdict };
    for (const patch of [{ qualified: false }, { reviewerId: basis.submitterId }])
      assert.equal(reviewOutcome(decision, { ...basis, ...patch }), 'unavailable');
    for (const patch of [{ intakeStateId: null }, { current: false }])
      assert.equal(reviewOutcome(decision, { ...basis, ...patch }), 'review_required');
  }
  assert.equal(reviewOutcome(review, { ...basis, verified: false }), 'review_required');
  assert.equal(
    reviewOutcome({ ...review, verdict: 'dispute' }, { ...basis, verified: false }),
    'disputed',
  );
});

for (const audience of ['delivery', 'internal'] as const)
  test(`DATA05 an omitted ${audience} page withholds conclusions, not requested coverage`, async () => {
    const identity = {
      workspace: randomUUID(),
      principal: randomUUID(),
      actor: randomUUID(),
      access: 1,
      policy: 1,
      destination: 'profile',
      allowedAudience: audience,
      customers: [first.customerId],
    } as const;
    const result = await readPosture(
      { ...request, audience },
      identity,
      {
        async locked(i, customer, audience, work) {
          return work({
            binding: {
              ...i,
              customer,
              audience,
              active: true,
              role: 'User',
              generation: 1,
              assignment: null,
              revision: null,
              purpose: 'delivery',
              from: 0,
              until: null,
            },
            expiry: null,
            load: async () => null,
          });
        },
      },
      async () => {
        throw Error('no assessment on omitted page');
      },
      [audience === 'delivery' ? first.scope.id : randomUUID()],
    );
    assert.equal(result.status, 'partial');
    assert.deepEqual(result.coverage, { total: 1, complete: 0 });
    assert.ok(Array.isArray(result.items));
    if (audience === 'internal') assert.equal(result.items[0].assessment, null);
    else assert.deepEqual(result.items[0], { subject: first, delivery: [] });
    assert.deepEqual(result.items[0].subject, first);
  });

test('posture keeps customer UUID scope across letter case', async () => {
  const customerId = 'abcdefab-1111-4111-8111-000000000001';
  const requested = { ...first, customerId: customerId.toUpperCase() };
  const identity = {
    workspace: randomUUID(),
    principal: randomUUID(),
    actor: randomUUID(),
    access: 1,
    policy: 1,
    destination: 'profile' as const,
    allowedAudience: 'delivery' as const,
    customers: [customerId],
  };
  const result = await readPosture(
    { ...request, subjects: [requested] },
    identity,
    {
      async locked(i, customer, audience, work) {
        return work({
          binding: {
            ...i,
            customer,
            audience,
            active: true,
            role: 'User',
            generation: 1,
            assignment: null,
            revision: null,
            purpose: 'delivery',
            from: 0,
            until: null,
          },
          expiry: null,
          load: async () => null,
        });
      },
    },
    async () => {
      throw Error('no internal read');
    },
    [first.scope.id],
  );
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.coverage, { total: 1, complete: 0 });
});

test('DATA05 proposals authorize before opening a writer and do not disclose a storage error', async () => {
  const { propose } = fallbackRequests();
  const a = {
    workspace: randomUUID(),
    principal: randomUUID(),
    actor: randomUUID(),
    customerId: first.customerId,
    active: true,
    change: true,
    history: true,
    access: 1,
    policy: 1,
    expires: Date.now() + 60000,
  };
  let opened = 0;
  const refused = async () => {
    opened++;
    throw Object.assign(Error('restricted'), { code: 'P1001' });
  };
  assert.deepEqual(await submitProposal(refused, { ...a, history: false }, propose), {
    status: 'unavailable',
  });
  assert.deepEqual(await submitProposal(refused, a, { ...propose, approved: true }), {
    status: 'invalid',
  });
  assert.equal(opened, 0);
  assert.deepEqual(await submitProposal(refused, a, propose), { status: 'unavailable' });
  assert.equal(opened, 1);
  const { edit, reissue } = fallbackRequests();
  for (const q of [edit, reissue]) {
    assert.deepEqual(await submitProposal(refused, a, q), { status: 'unavailable' });
    assert.deepEqual(await submitProposal(refused, a, { ...q, source: null }), {
      status: 'invalid',
    });
  }
  assert.equal(opened, 3);
});

test('DATA05 absent review qualification cannot open a writer, read intake or choose a verdict', async () => {
  const { review, basisRequest } = fallbackRequests();
  const reviewer = {
    workspace: randomUUID(),
    principal: randomUUID(),
    actor: randomUUID(),
    customerId: first.customerId,
    active: true,
    change: true,
    history: true,
    access: 1,
    policy: 1,
    expires: Date.now() + 60000,
    grants: [],
  };
  let opened = 0;
  const refused = async () => {
    opened++;
    throw Error('unexpected writer');
  };
  assert.deepEqual(await readReviewBasis(refused, reviewer, basisRequest), {
    status: 'unavailable',
  });
  for (const verdict of ['accept', 'dispute'])
    assert.deepEqual(await reviewRequirement(refused, reviewer, { ...review, verdict }), {
      status: 'unavailable',
    });
  assert.equal(opened, 0);
});
