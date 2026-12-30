import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Writer as RecordWriter } from '../../src/server/data-command.ts';
import { assignmentCommand, decideCommand, readReceipt } from '../../src/server/data-command.ts';
import {
  type CustomerRequest,
  type CustomerResult,
  type CustomerStore,
  customerService,
  readPosture,
} from '../../src/server/data-customer.ts';
import {
  type AccountAccess,
  type AccountRequest,
  type AccountStore,
  accountService as createService,
} from '../../src/server/data-policy.ts';
import { type RecordStore, writeRecord } from '../../src/server/data-records.ts';
import { executeData, validateDataSession } from '../integration/data-postgres.ts';
import { validateDataProof } from '../integration/data-proof.ts';
import { type DataRun, validateDataAdmission } from '../integration/data-run.ts';

const candidate = {
  run: randomUUID(),
  input: '1'.repeat(64),
  storage: '2'.repeat(64),
  sql: '3'.repeat(64),
};
function target(alias: 'rollback' | 'a' | 'b', id: string, pin: string) {
  return {
    alias,
    container: id.repeat(64),
    database: `turas_${alias}`,
    host: `turas-${id.repeat(32)}.invalid`,
    tls: pin.repeat(64),
  };
}
const rollback = target('rollback', 'a', '4');
const first = target('a', 'b', '5');
const second = target('b', 'c', '6');
const now = Date.now();
const descriptor = {
  ...candidate,
  version: 'DATA-v1',
  nonce: randomUUID(),
  uid: 1001,
  expires: now + 60_000,
  fixture: 'customer-v1',
  cases: ['foundation', 'DATA01', 'DATA02', 'DATA03', 'DATA04', 'DATA05'],
  target: first,
  operation: 'exercise',
  roles: ['fixture', 'service', 'consumer'],
} as const;

test('rehearsal DDL rejects other databases and keeps the assignment primitive private', () => {
  const sql = readFileSync(
    new URL('../integration/migrations/002-customer.sql', import.meta.url),
    'utf8',
  );
  const firstDdl = sql.indexOf('CREATE SCHEMA customer_data');
  const guard = sql.slice(0, firstDdl);
  assert.ok(firstDdl > 0 && guard.includes('DO $rehearsal$'));
  for (const expected of [
    "current_database() NOT IN ('turas_a','turas_b','turas_rollback')",
    "current_user <> 'turas_migrator'",
    "current_setting('server_version_num')::integer / 10000 <> 18",
    "RAISE EXCEPTION 'rehearsal migration only' USING ERRCODE = '42501'",
    '$rehearsal$;',
  ])
    assert.ok(guard.includes(expected), expected);
  assert.match(sql, /ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC/);
  assert.doesNotMatch(sql, /GRANT EXECUTE ON FUNCTION customer_data\.change_assignment\b/);
  const binding = sql.slice(
    sql.indexOf('CREATE FUNCTION customer_data.account_bindings'),
    sql.indexOf('GRANT EXECUTE ON FUNCTION customer_data.account_bindings'),
  );
  assert.match(
    binding,
    /IF current_database\(\) NOT IN \('turas_a','turas_b','turas_rollback'\) THEN RETURN; END IF;/,
  );
});

test('DATA rejects a caller-supplied grant, npm parent, child route and target arguments', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  for (const args of [[], ['--child'], ['--case', 'fresh-a'], ['--target', 'private-marker']]) {
    const result = spawnSync(
      process.execPath,
      ['--permission', `--allow-fs-read=${root}`, 'tests/integration/data-run.ts', ...args],
      {
        cwd: root,
        env: Object.assign(Object.create(null), {
          npm_lifecycle_event: 'verify',
          npm_execpath: 'private-marker',
        }),
        input: JSON.stringify(descriptor),
        encoding: 'utf8',
        timeout: 5000,
        killSignal: 'SIGKILL',
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 2);
    assert.doesNotMatch(result.stdout + result.stderr, /private-marker|turas_a|customer-v1/);
  }
});

test('DATA binds the private descriptor, direct entry, reviewed bytes and unused journal', () => {
  const facts = {
    ...candidate,
    uid: 1001,
    now,
    owner: 0,
    mode: 0o400,
    direct: true,
    unused: true,
  };
  assert.doesNotThrow(() => validateDataAdmission(descriptor, facts));
  for (const patch of [
    { uid: 0 },
    { owner: 1001 },
    { mode: 0o600 },
    { mode: 0o404 },
    { now: descriptor.expires },
    { direct: false },
    { unused: false },
    { input: '0'.repeat(64) },
    { storage: '0'.repeat(64) },
    { sql: '0'.repeat(64) },
  ]) {
    assert.throws(() => validateDataAdmission(descriptor, { ...facts, ...patch }));
  }
  const malformed = { ...descriptor, run: [descriptor.run] };
  assert.throws(() =>
    validateDataAdmission(malformed, { ...facts, run: malformed.run as unknown as string }),
  );
  for (const patch of [
    { operation: ['exercise'] },
    { version: 'BASE' },
    { fixture: 'customer-v2' },
    { cases: [] },
    { cases: ['foundation'] },
    { cases: ['DATA01'] },
    { cases: ['DATA01', 'foundation'] },
    { cases: ['foundation', 'DATA01'] },
    { cases: ['foundation', 'DATA02'] },
    { cases: ['foundation', 'DATA02', 'DATA01'] },
    { cases: ['foundation', 'DATA01', 'DATA02'] },
    { cases: ['foundation', 'DATA01', 'DATA03', 'DATA02'] },
    { cases: ['foundation', 'DATA01', 'DATA02', 'DATA03'] },
    { cases: ['foundation', 'DATA01', 'DATA02', 'DATA04'] },
    { cases: ['foundation', 'DATA01', 'DATA02', 'DATA04', 'DATA03'] },
    { cases: ['foundation', 'DATA01', 'DATA02', 'DATA03', 'DATA04'] },
    { cases: ['foundation', 'DATA01', 'DATA02', 'DATA03', 'DATA05'] },
    { cases: ['foundation', 'DATA01', 'DATA02', 'DATA03', 'DATA05', 'DATA04'] },
    { cases: [...descriptor.cases, 'DATA05'] },
    { cases: [...descriptor.cases, 'DATA04'] },
    { cases: [...descriptor.cases, 'DATA03'] },
    { cases: [...descriptor.cases, 'DATA02'] },
    { cases: [...descriptor.cases, 'DATA01'] },
    { cases: ['foundation', 'fresh-a'] },
    { cases: ['Foundation'] },
    { roles: ['migrator'] },
    { roles: [...descriptor.roles, 'verifier'] },
    { operation: 'rollback', roles: ['migrator'] },
    { target: rollback },
    { target: { ...first, database: second.database } },
    { target: { ...first, host: second.host } },
    { target: { ...first, port: 5433 } },
    { sql: '4'.repeat(64) },
    { child: true },
  ]) {
    assert.throws(() => validateDataAdmission({ ...descriptor, ...patch }, facts));
  }
});

test('DATA adapter refuses fabricated run objects before trusting any callbacks', async () => {
  let called = false;
  const forged = {
    ...descriptor,
    check() {
      called = true;
      throw Error('caller code');
    },
  };
  await assert.rejects(executeData(forged));
  assert.equal(called, false);
});

