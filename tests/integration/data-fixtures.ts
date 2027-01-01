import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import type { Issuer, Writer } from '../../src/server/data-command.ts';
import type { AssessmentInput, Dimension, Finding } from '../../src/server/data-customer.ts';
import { decideEvidence, ingestEvidence, writeRecord } from '../../src/server/data-records.ts';
import {
  evaluateJourney,
  type Journey,
  journeySource,
  requirements,
  ruleDigest,
  type Track,
} from '../../src/server/data-rubric.ts';
import { requireCondition as ensure } from './run.ts';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const roles = ['Admin', 'User', 'User', 'User', 'Partner', 'Partner', 'Admin'] as const;
function tenant(base: number) {
  const members = roles.map((role, index) => ({
    workspace: id(base),
    actor: id(base + index + 1),
    principal: id(base + index + 10),
    role,
  }));
  const [admin, user, contributor, reviewer, assigned, unassigned, secondAdmin] = members;
  return {
    workspace: id(base),
    members,
    admin,
    user,
    contributor,
    reviewer,
    assigned,
    unassigned,
    secondAdmin,
    alder: id(1),
    birch: id(base + 20),
  };
}
export const tenants = [tenant(100), tenant(200)] as const;
export const windows = {
  past: '2020-01-01T00:00:00Z',
  future: '2100-01-01T00:00:00Z',
  later: '2101-01-01T00:00:00Z',
};

/** The supervised issuer seeds identities only; grants use the guarded transition. */
export async function seedAccounts(client: Client) {
  ensure((await client.query('SELECT current_user AS role')).rows[0].role === 'turas_fixture');
  for (const t of tenants) {
    await client.query(
      `INSERT INTO customer_data.workspace(id,name,state) VALUES ($1,'Synthetic','active')`,
      [t.workspace],
    );
    for (const m of t.members) {
      await client.query(
        `INSERT INTO customer_data.principal(id,issuer,subject) VALUES ($1,'customer-v1',$2)`,
        [m.principal, m.principal],
      );
      await client.query(
        `INSERT INTO customer_data.membership(workspace_id,id,created_by,principal_id,role,state,partner_organization_ref)
        VALUES ($1,$2,$3,$4,$5,'active',$6)`,
        [
          t.workspace,
          m.actor,
          t.admin.actor,
          m.principal,
          m.role,
          m.role === 'Partner' ? id(2) : null,
        ],
      );
    }
    for (const [key, name] of [
      [t.alder, 'Alder'],
      [t.birch, 'Birch'],
    ]) {
      await client.query(
        `INSERT INTO customer_data.customer(workspace_id,id,created_by,display_name,lifecycle,delivery_marker,internal_marker)
        VALUES ($1,$2,$3,$4,'active',$5,$6)`,
        [
          t.workspace,
          key,
          t.admin.actor,
          name,
          t === tenants[0] && key === t.alder ? 'fallback outstanding' : 'other delivery',
          'restricted observation',
        ],
      );
    }
  }
}

/** Wait on the database clock, not a guessed client scheduling delay. */
export async function expiryBarrier(client: Client, until: string) {
  await client.query(`SELECT pg_sleep_until($1::timestamptz)`, [until]);
  ensure(
    (await client.query('SELECT clock_timestamp() >= $1::timestamptz AS expired', [until])).rows[0]
      .expired,
  );
}

