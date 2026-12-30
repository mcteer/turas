import { isDeepStrictEqual } from 'node:util';
import type { Client } from 'pg';
import { type Candidate, type DataTarget, validateDataAdmission } from './data-run.ts';
import { requireCondition as ensure, sha } from './run.ts';

// Fixed customer-v1 expectations, independent of the fixture writer and policy.
// Session counts are distinct concurrent backends held at the barrier. A denial
// counts only an exact `unavailable` response, not merely a request attempted.
const access = {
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
  // Count protected payload queries, not policy lookups. The single authorized
  // page predates revocation; even a new grant cannot release the old buffer.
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
export type AccessObservation = typeof access;

/** Check the exercise session's complete, sanitized A01 observations. */
export function verifyAccess(observed: AccessObservation): void {
  ensure(isDeepStrictEqual(observed, access));
}

// Reopen independently: original and replacement, active Alder, adjacent pair,
// future grant; two additional immutable revisions, no effective overlap.
const accessState = {
  workspaces: 2,
  customers: 4,
  memberships: 14,
  reviewerPairs: 2,
  assignments: 6,
  revisions: 8,
  overlaps: 0,
  foreignKeysRejected: 2,
};
export type AccessState = typeof accessState;

/** Check the independent verifier's committed counts and scoped key probes. */
export function verifyAccessState(observed: AccessState): void {
  ensure(isDeepStrictEqual(observed, accessState));
}

/** Require the operation-specific DATA01 report before checking the foundation envelope. */
export function verifyAccessReport(operation: 'exercise' | 'verify', result: unknown) {
  ensure(
    result && typeof result === 'object' && 'access' in result && Object.hasOwn(result, 'access'),
  );
  const { access: observed, ...foundation } = result;
  if (operation === 'exercise') verifyAccess(observed as AccessObservation);
  else {
    ensure(operation === 'verify');
    verifyAccessState(observed as AccessState);
  }
  return foundation;
}

// P01/G01: distinct backends race at the same barrier. Each kill is a separate
// post-commit, pre-acknowledgement interruption, followed by reap and retry.
const delivery = {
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
export type DeliveryObservation = typeof delivery;

// Reopen only the new assignment's stream. These are durable DATA02 deltas,
// not totals including DATA01 or counts supplied by the command and consumers.
const deliveryState = {
  assignments: 1,
  revisions: 4,
  operations: 4,
  receipts: 4,
  audits: 4,
  outbox: 4,
  intents: 8,
  settled: 8,
  recipientReceipts: 8,
  // Posture 1,3,4 and draft 1,2 apply; only draft 1,2 reach the simulated sink.
  applied: 5,
  suppressed: 3,
  markers: 5,
  sinkReceipts: 2,
  mismatches: 0,
  postureCursor: 4,
  draftCursor: 4,
};
export type DeliveryState = typeof deliveryState;

/** Validate DATA02 independently, preserving all other fields for their own checks. */
export function verifyDeliveryReport(operation: 'exercise' | 'verify', result: unknown) {
  ensure(
    result &&
      typeof result === 'object' &&
      'delivery' in result &&
      Object.hasOwn(result, 'delivery'),
  );
  const { delivery: observed, ...rest } = result;
  ensure(operation === 'exercise' || operation === 'verify');
  ensure(isDeepStrictEqual(observed, operation === 'exercise' ? delivery : deliveryState));
  return rest;
}

// SC-002: count distinct authorized readers reopening in separate sessions, not
// rows or repeated answers. Each reader must match the dated Alder references
// for BOTH workloads, not merely agree with the other reader.
const recordsExercise = {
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
  // D02: match the specific outage impact, designated owner and complete
  // manual fallback exercise, not just the presence of nonempty fields.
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
  // Two different operation keys race against an existing original report:
  // one identical payload and one competing digest, then replay that digest.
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
export type RecordsObservation = typeof recordsExercise;

// Independent storage probes: matched categories and named reference checks,
// never table sizes. Conflict deltas cover only the one competing digest above,
// before any separate disposition, replacement or review operation.
const recordsState = {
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
export type RecordsState = typeof recordsState;

/** Require the DATA03 exercise or independent storage report, retaining sibling evidence. */
export function verifyRecordsReport(operation: 'exercise' | 'verify', result: unknown) {
  ensure(
    result && typeof result === 'object' && 'records' in result && Object.hasOwn(result, 'records'),
  );
  const { records: observed, ...rest } = result;
  ensure(operation === 'exercise' || operation === 'verify');
  ensure(isDeepStrictEqual(observed, operation === 'exercise' ? recordsExercise : recordsState));
  return rest;
}

// M01–M08: count distinct cases with the exact stage and ordered blocker.
// A code counts once only if removing EACH mandatory component in isolation
// blocks the right transition, including any dependent stage. No row totals.
const assessmentExercise = {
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
  // Count actual refusals, not submitted attempts. The revoked exemption grant
  // is lost while the issuer waits, before the final authority check.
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
  // First current read with refresh stopped: count only when unsupported
  // claims AND scores disappear, revalidation gaps are actionable, and the
  // dependent draft needs review. Independent narrower proof must survive.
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
export type AssessmentObservation = typeof assessmentExercise;

// Reopen the competing-head winner and the denial operation keys separately.
// Match the union of rubric codes, not the number of findings on one track.
// Check every issued finding's exact grant, actor, scope, rubric, code and date,
// including unknowns and exemptions. Restricted denial logs are not effects.
const assessmentState = {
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
export type AssessmentState = typeof assessmentState;

/** Require exact DATA04 outcomes without consuming the other operation evidence. */
export function verifyAssessmentReport(operation: 'exercise' | 'verify', result: unknown) {
  ensure(
    result &&
      typeof result === 'object' &&
      'assessment' in result &&
      Object.hasOwn(result, 'assessment'),
  );
  const { assessment: observed, ...rest } = result;
  ensure(operation === 'exercise' || operation === 'verify');
  ensure(
    isDeepStrictEqual(observed, operation === 'exercise' ? assessmentExercise : assessmentState),
  );
  return rest;
}

// DATA05: take the comparison snapshot AFTER exact intake, BEFORE the review.
// Each caller must independently match the permitted profile/conversation result
// (including references, coverage and gaps), not just agree with the other caller.
const reviewExercise = {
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
  // Each race counts only a witnessed interleaving on independent sessions
  // with the expected winner and rejected stale attempt, never an attempt alone.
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
  // Kill/reap after commit but before acknowledgement; retry from a fresh
  // process. An authorized cross-caller retry must return the original IDs.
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
export type ReviewObservation = typeof reviewExercise;

// Reopen by scoped operation and original revision. Compare by semantic code,
// not copied row IDs. Only the primary acceptance contributes to these deltas;
// dispute, recovery and recipient-loss controls have their own operation keys.
const reviewState = {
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
  // Compare the complete keyed passage set, including different locations
  // from one revision. Require exact text; do not export the text or identifiers.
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
  // The replacement, not the disqualified original, is the reviewed revision.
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
  // Each scenario must independently bind a single committed decision/event,
  // both recipient receipts, cursor positions and the exact scoped markers.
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
export type ReviewState = typeof reviewState;

/** Require the DATA05 phase's exact numeric report and preserve all sibling evidence. */
export function verifyReviewReport(operation: 'exercise' | 'verify', result: unknown) {
  ensure(
    result && typeof result === 'object' && 'review' in result && Object.hasOwn(result, 'review'),
  );
  const { review: observed, ...rest } = result;
  ensure(operation === 'exercise' || operation === 'verify');
  ensure(isDeepStrictEqual(observed, operation === 'exercise' ? reviewExercise : reviewState));
  return rest;
}

type PlanVector = [
  rows: number,
  microseconds: number,
  sharedBlocks: number,
  seqScans: number,
  indexScans: number,
  filtered: number,
];

function planObject(value: unknown): asserts value is Record<string, unknown> {
  ensure(value && typeof value === 'object' && !Array.isArray(value));
}

function planCount(value: unknown) {
  ensure(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
  return value;
}

// PostgreSQL reports inclusive buffer counters at the root, execution time in
// milliseconds, and removed rows as per-loop averages. Count executed scan
// nodes once, including bitmap index scans but not their heap fetches.
function planVector(raw: unknown, min: number, max: number): PlanVector {
  ensure(Array.isArray(raw) && raw.length === 1);
  const entry: unknown = raw[0];
  planObject(entry);
  const root = entry.Plan;
  planObject(root);
  const rows = planCount(root['Actual Rows']);
  ensure(rows >= min && rows <= max && root['Actual Loops'] === 1);
  const ms = entry['Execution Time'];
  ensure(typeof ms === 'number' && ms >= 0);
  const shared = planCount(root['Shared Hit Blocks']) + planCount(root['Shared Read Blocks']);
  let sequential = 0;
  let indexed = 0;
  let filtered = 0;
  const pending: unknown[] = [root];
  while (pending.length) {
    const node = pending.pop();
    planObject(node);
    const kind = node['Node Type'];
    ensure(typeof kind === 'string' && kind.length > 0);
    const loops = planCount(node['Actual Loops']);
    if (loops && kind === 'Seq Scan') sequential++;
    if (loops && ['Index Scan', 'Index Only Scan', 'Bitmap Index Scan'].includes(kind)) indexed++;
    for (const field of [
      'Rows Removed by Filter',
      'Rows Removed by Index Recheck',
      'Rows Removed by Join Filter',
    ]) {
      if (!Object.hasOwn(node, field)) continue;
      const average = node[field];
      ensure(typeof average === 'number' && average >= 0 && Number.isFinite(average));
      filtered += Math.round(average * loops);
    }
    if (Object.hasOwn(node, 'Plans')) {
      ensure(Array.isArray(node.Plans));
      for (const child of node.Plans) pending.push(child);
    }
  }
  const microseconds = planCount(Math.round(ms * 1000));
  ensure(microseconds < 5_000_000);
  return [rows, microseconds, planCount(shared), sequential, indexed, planCount(filtered)];
}

/**
 * Verifier-only story evidence, in wire order: profile timeline, evidence
 * timeline, approved assessment head, forward link, reverse link, reverse draft
 * dependency, due delivery, operation key. Empty due work is expected after
 * settlement. This records observations, not a T100 plan or latency verdict.
 */
export async function measurePlans(client: Client): Promise<PlanVector[]> {
  const workspace = '00000000-0000-4000-8000-000000000100';
  const customer = '00000000-0000-4000-8000-000000000001';
  const smallerWorkspace = '00000000-0000-4000-8000-000000000200';
  // Both tenants deliberately reuse the customer ID. Check actual revision
  // cardinalities in this run rather than trusting fixture labels or totals.
  const guard = await client.query<{ eligible: boolean }>(
    `SELECT current_user='turas_verifier' AND count(*) FILTER (WHERE workspace_id=$3)>0
      AND count(*) FILTER (WHERE workspace_id=$1)>count(*) FILTER (WHERE workspace_id=$3) AS eligible
     FROM customer_data.evidence_revision WHERE run_id=customer_data.current_run()
       AND workspace_id IN ($1,$3) AND customer_id=$2`,
    [workspace, customer, smallerWorkspace],
  );
  ensure(guard.rows.length === 1 && guard.rows[0].eligible === true);

  const scope = 'run_id=customer_data.current_run() AND workspace_id=$1 AND customer_id=$2';
  const source = `FROM customer_data.evidence WHERE ${scope} AND origin='customer-v1' AND record_type='log'`;
  const control = `(SELECT head_revision_id ${source} AND external_key='control-report')`;
  const queries = [
    [
      `SELECT id FROM customer_data.customer_profile_revision WHERE ${scope} AND parent_id=$2
      ORDER BY recorded_at DESC,id DESC`,
      1,
      16,
    ],
    [
      `SELECT id FROM customer_data.evidence_revision WHERE ${scope}
      AND parent_id=(SELECT id ${source} AND external_key='fallback-conflict') ORDER BY recorded_at DESC,id DESC`,
      1,
      16,
    ],
    [
      `SELECT head_revision_id FROM customer_data.assessment WHERE ${scope} AND track='business'
      AND scope_id='00000000-0000-4000-8000-000000001013' AND rubric_id='00000000-0000-4000-8000-000000004000'
      AND head_status='approved' AND head_revision_id IS NOT NULL`,
      1,
      1,
    ],
    [
      `SELECT evidence_revision_id FROM customer_data.evidence_link WHERE ${scope}
      AND record_revision_id=(SELECT head_revision_id ${source} AND external_key='fallback-main')`,
      1,
      16,
    ],
    [
      `SELECT record_revision_id FROM customer_data.evidence_link WHERE ${scope} AND evidence_revision_id=${control}`,
      1,
      16,
    ],
    [
      `SELECT proposal_revision_id FROM customer_data.draft_dependency WHERE ${scope} AND evidence_revision_id=${control}`,
      1,
      16,
    ],
    [
      `SELECT id FROM customer_data.delivery WHERE ${scope} AND state='ready' AND due_at<=statement_timestamp()
      ORDER BY due_at,id`,
      0,
      16,
    ],
    [
      `SELECT receipt_id FROM customer_data.operation WHERE ${scope} AND key='00000000-0000-4000-8000-000000009001'
      AND status='committed' AND action='reviewRequirement'`,
      1,
      1,
    ],
  ] as const;
  const vectors: PlanVector[] = [];
  for (const [read, min, max] of queries) {
    // Only fixed SELECTs and literal bounds are interpolated; never accept SQL
    // or identifiers from a caller, and never serialize the raw JSON plan.
    const result = await client.query<{ 'QUERY PLAN': unknown }>(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${read} LIMIT ${max}`,
      [workspace, customer],
    );
    ensure(result.rows.length === 1);
    vectors.push(planVector(result.rows[0]['QUERY PLAN'], min, max));
  }
  return vectors;
}

/** Only the supervisor collects these records, directly from the isolated sessions. */
export function validateDataProof(
  expected: Candidate & { targets: DataTarget[] },
  records: { descriptor: string; result: unknown }[],
) {
  const { targets } = expected;
  ensure(
    isDeepStrictEqual(
      targets.map((target) => target.alias),
      ['rollback', 'a', 'b'],
    ),
  );
  for (const field of ['container', 'host', 'tls'] as const)
    ensure(new Set(targets.map((target) => target[field])).size === 3);
  const seen = new Set<string>();
  const now = Date.now();
  let index = 0;
  for (const target of targets) {
    const negative = target.alias === 'rollback';
    const steps = negative
      ? ['rollback', 'inspect']
      : ['fresh', 'reapply', 'exercise', 'verify', 'cleanup', 'cleaned'];
    for (const operation of steps) {
      const record = records[index++];
      const grant = JSON.parse(record.descriptor);
      validateDataAdmission(grant, {
        ...expected,
        now,
        uid: 1001,
        owner: 0,
        mode: 0o400,
        direct: true,
        unused: !seen.has(grant.nonce),
      });
      seen.add(grant.nonce);
      ensure(grant.operation === operation && isDeepStrictEqual(grant.target, target));
      const measured = operation === 'exercise' || operation === 'verify';
      const remaining = Number(measured);
      let foundation = record.result;
      if (measured && grant.cases.includes('DATA01'))
        foundation = verifyAccessReport(operation, foundation);
      if (measured && grant.cases.includes('DATA02'))
        foundation = verifyDeliveryReport(operation, foundation);
      if (measured && grant.cases.includes('DATA03'))
        foundation = verifyRecordsReport(operation, foundation);
      if (measured && grant.cases.includes('DATA04'))
        foundation = verifyAssessmentReport(operation, foundation);
      if (measured && grant.cases.includes('DATA05'))
        foundation = verifyReviewReport(operation, foundation);
      ensure(
        isDeepStrictEqual(foundation, {
          grant: sha(record.descriptor),
          operation,
          verified: true,
          history: Number(!negative),
          control: Number(!negative),
          remaining,
          files: remaining,
        }),
      );
    }
  }
  ensure(index === records.length);
}