test('DATA session refuses inherited settings, TLS or role drift and excess PUBLIC rights', () => {
  const run: DataRun = { ...descriptor, check() {} };
  const session = {
    host: first.host,
    tls: first.tls,
    database: first.database,
    user: 'turas_service',
    postgres: 18,
    leastPrivilege: true,
    env: [] as string[],
  };
  assert.doesNotThrow(() => validateDataSession(run, 'service', session));
  for (const patch of [
    { host: second.host },
    { tls: second.tls },
    { database: second.database },
    { user: 'turas_migrator' },
    { postgres: 17 },
    { leastPrivilege: false },
    { env: ['PGSERVICE'] },
    { env: ['DATABASE_URL'] },
    { env: ['PGSSLMODE'] },
  ]) {
    assert.throws(() => validateDataSession(run, 'service', { ...session, ...patch }));
  }
  assert.throws(() => validateDataSession(run, 'verifier', { ...session, user: 'turas_verifier' }));
});

// Offline shape controls only. The supervisor, not this fixture, must collect actual session output.
// Spell out the independent A01 outcomes rather than importing oracle expectations.
const exerciseAccess = {
  overlap: { sessions: 2, committed: 1, rejected: 1 },
  future: { sessions: 2, committed: 1, rejected: 1 },
  adjacent: { sessions: 2, committed: 2, rejected: 0 },
  authorized: { queries: 2, releases: 1 },
  denied: {
    mixed: 1,
    crossWorkspace: 1,
    future: 1,
    expiry: 1,
    afterCommit: 1,
    afterRollback: 1,
    queries: 0,
    releases: 0,
  },
  revoked: {
    sessions: 2,
    beforeQueries: 1,
    afterQueries: 0,
    delivery: 1,
    history: 1,
    citation: 1,
    total: 1,
    suggestion: 1,
    export: 1,
    receipt: 1,
    replay: 1,
    nextPage: 1,
    releases: 0,
    effects: 0,
  },
  regranted: {
    sessions: 2,
    beforeQueries: 1,
    afterQueries: 0,
    delivery: 1,
    releases: 0,
    effects: 0,
  },
};
const reopenedAccess = {
  workspaces: 2,
  customers: 4,
  memberships: 14,
  reviewerPairs: 2,
  assignments: 6,
  revisions: 8,
  overlaps: 0,
  foreignKeysRejected: 2,
};

// The command and consumer interruptions are distinct. Only the new assignment's
// four accepted changes contribute to the two recipient streams on reopening.
const exerciseDelivery = {
  matching: { sessions: 2, committed: 1, replayed: 1 },
  changed: { sessions: 2, committed: 1, conflicts: 1 },
  different: { sessions: 2, committed: 1, stale: 1 },
  audit: { rolledBack: 1, effects: 0, retryCommitted: 1 },
  revoked: { denied: 1, effects: 0 },
  replay: { originalReceipt: 1, originalRevision: 1, effects: 0 },
  command: { committed: 1, killed: 1, reaped: 1, acknowledged: 0, retried: 1, extraEffects: 0 },
  consumer: { committed: 1, killed: 1, reaped: 1, acknowledged: 0, retried: 1, extraEffects: 0 },
  recovery: {
    gapRepaired: 1,
    missingPaused: 1,
    leaseFenced: 1,
    uncertainSettled: 1,
    absentRetried: 1,
    unknownPaused: 1,
    regrantSuppressed: 1,
  },
};
const reopenedDelivery = {
  assignments: 1,
  revisions: 4,
  operations: 4,
  receipts: 4,
  audits: 4,
  outbox: 4,
  intents: 8,
  settled: 8,
  recipientReceipts: 8,
  applied: 5,
  suppressed: 3,
  markers: 5,
  sinkReceipts: 2,
  mismatches: 0,
  postureCursor: 4,
  draftCursor: 4,
};
// Each reader identifies both workloads independently, including the outstanding
// Procurement exercise. Storage checks cover the named probes, not table sizes.
const exerciseRecords = {
  readers: {
    sessions: 2,
    operators: 2,
    datedSources: 2,
    transferDates: 2,
    engineeringRollback: 2,
    procurementFallbackUnverified: 2,
    nextProof: 2,
    unresolvedDisagreement: 2,
    originalDecision: 2,
    originalRule: 2,
    currentDecision: 2,
    changedOwner: 2,
    borrowedCredit: 0,
  },
  recovery: {
    deliveryComplete: 2,
    hoursExhausted: 2,
    open: 2,
    approvalsStalled: 2,
    accountableOwner: 2,
    manualFallback: 2,
    reconciliation: 2,
    restoration: 2,
  },
  benefit: {
    twoDaysToOne: 2,
    twentyMinutesUnchanged: 2,
    laborSavings: 0,
    marginClaims: 0,
    causalClaims: 0,
  },
  imports: {
    sessions: 2,
    duplicate: 1,
    reconciliationRequired: 1,
    changedDuplicateKeyRejected: 1,
    conflictReplayed: 1,
    repeatedConflictEffects: 0,
    immediateWithholding: 1,
    withheldAfterResolution: 1,
    withheldBeforeFreshReview: 1,
    crossScopeDenied: 1,
    crossScopeDisclosures: 0,
  },
  coverage: { omittedPage: 1, partial: 1, dependentUnknown: 1, hiddenCounts: 0 },
  revoked: { bufferedPage: 1, denied: 1, furtherQueries: 0, releases: 0, citations: 0, totals: 0 },
};
const reopenedRecords = {
  frozenOwners: 1,
  originalRule: 1,
  datedHandoff: 1,
  openRecoveryReferences: 1,
  deliveryModes: 3,
  footprints: 4,
  productKinds: 4,
  reportedSpelling: 1,
  unknownVersion: 1,
  verbatimAnswer: 1,
  unanswered: 1,
  measuredZero: 1,
  missingBaseline: 1,
  incomparableWindows: 1,
  incomparableUnits: 1,
  incomparablePopulations: 1,
  opposingPassages: 1,
  localKeysIsolated: 1,
  originalPreserved: 1,
  conflicts: 1,
  generationAdvances: 1,
  conflictReceipts: 1,
  conflictAudits: 1,
  conflictEvents: 1,
  duplicateEffects: 0,
  brokenReferences: 0,
  crossScopeRows: 0,
};
// Independent exercise and storage controls: an issued head does not prove that
// the seven stages, individual removals or immediate invalidation were exercised.
const exerciseAssessment = {
  journey: {
    legacyNoStage: 1,
    positives: 7,
    negatives: 7,
    removalCodes: 32,
    missingFeedback: 1,
    sameFunction: 1,
    sameUnit: 1,
    missingCreation: 1,
    demonstratedEntry: 1,
    separateTracks: 1,
    accountStages: 0,
    unsupportedPromotions: 0,
  },
  projection: {
    dimensions: 7,
    unknownZero: 1,
    absentZero: 1,
    reviewedExemptions: 2,
    orderedGaps: 1,
    separateTarget: 1,
    partialWithheld: 1,
  },
  denied: {
    sourceDigest: 1,
    rulesDigest: 1,
    mixedScope: 1,
    mixedRubric: 1,
    missingFinding: 1,
    missingDimension: 1,
    missingGrant: 1,
    splitGrants: 1,
    submitter: 1,
    revokedExemption: 1,
    invalidExemption: 1,
    unresolvedPass: 1,
    hiddenProof: 1,
  },
  heads: { sessions: 2, issued: 1, stale: 1 },
  invalidated: {
    refreshes: 0,
    expired: 1,
    disputed: 1,
    withdrawn: 1,
    team: 1,
    workload: 1,
    architecture: 1,
    risk: 1,
    linkedPrerequisite: 1,
    conflict: 1,
    afterResolution: 1,
    afterAdmission: 1,
    draftsFlagged: 1,
    narrowerRetained: 1,
  },
  history: { originalDecision: 1, originalRules: 1, accessDenied: 1, removedDetails: 0 },
};
const reopenedAssessment = {
  pinnedSource: 1,
  pinnedRules: 1,
  orderedCodes: 32,
  frozenMembers: 1,
  frozenPeriod: 1,
  approvedHeads: 1,
  issuedRevisions: 1,
  receipts: 1,
  audits: 1,
  issuedEvents: 1,
  dimensions: 7,
  independentIssuers: 1,
  allGrantsMatched: 1,
  unknownAttributed: 1,
  exemptionAttributed: 1,
  passageDispositions: 1,
  linkedRevisions: 1,
  historicalChanges: 0,
  crossScopeRows: 0,
  deniedRows: 0,
  staleRows: 0,
};
// Both callers must demonstrate the same authorized change, independently of
// the verifier's post-intake snapshot and the three recipient-loss controls.
const exerciseReview = {
  callers: {
    adapters: 2,
    before: 2,
    after: 2,
    dates: 2,
    revisions: 2,
    citations: 2,
    uncertainty: 2,
    operator: 2,
    nextProof: 2,
    firstReadWithheld: 2,
    briefLeaks: 0,
  },
  intake: {
    pending: 1,
    admittedPending: 1,
    completeBasis: 1,
    snapshot: 1,
    recoveryOpen: 1,
    monitorOpen: 1,
    prematureChanges: 0,
    codeOnlyGrant: 1,
    reproposed: 1,
    disputed: 1,
  },
  races: {
    intakeEdit: 1,
    intakeDependency: 1,
    twoEdits: 1,
    editReview: 1,
    twoReviews: 1,
    reviewerRevoked: 1,
    revokeFirst: 1,
    applyFirst: 1,
  },
  denied: {
    selfReview: 1,
    missingIntake: 1,
    staleTip: 1,
    staleHead: 1,
    staleGrant: 1,
    scopeChanged: 1,
    evidenceChanged: 1,
    expired: 1,
    withdrawn: 1,
    omittedPassage: 1,
    duplicatePassage: 1,
    blankExplanation: 1,
    invalidDisposition: 1,
    unresolved: 1,
    sensitiveErrors: 0,
  },
  retry: {
    auditRollback: 1,
    auditRetry: 1,
    commandKilled: 1,
    consumersKilled: 2,
    reaped: 3,
    reorderedReplay: 1,
    originalDecision: 1,
    originalReceipt: 1,
    changedVerdict: 1,
    changedDisposition: 1,
    changedExplanation: 1,
  },
  conflict: {
    blocked: 1,
    draftInvalidated: 1,
    afterResolutionBlocked: 1,
    afterAdmissionBlocked: 1,
    replacementReviewed: 1,
    restored: 1,
  },
  delivery: {
    duplicate: 1,
    reversed: 1,
    gapRepaired: 1,
    missingPaused: 1,
    unknownPaused: 1,
    withdrawalReplay: 1,
    regrantReplay: 1,
  },
  access: {
    boundaries: 7,
    heldDenied: 7,
    queueLeaks: 0,
    receiptLeaks: 0,
    staleReleases: 0,
    protectedFetchesAfterLoss: 0,
  },
};
const reopenedReview = {
  intake: {
    exactSuccessor: 1,
    replaySuccessors: 0,
    staleSuccessors: 0,
    partialAdmissions: 0,
    inheritedApprovals: 0,
    reproposalSources: 0,
    disputeRecorded: 1,
    disputePasses: 0,
    globalWithdrawals: 0,
  },
  delta: {
    heads: 1,
    findings: 1,
    recoveryPassed: 1,
    decisions: 1,
    operations: 1,
    receipts: 1,
    successAudits: 1,
    acceptedEvents: 1,
    monitorOpen: 1,
    promotions: 0,
    engineering: 0,
    unrelated: 0,
    changedScores: 0,
    changedOtherGrants: 0,
    priorHeadEdits: 0,
  },
  basis: {
    exactDecision: 1,
    exactReceipt: 1,
    exactGrant: 1,
    closedTip: 1,
    multipleLocators: 1,
    supportAffirmed: 1,
    oppositionResolved: 1,
    revisionMismatches: 0,
    generationMismatches: 0,
    locatorMismatches: 0,
    dispositionMismatches: 0,
    explanationMismatches: 0,
  },
  conflict: {
    allResolved: 1,
    replacementAdmitted: 1,
    freshDecision: 1,
    originalReused: 0,
  },
  failures: {
    failedAuditRows: 0,
    deniedRows: 0,
    staleRows: 0,
    losingRaceRows: 0,
    orphanRows: 0,
    crossScopeRows: 0,
  },
  eligible: { decisions: 1, events: 1, applied: 2, suppressed: 0, effects: 2, replayDelta: 0 },
  beforeEither: { decisions: 1, events: 1, applied: 0, suppressed: 2, effects: 0, replayDelta: 0 },
  between: { decisions: 1, events: 1, applied: 1, suppressed: 1, effects: 1, replayDelta: 0 },
  recipients: {
    bindingMismatches: 0,
    cursorMismatches: 0,
    suppressedEffects: 0,
    duplicateEffects: 0,
    unrelatedChanges: 0,
    regrantEffects: 0,
  },
};
const exerciseReports = {
  access: exerciseAccess,
  delivery: exerciseDelivery,
  records: exerciseRecords,
  assessment: exerciseAssessment,
  review: exerciseReview,
};
const reopenedReports = {
  access: reopenedAccess,
  delivery: reopenedDelivery,
  records: reopenedRecords,
  assessment: reopenedAssessment,
  review: reopenedReview,
};