/** Reopen the exact effects rather than guessing revision IDs or using mutable heads. */
export function recordFixture(write: Writer, auth: Issuer) {
  const { workspace, customerId } = auth;
  async function commit(
    command: typeof writeRecord,
    targetId: string,
    record: unknown,
    expectedHead: string | null = null,
  ) {
    const key = randomUUID();
    let result: string | undefined;
    await command(write, auth, { key, targetId, customerId, expectedHead }, record, (value) => {
      result = value;
    });
    ensure(result === 'created');
    return write(async (client) => {
      const r = await client.query<{ revision: string; generation: number; digest: string | null }>(
        `SELECT f.revision_id AS revision,f.generation,r.content_digest AS digest
 FROM customer_data.operation o JOIN customer_data.record_effect f ON (f.workspace_id,f.customer_id,f.operation_id)=(o.workspace_id,o.customer_id,o.id)
 LEFT JOIN customer_data.evidence_revision r ON (r.workspace_id,r.customer_id,r.parent_id,r.id)=(f.workspace_id,f.customer_id,f.parent_id,f.revision_id)
 WHERE (o.workspace_id,o.customer_id,o.actor_id,o.key,o.target_id)=($1,$2,$3,$4,$5) AND o.status='committed'`,
        [workspace, customerId, auth.actor, key, targetId],
      );
      ensure(r.rowCount === 1);
      return r.rows[0];
    });
  }
  async function admit(
    target: string,
    report: ReturnType<typeof reportFor>,
    expected: string | null = null,
    contradicts: { evidenceRevisionId: string; locator: string } | null = null,
  ) {
    const stored = await commit(ingestEvidence, target, report, expected);
    const decision = {
      action: 'admit',
      contradicts,
      revisionId: stored.revision,
      scopeRevisionId: report.scopeRevisionId,
      contentDigest: stored.digest,
      audience: report.audience,
      generation: stored.generation,
      reason: 'Reviewed exercise log',
      basis: 'admin-origin',
      conflictId: null,
      replacementRevisionId: null,
    };
    const accepted = await commit(decideEvidence, target, decision, expected);
    return { target, report, decision, accepted };
  }
  return { commit, admit };
}
const dates = {
  start: '2026-01-01T00:00:00Z',
  transfer: '2026-02-02T12:00:00Z',
  review: '2026-03-01T12:00:00Z',
};
export function reportFor(
  pair: { scopeId: string; scopeRevisionId: string; operator: string },
  externalKey: string,
  excerpt: string,
  externalRevision = '1',
  exercise: {
    kind: string;
    performerId: string;
    acceptanceTest: string;
    result: string;
  } | null = null,
) {
  return {
    type: 'evidence',
    origin: 'customer-v1',
    recordType: 'log',
    externalKey,
    externalRevision,
    scopeId: pair.scopeId,
    scopeRevisionId: pair.scopeRevisionId,
    dimensionLevels: null as string[] | null,
    creationEvidenceId: null as string | null,
    sourceType: exercise ? 'operator exercise' : 'customer log',
    exercise,
    claimKind: 'observation',
    observerId: pair.operator,
    observedAt: dates.transfer,
    capturedAt: dates.transfer,
    verificationMethod: 'log inspection',
    verifiedAt: dates.transfer,
    confidence: 'high',
    risk: 'medium',
    audience: 'delivery',
    classification: 'customer',
    expiresAt: null as string | null,
    locator: 'entry-1',
    excerpt,
    protectedRef: null,
  };
}
export async function seedRecords(
  write: Writer,
  auth: Issuer,
  footprint: string,
  full: boolean,
  capture?: (
    pair: { scopeId: string; scopeRevisionId: string; workloadId: string },
    proof: string,
  ) => void,
) {
  const { commit, admit } = recordFixture(write, auth);
  const target = (n: number) => id((auth.customerId === id(1) ? 1000 : 2000) + n);
  async function party(n: number, name: string, role: string, teamId: string | null = null) {
    const revisionId = randomUUID();
    await commit(writeRecord, target(n), {
      type: 'relationship',
      id: target(n),
      revisionId,
      partyRef: name,
      role,
      teamId,
      responsibility: role === 'operator' ? 'Operate and recover' : role,
      validFrom: dates.start,
      validTo: null,
      designationEvidenceId: null,
    });
    return revisionId;
  }
  const owner = await party(1, 'Ari', 'strategic-owner');
  const profile = {
    type: 'profile',
    displayName: auth.customerId === id(1) ? 'Alder' : 'Birch',
    lifecycle: 'active',
    effectiveFrom: dates.start,
    footprint,
    entryMotion: 'web-first',
    existingCapabilities: 'Release pipeline',
    businessSponsorId: null,
    technicalOwnerId: null,
    strategicOwnerId: owner,
  };
  const original = await commit(writeRecord, auth.customerId, profile);
  async function pair(n: number, name: string, operatorName: string) {
    const teamId = target(n + 1),
      workloadId = target(n + 2),
      scopeId = target(n + 3);
    const team = await commit(writeRecord, teamId, {
      type: 'team',
      name,
      functionId: target(n + 4),
      functionName: name,
      unitId: target(n + 5),
      unitName: name,
      accountableOwnerId: owner,
    });
    const operator = await party(n, operatorName, 'operator', teamId);
    const workload = await commit(writeRecord, workloadId, {
      type: 'workload',
      name,
      purpose: name === 'Engineering' ? 'Release' : 'Approvals',
      environment: 'production',
      operatingOwnerId: operator,
      architectureRevision: target(n + 6),
      risk: 'medium',
      usesModel: false,
    });
    const scope = await commit(writeRecord, scopeId, {
      type: 'scope',
      kind: 'pair',
      risk: 'medium',
      effectiveFrom: dates.start,
      members: [
        {
          teamId,
          workloadId,
          teamRevisionId: team.revision,
          workloadRevisionId: workload.revision,
        },
      ],
    });
    return {
      scopeId,
      scopeRevisionId: scope.revision,
      operator,
      teamId,
      workload: workload.revision,
      teamRevisionId: team.revision,
      workloadId,
      workloadRevisionId: workload.revision,
    };
  }
  const procurement = await pair(10, 'Procurement', 'Rin');
  // Local upstream keys are qualified by the trusted customer namespace, not globally deduplicated.
  const report = {
    ...reportFor(procurement, 'approval-log', 'Reviewer time: twenty minutes.'),
    origin: `local-${auth.customerId}`,
  };
  const logged = await admit(target(17), report);
  capture?.(procurement, logged.accepted.revision);
  if (!full) return;
  const engineering = await pair(20, 'Engineering', 'Kai');
  const demonstration = receivingDrill('engineering', engineering, engineering.operator);
  ensure(
    demonstration &&
      demonstration.changes === 2 &&
      demonstration.denied === 1 &&
      demonstration.duplicates === 0 &&
      demonstration.recovered === 1,
  );
  const rollback = await admit(
    target(27),
    reportFor(engineering, 'rollback', 'Engineering rollback passed independently.', '1', {
      kind: 'recovery',
      performerId: engineering.operator,
      acceptanceTest: 'Rollback',
      result: 'passed',
    }),
  );
  const lead = await party(2, 'Em', 'delivery-lead');
  const successor = await party(3, 'Jo', 'strategic-owner');
  await commit(
    writeRecord,
    auth.customerId,
    { ...profile, strategicOwnerId: successor, effectiveFrom: dates.review },
    original.revision,
  );
  const handoff = {
    type: 'handoff',
    scopeRevisionId: procurement.scopeRevisionId,
    deliveryMode: 'partner-assisted',
    deliveryLeadId: lead,
    operatorId: procurement.operator,
    acceptanceTest: 'Manual fallback, reconciliation and restoration',
    deliveryState: 'complete',
    acceptedAt: dates.transfer,
    acceptedBy: procurement.operator,
    exerciseKind: null,
    performerId: null,
    exercisedAt: null,
    result: null,
    fdeIntervention: null,
    riskNotes: 'Fallback unverified',
    nextReviewAt: dates.review,
    proof: null,
  };
  await commit(writeRecord, target(30), handoff);
  const exercise = {
    ...handoff,
    scopeRevisionId: engineering.scopeRevisionId,
    deliveryMode: 'co-built',
    operatorId: engineering.operator,
    acceptanceTest: 'Rollback',
    acceptedBy: engineering.operator,
    exerciseKind: 'recovery',
    performerId: engineering.operator,
    exercisedAt: dates.transfer,
    result: 'passed',
    fdeIntervention: false,
    riskNotes: null,
    proof: { evidenceRevisionId: rollback.accepted.revision, locator: 'entry-1' },
  };
  const initial = await commit(writeRecord, target(31), exercise);
  await commit(
    writeRecord,
    target(31),
    { ...exercise, deliveryMode: 'customer-led' },
    initial.revision,
  );
  const observation = {
    type: 'observation',
    scopeRevisionId: procurement.scopeRevisionId,
    kind: 'commitment',
    text: 'Zero delivery hours remaining',
    observedAt: dates.transfer,
    ownerId: procurement.operator,
    dueAt: dates.review,
    status: 'recovery-open',
    originalRule: null,
    customerImpact: 'Approvals stall during an outage',
    proofNeeded: 'Manual fallback, reconciliation and restoration',
    recoveryProof: null,
  };
  await commit(writeRecord, target(32), observation);
  const history = {
    ...observation,
    kind: 'decision',
    text: 'Scale',
    status: null,
    dueAt: null,
    originalRule: 'Legacy pipeline rule',
    customerImpact: null,
    proofNeeded: null,
  };
  const past = await commit(writeRecord, target(33), history);
  await commit(
    writeRecord,
    target(33),
    {
      ...history,
      text: 'Fallback remains unverified',
      observedAt: dates.review,
      originalRule: 'Exercise required',
    },
    past.revision,
  );
  for (const [index, kind] of ['interest', 'entitlement', 'proposal', 'observed-use'].entries())
    await commit(writeRecord, target(34 + index), {
      type: 'product',
      workloadRevisionId: procurement.workload,
      reportedName: '  Approvals+  ',
      vendor: null,
      productId: null,
      feature: null,
      reportedVersion: null,
      environment: null,
      kind,
      entitlementState: kind === 'entitlement' ? 'active' : null,
      observedFrom: dates.start,
      observedTo: null,
    });
  const passage = { evidenceRevisionId: logged.accepted.revision, locator: 'entry-1' };
  const question = {
    type: 'readiness',
    scopeRevisionId: procurement.scopeRevisionId,
    questionKey: 'fallback',
    questionVersion: 1,
    originalQuestion: 'Who runs fallback?',
    originalAnswer: null,
    answeredAt: null,
    interpretation: null,
    evidenceRevisionId: null,
    locator: null,
  };
  const unanswered = await commit(writeRecord, target(40), question);
  await commit(
    writeRecord,
    target(40),
    {
      ...question,
      ...passage,
      originalAnswer: '  We can.\nExcept on weekends.  ',
      answeredAt: dates.transfer,
      interpretation: 'Partial coverage',
    },
    unanswered.revision,
  );
  const middle = '2026-01-08T00:00:00Z',
    end = '2026-01-15T00:00:00Z';
  const series = {
    type: 'measure',
    scopeRevisionId: procurement.scopeRevisionId,
    outcome: 'Faster approvals',
    definition: 'Elapsed per approval',
    population: 'All completed requests',
    unit: 'days',
    aggregation: 'mean',
    direction: 'lower',
    windowRule: 'seven consecutive days',
  };
  const baseline = {
    ...passage,
    kind: 'baseline',
    periodFrom: dates.start,
    periodTo: middle,
    value: '2',
    missingReason: null,
  };
  const observed = { ...baseline, kind: 'observed', periodFrom: middle, periodTo: end, value: '1' };
  const measureBody = { ...series, points: [baseline, { ...observed, kind: 'target' }, observed] };
  const measured = await commit(writeRecord, target(41), measureBody);
  await commit(writeRecord, target(42), {
    ...series,
    definition: 'Reviewer effort',
    unit: 'minutes',
    points: [
      { ...baseline, value: '20' },
      { ...observed, value: '20' },
    ],
  });
  await commit(writeRecord, target(43), {
    ...series,
    population: 'Exceptions',
    points: [
      {
        ...baseline,
        value: null,
        missingReason: 'No baseline',
        evidenceRevisionId: null,
        locator: null,
      },
      { ...observed, value: '0', periodTo: dates.transfer },
    ],
  });
  await commit(writeRecord, target(44), {
    ...series,
    unit: 'hours',
    points: [{ ...observed, value: '24' }],
  });
  const supporting = await admit(
    target(45),
    reportFor(procurement, 'operator-report', 'Manual route available.'),
  );
  const opposing = await admit(
    target(46),
    reportFor(procurement, 'control-report', 'Manual route did not reconcile.', '1', {
      kind: 'recovery',
      performerId: procurement.operator,
      acceptanceTest: handoff.acceptanceTest,
      result: 'failed',
    }),
    null,
    { evidenceRevisionId: supporting.accepted.revision, locator: 'entry-1' },
  );
  await commit(writeRecord, target(48), {
    ...handoff,
    exerciseKind: 'recovery',
    performerId: procurement.operator,
    exercisedAt: dates.transfer,
    result: 'failed',
    fdeIntervention: true,
    proof: { evidenceRevisionId: opposing.accepted.revision, locator: 'entry-1' },
  });
  // A syntactically valid claim must still match the independently admitted passage.
  async function refuse(record: unknown) {
    let status: string | undefined;
    await writeRecord(
      write,
      auth,
      {
        customerId: auth.customerId,
        key: randomUUID(),
        targetId: randomUUID(),
        expectedHead: null,
      },
      record,
      (value) => {
        status = value;
      },
    );
    ensure(status === 'unavailable');
  }
  const closure = {
    ...observation,
    status: 'recovery-closed',
    observedAt: dates.review,
    scopeRevisionId: engineering.scopeRevisionId,
    ownerId: engineering.operator,
    customerImpact: 'Release interrupted',
    proofNeeded: 'Rollback',
    text: 'Rollback verified',
    recoveryProof: { ...exercise.proof, exercisedAt: dates.transfer, result: 'passed' },
  };
  await refuse({ ...closure, recoveryProof: { ...closure.recoveryProof, locator: 'entry-2' } });
  await refuse({
    ...closure,
    recoveryProof: { ...closure.recoveryProof, exercisedAt: dates.review },
  });
  await refuse({ ...closure, proofNeeded: 'Unrelated objective' });
  for (const source of [logged, opposing])
    await refuse({
      ...observation,
      status: 'recovery-closed',
      recoveryProof: { ...closure.recoveryProof, evidenceRevisionId: source.accepted.revision },
    });
  await refuse({ ...exercise, proof: { ...exercise.proof, locator: 'entry-2' } });
  await refuse({ ...exercise, result: 'failed' });
  await refuse({ ...exercise, performerId: lead });
  await refuse({
    ...question,
    ...passage,
    originalAnswer: 'Yes',
    answeredAt: dates.transfer,
    locator: 'entry-2',
  });
  await refuse({ ...series, points: [{ ...baseline, locator: 'entry-2' }] });
  await commit(writeRecord, target(49), closure);
  const disputed = await admit(
    target(47),
    reportFor(procurement, 'competing', 'Initial routing report.'),
  );
  return {
    procurement,
    engineering,
    lead,
    owner,
    successor,
    logged,
    measured,
    measureBody,
    disputed,
    supporting,
    opposing,
    rollback,
  };
}