function observation(
  destination: typeof first,
  operation: string,
  roles: string[],
  history: number,
  remaining: number,
  reports?: typeof exerciseReports | typeof reopenedReports,
) {
  const raw = JSON.stringify({
    ...descriptor,
    nonce: randomUUID(),
    target: destination,
    operation,
    roles,
  });
  return {
    descriptor: raw,
    result: {
      grant: createHash('sha256').update(raw).digest('hex'),
      operation,
      history,
      control: history,
      remaining,
      files: remaining,
      verified: true,
      ...(reports && {
        access: reports.access,
        delivery: reports.delivery,
        records: reports.records,
        assessment: reports.assessment,
        review: reports.review,
      }),
    },
  };
}

function sequence(destination: typeof first) {
  return [
    observation(destination, 'fresh', ['migrator'], 1, 0),
    observation(destination, 'reapply', ['migrator'], 1, 0),
    observation(destination, 'exercise', ['fixture', 'service', 'consumer'], 1, 1, exerciseReports),
    observation(destination, 'verify', ['verifier'], 1, 1, reopenedReports),
    observation(destination, 'cleanup', ['cleanup'], 1, 0),
    observation(destination, 'cleaned', ['verifier'], 1, 0),
  ];
}

function proofFixture() {
  const expected = { ...candidate, targets: [rollback, first, second] };
  const records = [
    observation(rollback, 'rollback', ['migrator'], 0, 0),
    observation(rollback, 'inspect', ['verifier'], 0, 0),
    ...sequence(first),
    ...sequence(second),
  ];
  return { expected, records };
}

function checkReports(field: keyof typeof exerciseReports) {
  const { expected, records } = proofFixture();
  assert.doesNotThrow(() => validateDataProof(expected, records));
  for (const record of records) {
    const { [field]: report, ...base } = record.result;
    const reject = (result: unknown) => {
      const changed = records.map((r) => (r === record ? { ...r, result } : r));
      assert.throws(() => validateDataProof(expected, changed), `${base.operation}: ${field}`);
    };
    if (base.operation !== 'exercise' && base.operation !== 'verify') {
      reject({ ...base, [field]: exerciseReports[field] });
      continue;
    }
    assert.ok(report);
    reject(base);
    const swapped = base.operation === 'exercise' ? reopenedReports : exerciseReports;
    reject({ ...base, [field]: swapped[field] });
    reject({ ...base, [field]: { ...report, detail: 'private-marker' } });
    for (const [key, value] of Object.entries(report)) {
      const withoutKey = Object.fromEntries(
        Object.entries(report).filter(([name]) => name !== key),
      );
      reject({ ...base, [field]: withoutKey });
      if (typeof value === 'number') {
        reject({ ...base, [field]: { ...report, [key]: value + 1 } });
        continue;
      }
      for (const [metric, count] of Object.entries<number>(value)) {
        const withoutMetric = Object.fromEntries(
          Object.entries(value).filter(([name]) => name !== metric),
        );
        reject({ ...base, [field]: { ...report, [key]: withoutMetric } });
        const changed = { ...value, [metric]: count + 1 };
        reject({ ...base, [field]: { ...report, [key]: changed } });
      }
    }
  }
}

test('DATA01 requires separate, complete exercise and reopened access counts on both targets', () => {
  checkReports('access');
});

test('DATA02 requires race and recovery observations plus reopened delivery counts on both targets', () => {
  checkReports('delivery');
});

test('DATA03 requires exact reader outcomes and reopened record probes on both targets', () => {
  checkReports('records');
});

test('DATA04 requires exact assessment exercises and independent issuance probes on both targets', () => {
  checkReports('assessment');
});

test('DATA05 requires every review exercise and independently reopened metric on both targets', () => {
  checkReports('review');
});

test('DATA05 rejects a downgraded grant even when its report and digest match the older case set', () => {
  const { expected, records } = proofFixture();
  assert.doesNotThrow(() => validateDataProof(expected, records));
  for (const [index, record] of records.entries()) {
    // Omit both the case and its evidence so rejection cannot rely on a stray review field.
    const raw = JSON.stringify({
      ...JSON.parse(record.descriptor),
      cases: ['foundation', 'DATA01', 'DATA02', 'DATA03', 'DATA04'],
    });
    const { review: _review, ...previous } = record.result;
    const result = { ...previous, grant: createHash('sha256').update(raw).digest('hex') };
    const downgraded = records.map((row, i) => (i === index ? { descriptor: raw, result } : row));
    assert.throws(() => validateDataProof(expected, downgraded), `${index}: ${result.operation}`);
  }
});

test('DATA proof requires independent rollback, exercise and cleanup observations on exact targets', () => {
  const { expected, records } = proofFixture();
  assert.doesNotThrow(() => validateDataProof(expected, records));
  for (const field of ['run', 'input', 'storage', 'sql']) {
    const value = field === 'run' ? randomUUID() : '0'.repeat(64);
    assert.throws(() => validateDataProof({ ...expected, [field]: value }, records));
  }
  for (const [index, record] of records.entries()) {
    assert.throws(() => validateDataProof(expected, records.toSpliced(index, 1)));
    const previous = records[index === 0 ? records.length - 1 : index - 1];
    assert.throws(() => validateDataProof(expected, records.with(index, previous)));
    const changed = { ...record, result: { ...record.result, grant: previous.result.grant } };
    assert.throws(() => validateDataProof(expected, records.with(index, changed)));
  }
  // Rebind the digest too: a reused grant nonce is not merely a malformed hash.
  const clean = records[records.length - 1];
  for (const patch of [
    { nonce: JSON.parse(records[0].descriptor).nonce },
    { expires: now - 1 },
    { roles: ['cleanup'] },
    { cases: ['fresh-b'] },
  ]) {
    const raw = JSON.stringify({ ...JSON.parse(clean.descriptor), ...patch });
    const result = { ...clean.result, grant: createHash('sha256').update(raw).digest('hex') };
    assert.throws(() => validateDataProof(expected, records.with(-1, { descriptor: raw, result })));
  }
  for (const patch of [
    { verified: false },
    { simulated: true },
    { skipped: true },
    { history: 2 },
    { control: 0 },
    { remaining: 1 },
    { files: 1 },
    { detail: 'private-marker' },
  ]) {
    const changed = { ...clean, result: { ...clean.result, ...patch } };
    assert.throws(() => validateDataProof(expected, records.with(-1, changed)));
  }
  for (const duplicate of [
    { ...second, container: first.container, host: first.host },
    { ...second, tls: first.tls },
  ]) {
    const targets = [rollback, first, duplicate];
    const mixed = [...records.slice(0, 8), ...sequence(duplicate)];
    assert.throws(() => validateDataProof({ ...expected, targets }, mixed));
  }
});

const alder = randomUUID(),
  birch = randomUUID(),
  workspace = randomUUID();
const delivery = { id: alder, name: 'Alder', delivery: 'fallback outstanding' };
const internal = { ...delivery, internal: 'restricted observation' };
const request: AccountRequest = {
  version: 1,
  action: 'readAccounts',
  ids: [alder],
  purpose: 'delivery',
  audience: 'delivery',
  destination: 'profile',
};
const unavailable = { status: 'unavailable' };

// Capture delivery for assertions only. The production boundary never returns a
// buffered payload to callers after the authorization lock has been released.
function accountService(store: AccountStore) {
  const service = createService(store);
  return {
    ...service,
    async read(handle: object, raw: unknown, afterFetch?: () => Promise<void>) {
      const sent: unknown[] = [];
      await service.deliver(handle, raw, (result) => sent.push(result), afterFetch);
      assert.equal(sent.length, 1);
      return sent[0];
    },
  };
}

function accountFixture(patch: Partial<AccountAccess> = {}) {
  const authority: AccountAccess = {
    workspace,
    actor: randomUUID(),
    principal: randomUUID(),
    role: 'Partner',
    active: true,
    policy: 1,
    access: 1,
    customer: alder,
    generation: 1,
    assignment: randomUUID(),
    revision: randomUUID(),
    from: 100,
    until: 200,
    purpose: 'delivery',
    audience: 'delivery',
    destination: 'profile',
    ...patch,
  };
  let payloads = 0;
  let clock = 150;
  let locked = false;
  let row: { id: string; name: string; delivery: string; internal: string } = internal;
  let revokeOnSecondLoad = false;
  const service = accountService({
    async locked(identity, query, work) {
      assert.equal(identity.workspace, workspace);
      locked = true;
      try {
        return await work({
          bindings: query.ids?.includes(birch) ? [] : [authority],
          now: () => clock,
          async load(_ids, fields) {
            payloads++;
            if (revokeOnSecondLoad && payloads === 2) authority.active = false;
            assert.deepEqual(
              fields,
              query.audience === 'internal'
                ? ['id', 'name', 'delivery', 'internal']
                : ['id', 'name', 'delivery'],
            );
            return [row];
          },
        });
      } finally {
        locked = false;
      }
    },
  });
  const session = service.issue({
    workspace,
    actor: authority.actor,
    principal: authority.principal,
    access: 1,
    policy: 1,
    destination: 'profile',
    customers: [alder, birch],
    allowedAudience: authority.audience,
  });
  return {
    service,
    session,
    authority,
    payloads: () => payloads,
    locked: () => locked,
    setTime(value: number) {
      clock = value;
    },
    setRow(value: typeof row) {
      row = value;
    },
    revokeDuringSecondLoad() {
      revokeOnSecondLoad = true;
    },
  };
}

test('delayed account handoff discards content changed after the first load', async () => {
  for (const changed of [
    { ...internal, name: 'Changed' },
    { ...internal, delivery: 'Changed delivery' },
    { ...internal, internal: 'Changed private note' },
  ]) {
    const f = accountFixture({ role: 'User', audience: 'internal' });
    const result = await f.service.read(
      f.session,
      { ...request, audience: 'internal' },
      async () => {
        assert.equal(f.payloads(), 1);
        f.setRow(changed);
      },
    );
    assert.deepEqual(result, unavailable);
  }
});