export const rubricId = id(4000);
export const assessmentId = (n: number) => id(4100 + n);
const periods = ['2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z', '2026-03-01T00:00:00Z'];
// Supplement the committed database controls with independent shape variations.
export function journeyVariations() {
  const members = ['one', 'two'].map((key) => ({
    team: key,
    workload: key,
    unit: key,
    functionId: key,
    usesModel: true,
  }));
  function scenario(target: number): Journey {
    const track = target <= 5 ? 'engineering' : 'business';
    return {
      assessment: 'current',
      track,
      target,
      members: structuredClone(members),
      portfolio: target === 7,
      windows: [
        { from: periods[0], to: periods[1] },
        { from: periods[1], to: periods[2] },
      ],
      link: {
        track: 'engineering',
        stage: 5,
        current: true,
        sameRubric: true,
        authorized: true,
        usedPath: true,
        periodMatches: true,
        pairs: members,
        ancestry: ['factory'],
      },
      proofs: requirements
        .filter((r) => r.stage <= target && (r.track === 'either' || r.track === track))
        .flatMap((r) =>
          members.flatMap((m) =>
            (r.code === 'S7.units' ? periods.slice(0, 2) : [m.workload]).flatMap((instance) =>
              r.components.map((component) => ({
                team: m.team,
                workload: m.workload,
                instance,
                code: r.code,
                component,
                source: `${m.team}:${instance}:${component}`,
              })),
            ),
          ),
        ),
    };
  }
  const factory = scenario(5),
    business = scenario(6),
    portfolio = scenario(7);
  return {
    missingFeedback: Number(
      evaluateJourney({
        ...factory,
        proofs: factory.proofs.filter((p) => p.code !== 'S5.feedback' || p.instance !== 'two'),
      }).firstUnmet === 'S5.feedback',
    ),
    sameFunction: Number(
      evaluateJourney({ ...business, members: members.map((m) => ({ ...m, functionId: 'one' })) })
        .firstUnmet === 'S6.functions',
    ),
    sameUnit: Number(
      evaluateJourney({ ...portfolio, members: members.map((m) => ({ ...m, unit: 'one' })) })
        .firstUnmet === 'S7.units',
    ),
    missingCreation: Number(evaluateJourney({ ...business, link: null }).firstUnmet === 'S5.loop'),
  };
}
export type Pair = NonNullable<Awaited<ReturnType<typeof seedRecords>>>['procurement'];
export type Log = Awaited<ReturnType<ReturnType<typeof recordFixture>['admit']>>;
export async function proofLog(
  write: Writer,
  admin: Issuer,
  pair: Pair,
  key: string,
  expiry: string | null = null,
  creationEvidenceId: string | null = null,
) {
  return recordFixture(write, admin).admit(randomUUID(), {
    ...reportFor(pair, key, `Verified operating log ${key}`),
    expiresAt: expiry,
    creationEvidenceId,
    dimensionLevels: [
      'once',
      'once',
      'once',
      'once',
      key === 'journey-1-0' ? 'inapplicable' : 'once',
      'absent',
      'unknown',
    ],
  });
}
export function assessmentFixture(
  pair: Pair,
  others: Pair[],
  track: Track,
  logs: Log[],
  target: number,
  ownerId: string,
): AssessmentInput {
  const members = [pair, ...others];
  const procurement = target === 2 && track === 'business';
  const cite = (log: Log) => ({
    revisionId: log.accepted.revision,
    generation: log.accepted.generation,
    locator: log.report.locator,
  });
  const findings: Finding[] = requirements
    .filter((r) => r.track === 'either' || r.track === track)
    .map((r) => {
      const passed =
        r.stage <= target &&
        !(procurement && ['S2.monitor', 'S2.recovery', 'S2.evals'].includes(r.code));
      const result = passed
        ? 'passed'
        : procurement && r.code === 'S2.evals'
          ? 'inapplicable'
          : 'unknown';
      const recovery = r.code === 'S2.recovery';
      return {
        code: r.code,
        result,
        ownerId,
        risk: 'medium',
        rationale:
          result === 'inapplicable'
            ? 'Verified deterministic non-model workload'
            : passed
              ? 'Verified exercise'
              : 'Exercise not demonstrated',
        action: recovery ? 'Exercise fallback' : `Revalidate ${r.code}`,
        acceptanceTest: recovery ? 'Reconcile a case and restore service' : `Demonstrate ${r.code}`,
        reviewTrigger: 'On material change',
        measureId: null,
        measurementGap: 'New baseline required',
        passages: passed
          ? members.flatMap((m, i) =>
              (r.code === 'S7.units' ? [0, 1] : [0]).map((j) => {
                const index = r.code === 'S7.units' ? 2 * i + j : i;
                return {
                  ...cite(logs[index]),
                  relation: 'supports' as const,
                  disposition: 'affirmed' as const,
                  explanation: `Witnessed ${r.code}`,
                  bindings: [
                    {
                      teamId: m.teamId,
                      workloadId: m.workloadId,
                      components: [...r.components],
                      instance:
                        r.code === 'S7.units'
                          ? periods[j]
                          : r.code === 'S6.improvement'
                            ? (logs[index].report.creationEvidenceId ?? 'unlinked')
                            : `cycle-${i}`,
                      windowFrom: r.code === 'S7.units' ? periods[j] : null,
                      windowTo: r.code === 'S7.units' ? periods[j + 1] : null,
                    },
                  ],
                };
              }),
            )
          : [],
      };
    });
  const dimensions: Dimension[] = Array.from('APGVCBL', (dimension) => {
    const basis =
      procurement && dimension === 'C'
        ? 'inapplicable'
        : dimension === 'L'
          ? 'unknown'
          : dimension === 'B'
            ? 'absent'
            : 'once';
    return {
      dimension,
      basis,
      score: basis === 'inapplicable' ? null : basis === 'once' ? 1 : 0,
      reason: basis === 'inapplicable' ? 'Verified non-agentic process' : `Reviewed ${dimension}`,
      proof: basis === 'unknown' ? null : cite(logs[0]),
    };
  });
  return {
    scopeId: pair.scopeId,
    scopeRevisionId: pair.scopeRevisionId,
    source: journeySource,
    rules: ruleDigest,
    rubricId,
    track,
    target,
    periodFrom: periods[0],
    periodTo: periods[2],
    dimensions,
    findings,
    creation: null,
  };
}