test('delayed account handoff rechecks authority after the final load', async () => {
  const f = accountFixture();
  f.revokeDuringSecondLoad();
  assert.deepEqual(await f.service.read(f.session, request), unavailable);
  assert.equal(f.payloads(), 2);
});

test('account projections apply the server role and requested audience, never raw rows', async () => {
  for (const role of ['Admin', 'User', 'Partner'] as const) {
    const audience = role === 'Partner' ? 'delivery' : 'internal';
    const f = accountFixture({ role, audience, assignment: null, revision: null });
    const result = await f.service.read(f.session, { ...request, audience });
    assert.deepEqual(
      result,
      role === 'Partner' ? unavailable : { status: 'complete', items: [internal] },
    );
    assert.equal(f.payloads(), role === 'Partner' ? 0 : 2);
  }
  const f = accountFixture();
  assert.deepEqual(await f.service.read(f.session, request), {
    status: 'complete',
    items: [delivery],
  });
  assert.equal(f.payloads(), 2);
});

test('customer UUID selection accepts canonical case without widening scope', async () => {
  const f = accountFixture();
  f.authority.customer = alder.toUpperCase();
  assert.deepEqual(await f.service.read(f.session, { ...request, ids: [alder.toUpperCase()] }), {
    status: 'complete',
    items: [delivery],
  });
  assert.equal(f.payloads(), 2);
  const stored = accountFixture();
  stored.setRow({ ...internal, id: alder.toUpperCase() });
  assert.deepEqual(await stored.service.read(stored.session, request), {
    status: 'complete',
    items: [delivery],
  });
});

test('adapter bindings cannot expand the trusted audience or customer list', async () => {
  const user = accountFixture({ role: 'User' });
  // The adapter offers exactly what was requested, but the issued scope is delivery only.
  user.authority.audience = 'internal';
  assert.deepEqual(
    await user.service.read(user.session, { ...request, audience: 'internal' }),
    unavailable,
  );
  assert.equal(user.payloads(), 0);

  const customer = randomUUID();
  const other = accountFixture({ customer });
  assert.deepEqual(
    await other.service.read(other.session, { ...request, ids: [customer] }),
    unavailable,
  );
  assert.equal(other.payloads(), 0);
});

test('inactive, stale, expired, unassigned or wrong-scope bindings fetch no protected facts', async () => {
  for (const change of [
    { active: false },
    { policy: 0 },
    { policy: 2 },
    { access: 2 },
    { from: 151 },
    { until: 150 },
    { assignment: null },
    { revision: null },
    { workspace: randomUUID() },
    { customer: birch },
    { purpose: 'internal' },
    { role: 'unknown' },
  ] as Partial<AccountAccess>[]) {
    const f = accountFixture(change);
    assert.deepEqual(await f.service.read(f.session, request), unavailable);
    assert.equal(f.payloads(), 0);
  }
});

test('explicit mixed groups, absent IDs, forged sessions and destination changes are indistinguishable', async () => {
  const f = accountFixture();
  for (const patch of [
    { ids: [alder, birch] },
    { ids: [randomUUID()] },
    { ids: [birch] },
    { audience: 'internal' },
    { purpose: 'internal' },
    { destination: 'conversation' },
  ]) {
    assert.deepEqual(await f.service.read(f.session, { ...request, ...patch }), unavailable);
  }
  assert.deepEqual(await f.service.read({ ...f.session }, request), unavailable);
  assert.deepEqual(await f.service.read(f.session, { version: 1, action: 'generalHelp' }), {
    status: 'general',
  });
  assert.equal(f.payloads(), 0);
});

test('a name request cannot return a different permitted customer', async () => {
  const f = accountFixture();
  const { ids: _ids, ...named } = request;
  assert.deepEqual(await f.service.read(f.session, { ...named, name: 'Birch' }), unavailable);
  assert.deepEqual(await f.service.read(f.session, { ...named, name: ' alder ' }), {
    status: 'complete',
    items: [delivery],
  });
});

test('only ambiguity among permitted names can trigger a distinguishing question', async () => {
  const f = accountFixture();
  const service = accountService({
    async locked(_identity, _query, work) {
      return work({
        bindings: [f.authority, { ...f.authority, customer: birch }],
        now: () => 150,
        async load() {
          throw Error('no content before selection');
        },
      });
    },
  });
  const session = service.issue({
    ...f.authority,
    customers: [alder, birch],
    allowedAudience: f.authority.audience,
  });
  const query = {
    version: 1,
    action: 'readAccounts',
    purpose: 'delivery',
    audience: 'delivery',
    destination: 'profile',
    name: 'Alder',
  };
  assert.deepEqual(await service.read(session, query), { status: 'needs_detail' });
  assert.deepEqual(
    await service.read(session, query, async () => {
      f.authority.active = false;
    }),
    unavailable,
  );
});

test('authorized delivery sends exactly once while the final authorization lock is held', async () => {
  const f = accountFixture();
  const events: string[] = [];
  await f.service.deliver(
    f.session,
    request,
    (result) => {
      assert.equal(f.locked(), true);
      assert.deepEqual(result, { status: 'complete', items: [delivery] });
      events.push('sent');
    },
    async () => {
      assert.equal(f.locked(), false);
      assert.equal(f.payloads(), 1);
      f.setTime(199);
      events.push('fetched');
    },
  );
  assert.equal(f.locked(), false);
  assert.deepEqual(events, ['fetched', 'sent']);
  assert.equal(f.payloads(), 2);
});

test('delayed handoff rechecks the original grant and discards a previously authorized buffer', async () => {
  const changes: Partial<AccountAccess>[] = [
    { active: false },
    { policy: 2 },
    { access: 2 },
    { generation: 2 },
    { assignment: randomUUID() },
    { revision: randomUUID() },
    { assignment: randomUUID(), revision: randomUUID(), generation: 2 },
  ];
  for (const change of changes) {
    const f = accountFixture();
    const result = await f.service.read(f.session, request, async () => {
      assert.equal(f.payloads(), 1);
      Object.assign(f.authority, change);
    });
    assert.deepEqual(result, unavailable);
    assert.equal(f.payloads(), 1);
  }
  const expired = accountFixture();
  const result = await expired.service.read(expired.session, request, async () => {
    assert.equal(expired.payloads(), 1);
    expired.setTime(200);
  });
  assert.deepEqual(result, unavailable);
  assert.equal(expired.payloads(), 1);
});

function assignmentFixture() {
  const command = {
    version: 1,
    action: 'changeAssignment',
    key: randomUUID(),
    customerId: alder,
    targetId: randomUUID(),
    membershipId: randomUUID(),
    expectedHead: randomUUID(),
    validFrom: '2026-01-01T00:00:00.000Z',
    validTo: '2027-01-01T00:00:00.000Z',
    revoke: false,
  } as const;
  const authority = {
    workspace,
    actor: randomUUID(),
    customerId: alder,
    active: true,
    change: true,
    history: true,
    access: 1,
    policy: 1,
  };
  const receipt = {
    id: randomUUID(),
    operationId: randomUUID(),
    effectId: command.targetId,
    resultKind: 'assignment',
    resultRevisionId: randomUUID(),
    decidedAt: '2026-02-01T00:00:00.000Z',
  } as const;
  const prior = { workspace, actor: authority.actor, command: { ...command }, receipt };
  const lookup = {
    version: 1,
    action: 'readReceipt',
    key: command.key,
    customerId: alder,
    targetId: command.targetId,
    operation: 'changeAssignment',
  } as const;
  return { command, authority, prior, lookup };
}

test('DATA02 assignment commands require a closed shape, UUID head and ordered UTC interval', () => {
  const { command, authority } = assignmentFixture();
  assert.equal(assignmentCommand(command), true);
  assert.equal(assignmentCommand({ ...command, expectedHead: null, validTo: null }), true);
  for (const patch of [
    { version: 2 },
    { action: 'readReceipt' },
    { actor: authority.actor },
    { key: '' },
    { membershipId: 1 },
    { customerId: 'Alder' },
    { targetId: null },
    { expectedHead: 1 },
    { expectedHead: '1' },
    { expectedHead: undefined },
    { validFrom: '2026-02-30T00:00:00.000Z' },
    { validTo: '2027-01-01T00:00:00' },
    { validTo: command.validFrom },
    { validTo: '2025-12-31T00:00:00.000Z' },
    { revoke: 'false' },
  ]) {
    assert.equal(assignmentCommand({ ...command, ...patch }), false, JSON.stringify(patch));
  }
  const invalid = { ...command, expectedHead: '1' };
  assert.deepEqual(decideCommand(invalid, authority, null, null), { status: 'invalid' });
});

test('DATA02 null means creation only; a new key requires the actual current revision UUID', () => {
  const { command, authority } = assignmentFixture();
  const create = { ...command, expectedHead: null };
  const stale = { status: 'conflict', reason: 'stale' };
  assert.deepEqual(decideCommand(create, authority, null, null), { status: 'apply' });
  assert.deepEqual(decideCommand(create, authority, null, command.expectedHead), stale);
  assert.deepEqual(decideCommand(command, authority, null, null), stale);
  assert.deepEqual(decideCommand(command, authority, null, randomUUID()), stale);
  assert.deepEqual(decideCommand(command, authority, null, command.expectedHead), {
    status: 'apply',
  });
});

test('DATA02 authorized replay precedes stale checks and preserves the original receipt and revision', () => {
  const fixture = assignmentFixture();
  const before = structuredClone(fixture);
  const { command, authority, prior, lookup } = fixture;
  const committed = { status: 'committed', receipt: before.prior.receipt };
  const laterHead = randomUUID();
  const { version, ...rest } = command;
  assert.deepEqual(decideCommand({ ...rest, version }, authority, prior, laterHead), committed);
  assert.deepEqual(readReceipt(lookup, authority, prior), committed);
  for (const patch of [
    { targetId: randomUUID() },
    { membershipId: randomUUID() },
    { expectedHead: laterHead },
    { validFrom: '2026-01-02T00:00:00.000Z' },
    { validTo: null },
    { revoke: true },
  ]) {
    assert.deepEqual(decideCommand({ ...command, ...patch }, authority, prior, laterHead), {
      status: 'conflict',
      reason: 'key_reuse',
    });
  }
  assert.deepEqual(fixture, before);
});

test('DATA02 denies writes before revealing a stale head, key collision or hidden receipt', () => {
  const fixture = assignmentFixture();
  const before = structuredClone(fixture);
  const { command, authority, prior, lookup } = fixture;
  for (const patch of [
    { active: false },
    { change: false },
    { policy: 2 },
    { customerId: birch },
  ]) {
    const denied = { ...authority, ...patch };
    assert.deepEqual(decideCommand(command, denied, null, command.expectedHead), unavailable);
    assert.deepEqual(decideCommand(command, denied, null, randomUUID()), unavailable);
    assert.deepEqual(decideCommand(command, denied, prior, randomUUID()), unavailable);
    assert.deepEqual(readReceipt(lookup, denied, prior), unavailable);
  }
  for (const hidden of [
    { ...prior, actor: randomUUID() },
    { ...prior, workspace: randomUUID() },
    { ...prior, command: { ...prior.command, customerId: birch } },
  ]) {
    const snapshot = structuredClone(hidden);
    assert.deepEqual(decideCommand(command, authority, hidden, randomUUID()), unavailable);
    const changed = { ...command, revoke: true };
    assert.deepEqual(decideCommand(changed, authority, hidden, command.expectedHead), unavailable);
    assert.deepEqual(readReceipt(lookup, authority, hidden), unavailable);
    assert.deepEqual(hidden, snapshot);
  }
  assert.deepEqual(readReceipt(lookup, authority, null), unavailable);
  for (const patch of [{ customerId: birch }, { targetId: randomUUID() }, { key: randomUUID() }]) {
    assert.deepEqual(readReceipt({ ...lookup, ...patch }, authority, prior), unavailable);
  }
  assert.deepEqual(fixture, before);
});

test('DATA02 regrant never revives a buffer or reopens a key without current history rights', () => {
  const fixture = assignmentFixture();
  const before = structuredClone(fixture);
  const { command, authority, prior, lookup } = fixture;
  const regranted = { ...authority, access: 3 };
  const restricted = { ...regranted, history: false };
  const laterHead = randomUUID();
  assert.deepEqual(readReceipt(lookup, restricted, prior), unavailable);
  assert.deepEqual(decideCommand(command, restricted, prior, command.expectedHead), unavailable);
  assert.deepEqual(decideCommand(command, restricted, prior, laterHead), unavailable);
  assert.deepEqual(readReceipt(lookup, regranted, prior, authority.access), unavailable);
  const committed = { status: 'committed', receipt: before.prior.receipt };
  assert.deepEqual(readReceipt(lookup, regranted, prior), committed);
  assert.deepEqual(decideCommand(command, regranted, prior, laterHead), committed);
  assert.deepEqual(fixture, before);
});

test('record command outcomes leave only inside the final issuer lock', async () => {
  const id = crypto.randomUUID(),
    issuer = {
      workspace: id,
      principal: id,
      actor: id,
      access: 1,
      policy: 1,
      change: true,
      history: true,
      active: true,
      customerId: id,
      expires: Date.now() + 10000,
    };
  const target = { key: id, targetId: id, customerId: id, expectedHead: null };
  const record = {
    type: 'team',
    name: 'Engineering',
    functionId: id,
    functionName: 'Delivery',
    unitId: id,
    unitName: 'North',
    accountableOwnerId: id,
  };
  for (const live of [true, false]) {
    let locked = false;
    const sent: string[] = [];
    const writer: RecordWriter = async (work) => {
      locked = true;
      try {
        return await work({
          query: async () => ({ rows: [{ live, result: 'created' }] }),
        } as never);
      } finally {
        locked = false;
      }
    };
    const reply = await writeRecord(writer, issuer, target, record, (status: string) => {
      assert(locked);
      sent.push(status);
    });
    assert.equal(reply, undefined);
    assert.deepEqual(sent, [live ? 'created' : 'unavailable']);
  }
});

const ref = () => ({ id: randomUUID(), revisionId: randomUUID() });
const subject = { customerId: alder, scope: ref(), track: 'business' };
const proposal = ref(),
  evidence = ref(),
  assessment = ref();
const requirementCode = 'S2.recovery',
  rubricId = randomUUID(),
  intakeStateId = randomUUID();
const observedAt = '2026-12-18T12:00:00.000Z',
  decidedAt = '2026-12-20T12:00:00.000Z';