type MemberPair = Omit<Pair, 'scopeId' | 'scopeRevisionId'>;
export function scopeBody(pairs: MemberPair[], risk = 'medium') {
  return {
    type: 'scope',
    kind: pairs.length > 1 ? 'portfolio' : 'pair',
    risk,
    effectiveFrom: dates.start,
    members: pairs.map(({ teamId, teamRevisionId, workloadId, workloadRevisionId }) => ({
      teamId,
      teamRevisionId,
      workloadId,
      workloadRevisionId,
    })),
  };
}
export async function issueScope(write: Writer, admin: Issuer, pairs: MemberPair[], n: number) {
  const scopeId = id(4200 + n);
  const rev = await recordFixture(write, admin).commit(writeRecord, scopeId, scopeBody(pairs));
  return { ...pairs[0], scopeId, scopeRevisionId: rev.revision };
}
export async function reviewerEvidence(write: Writer, admin: Issuer, pair: Pair) {
  const target = randomUUID(),
    report = reportFor(pair, 'reviewer-entry', 'Submitted by the prospective reviewer.');
  const user = { ...admin, ...tenants[0].reviewer, access: 1 };
  const pending = await recordFixture(write, user).commit(ingestEvidence, target, report);
  const decision = {
    action: 'admit',
    contradicts: null,
    revisionId: pending.revision,
    scopeRevisionId: pair.scopeRevisionId,
    contentDigest: pending.digest,
    audience: report.audience,
    generation: pending.generation,
    reason: 'Intake only',
    basis: 'reviewed',
    conflictId: null,
    replacementRevisionId: null,
  };
  const accepted = await recordFixture(write, admin).commit(decideEvidence, target, decision);
  return { target, report, decision, accepted };
}