const source = {
  origin: 'operator-log',
  recordType: 'exercise',
  externalKey: 'fallback',
  externalRevision: '1',
};
const observationInput = {
  type: 'evidence',
  scopeId: subject.scope.id,
  scopeRevisionId: subject.scope.revisionId,
  sourceType: 'exercise-log',
  claimKind: 'observation',
  observerId: randomUUID(),
  observedAt,
  capturedAt: observedAt,
  verifiedAt: observedAt,
  verificationMethod: 'Witnessed exercise',
  confidence: 'high',
  risk: 'medium',
  audience: 'delivery',
  classification: 'customer',
  expiresAt: null,
  locator: 'entry-1',
  excerpt: 'Reconciled and restored',
  protectedRef: null,
  dimensionLevels: null,
  creationEvidenceId: null,
  additionalLocators: [],
  opposition: [],
  exercise: {
    kind: 'recovery',
    performerId: randomUUID(),
    acceptanceTest: 'Reconcile and restore',
    result: 'passed',
  },
};
const support = { evidence, generation: 2, locator: observationInput.locator };
const reviewKey = randomUUID();
const requests = {
  readPosture: {
    version: 1,
    action: 'readPosture',
    subjects: [subject],
    mode: 'current',
    period: { from: '2026-12-17T00:00:00.000Z', to: '2026-12-21T00:00:00.000Z' },
    audience: 'delivery',
    projection: 'brief',
  },
  proposeEvidence: {
    version: 1,
    action: 'proposeEvidence',
    subject,
    key: randomUUID(),
    expectedHead: null,
    assessmentRevisionId: assessment.revisionId,
    rubricId,
    requirementCode,
    audience: 'delivery',
    source,
    observation: observationInput,
  },
  editProposal: {
    version: 1,
    action: 'editProposal',
    subject,
    key: randomUUID(),
    expectedHead: null,
    proposal,
    evidence,
    assessmentRevisionId: assessment.revisionId,
    audience: 'delivery',
    source: { ...source, externalRevision: '2' },
    observation: { ...observationInput, excerpt: 'Corrected exercise log' },
  },
  reproposeEvidence: {
    version: 1,
    action: 'reproposeEvidence',
    subject,
    key: randomUUID(),
    expectedHead: assessment.revisionId,
    requirementCode,
    rubricId,
    evidence,
    priorProposal: proposal,
    audience: 'delivery',
  },
  readReviewBasis: { version: 1, action: 'readReviewBasis', subject, proposal, requirementCode },
  reviewRequirement: {
    version: 1,
    action: 'reviewRequirement',
    subject,
    key: reviewKey,
    expectedHead: assessment.revisionId,
    rubricId,
    requirementCode,
    proposal,
    intakeStateId,
    verdict: 'accept',
    rationale: 'Recovery witnessed',
    supports: [{ ...support, disposition: 'affirmed', explanation: 'Exercise log matches test' }],
    contradicts: [],
  },
  readReceipt: {
    version: 1,
    action: 'readReceipt',
    key: reviewKey,
    customerId: alder,
    targetId: proposal.id,
    operation: 'reviewRequirement',
  },
} satisfies Record<string, CustomerRequest>;
type Boundary = keyof typeof requests;
const boundaries = Object.keys(requests) as Boundary[];
const citation = {
  revisionId: evidence.revisionId,
  locator: support.locator,
  observedAt,
  verifiedAt: observedAt,
  status: 'admitted',
  confidence: 'high',
};
const receipt = {
  id: randomUUID(),
  operationId: randomUUID(),
  effectId: proposal.id,
  resultKind: 'accepted',
  resultRevisionId: randomUUID(),
  decidedAt,
};
const pending = {
  status: 'pending',
  proposal,
  evidence,
  receipt: { ...receipt, resultKind: 'pending', resultRevisionId: proposal.revisionId },
};
const responses: Record<Boundary, CustomerResult> = {
  readPosture: {
    status: 'complete',
    coverage: { total: 1 },
    items: [
      {
        subject,
        citations: [citation],
        readiness: [{ originalAnswer: 'original-marker', rawAnswer: 'answer-marker' }],
        observations: [
          {
            excerpt: 'excerpt-marker',
            protectedRef: { version: 'protected-marker', digest: 'a'.repeat(64) },
          },
        ],
      },
    ],
  },
  proposeEvidence: pending,
  editProposal: pending,
  reproposeEvidence: pending,
  readReviewBasis: {
    status: 'complete',
    proposal,
    subject,
    requirementCode,
    rubricId,
    intakeStateId,
    assessmentRevisionId: assessment.revisionId,
    supports: [support],
    contradicts: [],
  },
  reviewRequirement: {
    status: 'accepted',
    decisionId: randomUUID(),
    assessment: { id: assessment.id, revisionId: receipt.resultRevisionId },
    requirementCode,
    decidedAt,
    receipt,
  },
  readReceipt: { status: 'committed', receipt },
};

// The store owns identity and record authorization. Expose only the opaque binding
// to the service; model a concurrent change after execution but before release.
function customerFixture(action: Boundary) {
  const session = Object.freeze({});
  const binding = {
    workspace,
    principal: randomUUID(),
    actor: randomUUID(),
    access: 1,
    policy: 1,
    destination: 'profile' as 'profile' | 'conversation',
    dependency: '1'.repeat(64),
    expires: Date.now() + 60_000,
  };
  const state = {
    allowed: true,
    history: true,
    payloads: 0,
    effects: 0,
    afterWait: () => {},
    after: () => {},
  };
  let locked = false;
  const store: CustomerStore = {
    async locked(handle, q, work) {
      assert.equal(q.action, action);
      state.afterWait();
      const authorized =
        handle === session &&
        state.allowed &&
        (action !== 'readReceipt' || (state.history && q.targetId === proposal.id)) &&
        (action !== 'readReviewBasis' || (q.proposal as typeof proposal).id === proposal.id) &&
        (action !== 'readPosture' ||
          (q.subjects as (typeof subject)[]).every((s) => s.customerId === alder));
      let executed = false;
      locked = true;
      try {
        return await work(
          authorized
            ? {
                binding: { ...binding },
                async execute() {
                  assert.ok(locked);
                  executed = true;
                  state.payloads++;
                  if (!action.startsWith('read')) {
                    state.effects++;
                    binding.dependency = '2'.repeat(64);
                  }
                  return {
                    result: structuredClone(responses[action]),
                    dependency: binding.dependency,
                  };
                },
              }
            : null,
        );
      } finally {
        locked = false;
        if (executed) state.after();
      }
    },
  };
  const service = customerService(store);
  async function invoke(raw: unknown = requests[action], handle: object = session) {
    const replies: CustomerResult[] = [];
    const returned = await service[action](
      handle,
      structuredClone(raw),
      (result: CustomerResult) => {
        if (!['unavailable', 'invalid'].includes(result.status)) assert.ok(locked, action);
        replies.push(structuredClone(result));
      },
    );
    assert.equal(returned, undefined);
    assert.equal(replies.length, 1, action);
    return replies[0];
  }
  return { binding, state, invoke };
}

test('DATA05 all seven named operations require an opaque authorized session before any payload or effect', async () => {
  for (const action of boundaries) {
    const f = customerFixture(action);
    assert.deepEqual(
      await f.invoke(requests[action], { role: 'Admin', workspace }),
      unavailable,
      action,
    );
    f.state.allowed = false;
    assert.deepEqual(await f.invoke(), unavailable, action);
    assert.equal(f.state.payloads, 0, action);
    assert.equal(f.state.effects, 0, action);
    f.state.allowed = true;
    const result = await f.invoke();
    assert.equal(result.status, responses[action].status, action);
    assert.equal(f.state.payloads, 1, action);
    assert.equal(f.state.effects, Number(!action.startsWith('read')), action);
  }
});

test('DATA05 every held response is suppressed on revocation, regrant or dependency drift', async () => {
  for (const action of boundaries) {
    for (const reason of ['revoked', 'regranted', 'source', 'destination']) {
      const f = customerFixture(action);
      f.state.after = () => {
        if (reason === 'revoked') f.state.allowed = false;
        if (reason === 'regranted') f.binding.access += 2;
        if (reason === 'source') f.binding.dependency = '3'.repeat(64);
        if (reason === 'destination') f.binding.destination = 'conversation';
      };
      assert.deepEqual(await f.invoke(), unavailable, `${action}: ${reason}`);
      assert.equal(f.state.payloads, 1, action);
      // Revoking a held acknowledgement must neither repeat nor undo the committed change.
      assert.equal(f.state.effects, Number(!action.startsWith('read')), action);
    }
  }
});

test('DATA05 mixed customer comparison and a hidden or absent proposal never reveal a queue or counts', async () => {
  const posture = customerFixture('readPosture');
  const basis = customerFixture('readReviewBasis');
  const lookup = customerFixture('readReceipt');
  for (const customerId of [birch, randomUUID()]) {
    assert.deepEqual(
      await posture.invoke({
        ...requests.readPosture,
        subjects: [subject, { ...subject, customerId, scope: ref() }],
      }),
      unavailable,
    );
    assert.deepEqual(
      await basis.invoke({ ...requests.readReviewBasis, proposal: { ...ref(), id: customerId } }),
      unavailable,
    );
    assert.deepEqual(
      await lookup.invoke({ ...requests.readReceipt, targetId: customerId }),
      unavailable,
    );
  }
  const { proposal: _proposal, ...queue } = requests.readReviewBasis;
  assert.deepEqual(await basis.invoke(queue), { status: 'invalid' });
  for (const f of [posture, basis, lookup]) assert.equal(f.state.payloads, 0);
});

test('DATA05 posture preserves permitted citations but filters nested brief and detail fields', async () => {
  const f = customerFixture('readPosture');
  for (const projection of ['brief', 'detail']) {
    const detail = projection === 'detail';
    const result = await f.invoke({ ...requests.readPosture, projection });
    assert.deepEqual(result, {
      status: 'complete',
      coverage: { total: 1 },
      items: [
        {
          subject,
          citations: [citation],
          readiness: [
            detail ? { originalAnswer: 'original-marker', rawAnswer: 'answer-marker' } : {},
          ],
          observations: [detail ? { excerpt: 'excerpt-marker' } : {}],
        },
      ],
    });
  }
  f.state.after = () => {
    f.binding.dependency = '4'.repeat(64);
  };
  assert.deepEqual(
    await f.invoke({ ...requests.readPosture, projection: 'detail', mode: { asOf: decidedAt } }),
    unavailable,
  );
  assert.equal(f.state.payloads, 3);
});

test('DATA05 expiry while waiting for the review lock prevents both verdicts before execution', async () => {
  for (const verdict of ['accept', 'dispute']) {
    const f = customerFixture('reviewRequirement');
    f.state.afterWait = () => {
      f.binding.expires = Date.now();
    };
    assert.deepEqual(await f.invoke({ ...requests.reviewRequirement, verdict }), unavailable);
    assert.equal(f.state.payloads, 0);
    assert.equal(f.state.effects, 0);
  }
});

test('DATA05 regrant requires a fresh authorized historical lookup, not a held receipt', async () => {
  const f = customerFixture('readReceipt');
  f.state.after = () => {
    f.binding.access += 2;
  };
  assert.deepEqual(await f.invoke(), unavailable);
  f.state.after = () => {};
  f.state.history = false;
  assert.deepEqual(await f.invoke(), unavailable);
  assert.equal(f.state.payloads, 1);
  f.state.history = true;
  assert.deepEqual(await f.invoke(), { status: 'committed', receipt });
  assert.equal(f.state.payloads, 2);
  assert.equal(f.state.effects, 0);
});

function partnerPosture() {
  const { authority } = accountFixture({ from: 0, until: Date.now() + 60_000 });
  const { actor, principal, access, policy, destination } = authority;
  const identity = {
    workspace,
    actor,
    principal,
    access,
    policy,
    destination,
    customers: [alder],
    allowedAudience: 'delivery' as const,
  };
  const engineering = { customerId: alder, scope: ref(), track: 'engineering' };
  const subjects = [engineering, subject];
  const row = (s: typeof subject, kind: string, data: object) => ({
    id: randomUUID(),
    stamp: observedAt,
    kind,
    data: { scope_id: s.scope.id, scope_revision_id: s.scope.revisionId, track: s.track, ...data },
  });
  const open = {
    status: 'recovery-open',
    observed_at: observedAt,
    proof_needed: 'Manual fallback, reconciliation and restoration',
    text: 'Zero delivery hours remaining',
    owner_id: randomUUID(),
    customer_impact: 'Internal impact',
  };
  // Return a wider, differently ordered page than the requested projection.
  const rows = [
    row(subject, 'customer_observation', open),
    row(subject, 'customer_observation', {
      ...open,
      scope_revision_id: randomUUID(),
      proof_needed: 'Old revision',
    }),
    row(subject, 'customer_observation', {
      ...open,
      scope_id: randomUUID(),
      proof_needed: 'Other scope',
    }),
    row(subject, 'customer_observation', {
      ...open,
      track: 'engineering',
      proof_needed: 'Other track',
    }),
    row(subject, 'readiness_answer', { original_answer: 'Internal answer' }),
    row(engineering, 'handoff', {
      acceptance_test: 'Rollback',
      result: 'passed',
      exercised_at: observedAt,
      exercise_kind: 'recovery',
      fde_intervention: false,
      operator_id: randomUUID(),
      risk_notes: 'Internal notes',
      evidence_revision_id: randomUUID(),
      locator: 'entry-1',
    }),
  ];
  const state = { loads: 0, internalReads: 0, revokeOnLoad: false };
  const store: RecordStore = {
    async locked(_identity, customer, _audience, work) {
      if (customer !== alder) return work(null);
      return work({
        binding: { ...authority },
        expiry: null,
        async load() {
          state.loads++;
          if (state.revokeOnLoad) authority.assignment = null;
          return rows;
        },
      });
    },
  };
  const reader: RecordWriter = async () => {
    state.internalReads++;
    throw Error('Partner must not query internal assessments');
  };
  const read = (requested = subjects, patch: object = {}) =>
    readPosture(
      { ...requests.readPosture, subjects: requested, ...patch },
      identity,
      store,
      reader,
      requested.map((s) => s.scope.id),
    );
  return { read, subjects, authority, state };
}

test('DATA05 assigned Partner sees only scoped Engineering rollback and open Procurement fallback', async () => {
  const { read, subjects, state } = partnerPosture();
  for (const projection of ['brief', 'detail']) {
    assert.deepEqual(await read(subjects, { projection }), {
      status: 'complete',
      coverage: { total: 2, complete: 2 },
      items: [
        {
          subject: subjects[0],
          delivery: [{ status: 'recovery-closed', observedAt, proofNeeded: 'Rollback' }],
        },
        {
          subject: subjects[1],
          delivery: [
            {
              status: 'recovery-open',
              observedAt,
              proofNeeded: 'Manual fallback, reconciliation and restoration',
            },
          ],
        },
      ],
    });
  }
  assert.equal(state.internalReads, 0);
});

test('DATA05 Partner mixed, internal and expired posture requests fetch no content', async () => {
  const { read, subjects, authority, state } = partnerPosture();
  assert.deepEqual(await read([subjects[0], { ...subject, customerId: birch }]), unavailable);
  assert.deepEqual(await read(subjects, { audience: 'internal' }), unavailable);
  authority.until = Date.now();
  assert.deepEqual(await read(), unavailable);
  assert.equal(state.loads, 0);
  assert.equal(state.internalReads, 0);
});

test('DATA05 assignment loss while loading discards the entire Partner posture and coverage', async () => {
  const { read, state } = partnerPosture();
  state.revokeOnLoad = true;
  assert.deepEqual(await read(), unavailable);
  assert.equal(state.loads, 1);
  assert.equal(state.internalReads, 0);
});