/** A separate operating pair so adversarial replacements leave the transfer witnesses intact. */
export async function mutablePair(write: Writer, admin: Issuer, owner: string) {
  const { commit } = recordFixture(write, admin);
  const teamId = id(4400),
    workloadId = id(4401),
    operator = randomUUID();
  const team = {
    type: 'team',
    name: 'Dispatch',
    functionId: id(4403),
    functionName: 'Dispatch',
    unitId: id(4404),
    unitName: 'Dispatch',
    accountableOwnerId: owner,
  };
  const teamRevisionId = (await commit(writeRecord, teamId, team)).revision;
  await commit(writeRecord, id(4405), {
    type: 'relationship',
    id: id(4405),
    revisionId: operator,
    partyRef: 'Lee',
    role: 'operator',
    teamId,
    responsibility: 'Dispatch and recover',
    validFrom: dates.start,
    validTo: null,
    designationEvidenceId: null,
  });
  const workload = {
    type: 'workload',
    name: 'Dispatch',
    purpose: 'Route',
    environment: 'production',
    operatingOwnerId: operator,
    architectureRevision: id(4406),
    risk: 'medium',
    usesModel: false,
  };
  const workloadRevisionId = (await commit(writeRecord, workloadId, workload)).revision;
  return {
    team,
    workload,
    member: {
      teamId,
      teamRevisionId,
      operator,
      workloadId,
      workloadRevisionId,
      workload: workloadRevisionId,
    },
  };
}

/** Isolated operator rehearsal. The offline journal and the application store
 * survive loss of the active session. No real order or deployment is changed. */
export function receivingDrill(
  track: 'business' | 'engineering',
  pair: { operator: string; workloadId: string },
  performerId: string,
  options: { assisted?: boolean; interrupt?: boolean; reconcile?: boolean; restore?: boolean } = {},
) {
  const journal = new Map<string, string>();
  const committed = new Map<string, string>();
  let online = true,
    version = 'stable',
    denied = 0,
    changes = 0,
    recovered = 0;
  function change(actor: string, key: string, value: string) {
    if (actor !== pair.operator) {
      denied++;
      return false;
    }
    const store = online ? committed : journal;
    if (store.has(key)) return store.get(key) === value;
    store.set(key, value);
    if (track === 'engineering' && online) version = value;
    changes++;
    return true;
  }
  if (change('unassigned', 'first', 'unauthorized') || committed.has('first')) return null;
  if (!change(performerId, 'first', track === 'business' ? 'approved' : 'release-1')) return null;
  const previous = version;
  if (track === 'engineering' && !change(performerId, 'second', 'release-2')) return null;
  if (options.interrupt !== false) online = false;
  if (online) return null;
  if (track === 'business' && !change(performerId, 'second', 'approved')) return null;
  if (options.assisted) return null;
  // Reopen against only the persisted receipt and fallback journal.
  if (options.restore !== false) {
    if (track === 'engineering') {
      if (version !== 'release-2' || committed.get('first') !== previous) return null;
      version = previous;
      recovered++;
    } else if (options.reconcile !== false) {
      for (const [key, value] of journal) {
        if (committed.has(key)) return null;
        committed.set(key, value);
        journal.delete(key);
        recovered++;
      }
    }
    online = true;
  }
  if (!online || version !== previous || journal.size || recovered !== 1 || committed.size !== 2)
    return null;
  // A late acknowledgement must neither repeat the effect nor overwrite it.
  const before = changes;
  if (
    !change(performerId, 'second', track === 'business' ? 'approved' : 'release-2') ||
    change(performerId, 'second', 'different') ||
    changes !== before ||
    version !== previous
  )
    return null;
  return {
    workloadId: pair.workloadId,
    performerId,
    denied,
    changes,
    recovered,
    duplicates: changes - before,
  };
}
