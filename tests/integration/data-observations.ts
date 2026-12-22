import type { Client } from 'pg';
import type { AssessmentState, RecordsState, ReviewState } from './data-proof.ts';
import { requireCondition as ensure } from './run.ts';

/** Reopen the four synthetic customer records in one verifier snapshot. Only counts leave SQL. */
export async function recordsState(client: Client): Promise<RecordsState> {
  const { rows } = await client.query<RecordsState>(
    `
    WITH accounts AS (
      SELECT workspace_id, id AS customer_id, head_revision_id,
        (workspace_id=$1 AND id=$2) AS alder
      FROM customer_data.customer
      WHERE current_user='turas_verifier' AND run_id=customer_data.current_run()
        AND (workspace_id,id) IN (($1,$2),($1,$3),($4,$2),($4,$5))
    ), profiles AS (
      SELECT a.alder,p.*,r.party_ref AS owner,a.head_revision_id=p.id AS latest
      FROM accounts a JOIN customer_data.customer_profile_revision p USING(workspace_id,customer_id)
      JOIN customer_data.relationship_revision r ON (r.workspace_id,r.customer_id,r.id)=
        (p.workspace_id,p.customer_id,p.strategic_owner_id)
      WHERE r.role='strategic-owner' AND r.valid_from<=p.effective_from
        AND (r.valid_to IS NULL OR p.effective_from<r.valid_to)
    ), pairs AS (
      SELECT a.alder,m.workspace_id,m.customer_id,m.scope_revision_id,s.parent_id AS scope_id,
        m.workload_revision_id,t.accountable_owner_id,w.name,r.id AS operator_id,r.party_ref
      FROM accounts a JOIN customer_data.scope_member m USING(workspace_id,customer_id)
      JOIN customer_data.capability_scope_revision s ON (s.workspace_id,s.customer_id,s.id)=
        (m.workspace_id,m.customer_id,m.scope_revision_id)
      JOIN customer_data.team_revision t ON (t.workspace_id,t.customer_id,t.parent_id,t.id)=
        (m.workspace_id,m.customer_id,m.team_id,m.team_revision_id)
      JOIN customer_data.workload_revision w ON (w.workspace_id,w.customer_id,w.parent_id,w.id)=
        (m.workspace_id,m.customer_id,m.workload_id,m.workload_revision_id)
      JOIN customer_data.relationship_revision r ON (r.workspace_id,r.customer_id,r.id,r.team_id)=
        (w.workspace_id,w.customer_id,w.operating_owner_id,m.team_id)
      WHERE s.kind='pair' AND t.name=w.name AND r.role='operator'
        AND r.valid_from<=s.effective_from AND (r.valid_to IS NULL OR s.effective_from<r.valid_to)
    ), reports AS (
      SELECT a.alder,e.external_key,e.origin,e.head_revision_id,r.*
      FROM accounts a JOIN customer_data.evidence e USING(workspace_id,customer_id)
      JOIN customer_data.evidence_revision r ON (r.workspace_id,r.customer_id,r.parent_id,r.scope_id)=
        (e.workspace_id,e.customer_id,e.id,e.scope_id)
      WHERE e.record_type='log'
    ), local_logs AS (
      SELECT r.* FROM reports r JOIN pairs p USING(workspace_id,customer_id,scope_revision_id,scope_id)
      WHERE r.origin='local-'||r.customer_id::text AND r.external_key='approval-log'
        AND r.external_revision='1' AND r.id=r.head_revision_id AND r.observer_id=p.operator_id
        AND p.name='Procurement' AND p.party_ref='Rin' AND r.excerpt='Reviewer time: twenty minutes.'
    ), observations AS (
      SELECT o.*,h.head_revision_id=o.id AS latest FROM pairs p
      JOIN customer_data.customer_observation_revision o USING(workspace_id,customer_id,scope_revision_id)
      JOIN customer_data.customer_observation h ON (h.workspace_id,h.customer_id,h.id)=
        (o.workspace_id,o.customer_id,o.parent_id)
      WHERE p.alder AND p.name='Procurement' AND p.party_ref='Rin' AND o.owner_id=p.operator_id
    ), transfers AS (
      SELECT h.*,p.name,p.party_ref FROM pairs p
      JOIN customer_data.handoff_revision h USING(workspace_id,customer_id,scope_revision_id)
      JOIN customer_data.relationship_revision l ON (l.workspace_id,l.customer_id,l.id)=
        (h.workspace_id,h.customer_id,h.delivery_lead_id)
      WHERE p.alder AND h.operator_id=p.operator_id AND h.accepted_by=p.operator_id
        AND h.delivery_state='complete' AND h.accepted_at='2026-02-02T12:00:00Z'
        AND l.party_ref='Em' AND l.role='delivery-lead'
    ), products AS (
      SELECT x.* FROM pairs p JOIN customer_data.workload_product_revision x
        USING(workspace_id,customer_id,workload_revision_id)
      WHERE p.alder AND p.name='Procurement' AND x.observed_from='2026-01-01T00:00:00Z'
        AND (x.kind<>'entitlement' OR x.entitlement_state='active')
    ), answers AS (
      SELECT q.* FROM pairs p JOIN customer_data.readiness_answer_revision q
        USING(workspace_id,customer_id,scope_revision_id)
      WHERE p.alder AND p.name='Procurement' AND q.question_key='fallback'
        AND q.question_version=1 AND q.original_question='Who runs fallback?'
    ), points AS (
      SELECT m.scope_revision_id,m.population,m.definition,b.* FROM pairs p
      JOIN customer_data.measure_revision m USING(workspace_id,customer_id,scope_revision_id)
      JOIN customer_data.measure_point b ON (b.workspace_id,b.customer_id,b.measure_revision_id,b.unit)=
        (m.workspace_id,m.customer_id,m.id,m.unit)
      WHERE p.alder AND p.name='Procurement' AND m.outcome='Faster approvals'
    ), competing AS (
      SELECT r.* FROM reports r JOIN pairs p USING(workspace_id,customer_id,scope_id,scope_revision_id)
      WHERE r.alder AND p.name='Procurement' AND r.origin='customer-v1'
        AND r.external_key='competing' AND r.external_revision='1'
    ), conflicts AS (
      SELECT c.* FROM competing r JOIN customer_data.source_conflict c
        ON (c.workspace_id,c.customer_id,c.evidence_id,c.original_revision_id)=
          (r.workspace_id,r.customer_id,r.parent_id,r.id)
    ), opening AS (
      -- Resolution emits the same event type. Count only the competing import, relative
      -- to the admitted original, not the final parent generation after replacement.
      SELECT f.*,s.generation AS admitted FROM conflicts c
      JOIN customer_data.record_effect f ON (f.workspace_id,f.customer_id,f.parent_id,f.revision_id,f.conflict_id)=
        (c.workspace_id,c.customer_id,c.evidence_id,c.original_revision_id,c.id)
      JOIN customer_data.operation o ON (o.workspace_id,o.customer_id,o.id)=
        (f.workspace_id,f.customer_id,f.operation_id)
      JOIN customer_data.evidence_state s ON (s.workspace_id,s.customer_id,s.revision_id)=
        (c.workspace_id,c.customer_id,c.original_revision_id)
      WHERE o.action='ingestEvidence' AND o.status='committed' AND s.state='admitted'
    ), commands AS (
      SELECT a.alder,o.* FROM accounts a JOIN customer_data.operation o USING(workspace_id,customer_id)
      WHERE o.target_kind<>'assignment'
    ), duplicates AS (
      SELECT o.* FROM commands o JOIN competing r ON (r.workspace_id,r.customer_id,r.parent_id,r.id)=
        (o.workspace_id,o.customer_id,o.target_id,o.existing_result_id)
      WHERE o.action='ingestEvidence' AND o.status='duplicate'
    )
    SELECT
      (SELECT count(*)::int FROM profiles prev JOIN profiles cur
        ON (cur.workspace_id,cur.customer_id,cur.predecessor_id)=(prev.workspace_id,prev.customer_id,prev.id)
        WHERE prev.alder AND prev.owner='Ari' AND cur.owner='Jo' AND cur.latest
          AND prev.effective_from='2026-01-01T00:00:00Z' AND cur.effective_from='2026-03-01T12:00:00Z'
          AND (SELECT count(DISTINCT name) FROM pairs WHERE alder AND name IN ('Procurement','Engineering')
            AND accountable_owner_id=prev.strategic_owner_id)=2) AS "frozenOwners",
      (SELECT count(*)::int FROM observations prev JOIN observations cur
        ON (cur.workspace_id,cur.customer_id,cur.predecessor_id)=(prev.workspace_id,prev.customer_id,prev.id)
        WHERE prev.kind='decision' AND prev.text='Scale' AND prev.original_rule='Legacy pipeline rule'
          AND cur.latest AND cur.text='Fallback remains unverified' AND cur.original_rule='Exercise required'
          AND prev.observed_at<cur.observed_at) AS "originalRule",
      (SELECT count(*)::int FROM transfers h JOIN reports r ON (r.workspace_id,r.customer_id,r.scope_revision_id,r.id,r.locator)=
        (h.workspace_id,h.customer_id,h.scope_revision_id,h.evidence_revision_id,h.locator)
        WHERE h.name='Engineering' AND h.party_ref='Kai' AND h.delivery_mode='customer-led'
          AND h.exercise_kind='recovery' AND h.performer_id=h.operator_id AND h.result='passed'
          AND NOT h.fde_intervention AND h.exercised_at=h.accepted_at AND r.observed_at=h.exercised_at
          AND (r.exercise_kind,r.exercise_performer_id,r.exercise_test,r.exercise_result)=(h.exercise_kind,h.performer_id,h.acceptance_test,h.result)
          AND EXISTS (SELECT FROM customer_data.customer_observation_revision o WHERE
            (o.workspace_id,o.customer_id,o.scope_revision_id,o.recovery_evidence_id,o.recovery_locator,o.exercised_at,o.proof_needed)=
            (h.workspace_id,h.customer_id,h.scope_revision_id,r.id,r.locator,r.observed_at,h.acceptance_test)
            AND o.status='recovery-closed' AND o.recovery_result='passed')
          AND r.external_key='rollback' AND r.excerpt='Engineering rollback passed independently.') AS "datedHandoff",
      (SELECT count(*)::int FROM observations o JOIN transfers h USING(workspace_id,customer_id,scope_revision_id)
        WHERE o.latest AND o.kind='commitment' AND o.status='recovery-open' AND o.owner_id=h.operator_id
          AND o.text='Zero delivery hours remaining' AND o.customer_impact='Approvals stall during an outage'
          AND o.proof_needed='Manual fallback, reconciliation and restoration' AND o.proof_needed=h.acceptance_test
          AND h.exercise_kind IS NULL AND h.accepted_at=o.observed_at AND h.next_review_at=o.due_at
          AND EXISTS (SELECT FROM transfers f WHERE (f.workspace_id,f.customer_id,f.scope_revision_id)=
            (o.workspace_id,o.customer_id,o.scope_revision_id) AND f.result='failed' AND f.fde_intervention)) AS "openRecoveryReferences",
      (SELECT count(DISTINCT delivery_mode)::int FROM transfers) AS "deliveryModes",
      (SELECT count(DISTINCT footprint)::int FROM profiles WHERE latest) AS footprints,
      (SELECT count(DISTINCT kind)::int FROM products) AS "productKinds",
      (SELECT bool_and(reported_name='  Approvals+  ')::int FROM products) AS "reportedSpelling",
      (SELECT bool_and(reported_version IS NULL AND vendor IS NULL AND product_id IS NULL)::int FROM products) AS "unknownVersion",
      (SELECT count(*)::int FROM answers a JOIN local_logs l ON (l.workspace_id,l.customer_id,l.scope_revision_id,l.id,l.locator)=
        (a.workspace_id,a.customer_id,a.scope_revision_id,a.evidence_revision_id,a.locator)
        WHERE a.original_answer=E'  We can.\\nExcept on weekends.  ' AND a.interpretation='Partial coverage'
          AND a.answered_at=l.observed_at) AS "verbatimAnswer",
      (SELECT count(*)::int FROM answers WHERE original_answer IS NULL AND answered_at IS NULL
        AND interpretation IS NULL AND evidence_revision_id IS NULL) AS unanswered,
      (SELECT count(*)::int FROM points WHERE kind='observed' AND population='Exceptions'
        AND value=0 AND missing_reason IS NULL AND evidence_revision_id IS NOT NULL) AS "measuredZero",
      (SELECT count(*)::int FROM points WHERE kind='baseline' AND population='Exceptions'
        AND value IS NULL AND missing_reason='No baseline') AS "missingBaseline",
      (SELECT count(*)::int FROM points b JOIN points o USING(workspace_id,customer_id,measure_revision_id)
        WHERE b.kind='baseline' AND o.kind='observed' AND b.population='Exceptions'
          AND b.period_to-b.period_from<>o.period_to-o.period_from) AS "incomparableWindows",
      (SELECT count(*)::int FROM points d JOIN points h USING(workspace_id,customer_id,scope_revision_id,definition,population,kind,period_from,period_to)
        WHERE d.kind='observed' AND d.unit='days' AND h.unit='hours' AND d.value=1 AND h.value=24) AS "incomparableUnits",
      (SELECT count(*)::int FROM points b JOIN points x USING(workspace_id,customer_id,scope_revision_id,definition,unit,kind,period_from,period_to)
        WHERE b.kind='baseline' AND b.population='All completed requests' AND x.population='Exceptions') AS "incomparablePopulations",
      (SELECT count(*)::int FROM customer_data.evidence_link l
        JOIN reports c ON (c.workspace_id,c.customer_id,c.id)=(l.workspace_id,l.customer_id,l.record_revision_id)
        JOIN reports s ON (s.workspace_id,s.customer_id,s.id,s.locator)=(l.workspace_id,l.customer_id,l.evidence_revision_id,l.locator)
        WHERE c.alder AND l.relation='contradicts' AND s.scope_revision_id=c.scope_revision_id
          AND s.external_key='operator-report' AND s.excerpt='Manual route available.'
          AND c.external_key='control-report' AND c.excerpt='Manual route did not reconcile.') AS "opposingPassages",
      (SELECT (count(DISTINCT (workspace_id,customer_id))=4 AND count(DISTINCT id)=4)::int FROM local_logs) AS "localKeysIsolated",
      (SELECT count(*)::int FROM competing r JOIN conflicts c ON (c.workspace_id,c.customer_id,c.original_revision_id)=
          (r.workspace_id,r.customer_id,r.id)
        JOIN reports n ON (n.workspace_id,n.customer_id,n.parent_id,n.predecessor_id,n.id)=
          (r.workspace_id,r.customer_id,r.parent_id,r.id,c.replacement_revision_id)
        JOIN customer_data.evidence_state a ON (a.workspace_id,a.customer_id,a.revision_id)=(n.workspace_id,n.customer_id,n.id)
        WHERE r.excerpt='Initial routing report.' AND r.number=1 AND c.state='resolved'
          AND n.external_revision='2' AND n.excerpt='Replacement routing report.'
          AND n.id=r.head_revision_id AND a.state='admitted'
          AND r.content_digest<>c.competing_digest AND c.disposition IS NOT NULL) AS "originalPreserved",
      (SELECT count(*)::int FROM conflicts) AS conflicts,
      (SELECT sum(generation-admitted)::int FROM opening) AS "generationAdvances",
      (SELECT count(*)::int FROM opening f JOIN customer_data.receipt r USING(workspace_id,customer_id,operation_id)
        WHERE r.effect_id=f.parent_id AND r.result_revision_id=f.revision_id) AS "conflictReceipts",
      (SELECT count(*)::int FROM opening f JOIN customer_data.audit_event a USING(workspace_id,operation_id)
        WHERE a.opaque_subject=f.parent_id AND a.action='ingestEvidence' AND a.decision='success') AS "conflictAudits",
      (SELECT count(*)::int FROM opening f JOIN customer_data.outbox e USING(workspace_id,customer_id,operation_id)
        WHERE e.aggregate_id=f.parent_id AND e.aggregate_revision=f.generation AND e.event_type='evidence.conflicted') AS "conflictEvents",
      (SELECT count(*)::int FROM duplicates d
        LEFT JOIN customer_data.record_effect f ON (f.workspace_id,f.customer_id,f.operation_id)=(d.workspace_id,d.customer_id,d.id)
        LEFT JOIN customer_data.receipt r ON (r.workspace_id,r.customer_id,r.operation_id)=(d.workspace_id,d.customer_id,d.id)
        LEFT JOIN customer_data.audit_event a ON (a.workspace_id,a.operation_id)=(d.workspace_id,d.id)
        LEFT JOIN customer_data.outbox e ON (e.workspace_id,e.customer_id,e.operation_id)=(d.workspace_id,d.customer_id,d.id)
        WHERE num_nonnulls(f.id,r.id,a.id,e.id)>0) AS "duplicateEffects",
      (SELECT count(*)::int FROM (
        SELECT FROM commands o LEFT JOIN customer_data.outbox e ON (e.workspace_id,e.customer_id,e.operation_id)=
          (o.workspace_id,o.customer_id,o.id)
        WHERE o.status='committed' AND (e.id IS NULL OR 2<>(
          SELECT count(DISTINCT d.recipient) FROM customer_data.delivery d
          JOIN customer_data.consumer_receipt r USING(workspace_id,customer_id,event_id,recipient)
          LEFT JOIN customer_data.refresh_marker m USING(workspace_id,customer_id,event_id,recipient)
          WHERE (d.workspace_id,d.customer_id,d.event_id)=(e.workspace_id,e.customer_id,e.id)
            AND (d.state,r.outcome) IN (('done','applied'),('suppressed','suppressed'))
            AND r.effect_ref IS NOT DISTINCT FROM m.id))
        UNION ALL SELECT FROM conflicts c LEFT JOIN customer_data.conflict_candidate k
          ON (k.workspace_id,k.customer_id,k.id,k.content_digest)=(c.workspace_id,c.customer_id,c.candidate_ref,c.competing_digest)
          WHERE k.id IS NULL OR (convert_from(k.original_bytes,'UTF8')::jsonb->>'excerpt')
            IS DISTINCT FROM 'Changed routing report.'
        UNION ALL SELECT FROM points b LEFT JOIN local_logs l ON (l.workspace_id,l.customer_id,l.scope_revision_id,l.id,l.locator)=
          (b.workspace_id,b.customer_id,b.scope_revision_id,b.evidence_revision_id,b.locator)
          WHERE b.value IS NOT NULL AND l.id IS NULL
        -- Both the original duplicate and the competing-digest replay consume distinct keys.
        UNION ALL SELECT WHERE (SELECT count(DISTINCT input_digest) FROM duplicates)<>2
      ) broken) AS "brokenReferences",
      (SELECT count(*)::int FROM (
        SELECT FROM reports r LEFT JOIN pairs p USING(workspace_id,customer_id,scope_id,scope_revision_id)
          WHERE r.external_key IN ('competing','operator-report','control-report','rollback','approval-log') AND
            (p.operator_id IS DISTINCT FROM r.observer_id OR
             (r.external_key<>'approval-log' AND NOT r.alder) OR
             p.name IS DISTINCT FROM CASE WHEN r.external_key='rollback' THEN 'Engineering' ELSE 'Procurement' END)
        -- Later fallback drafts share the original Procurement pair. Keep them in
        -- the all-command settlement and link checks, but never in the DATA03 race.
        UNION ALL SELECT FROM reports r LEFT JOIN pairs p USING(workspace_id,customer_id,scope_id,scope_revision_id)
          WHERE r.external_key LIKE 'fallback-%' AND (NOT r.alder OR p.name IS DISTINCT FROM 'Procurement')
        UNION ALL SELECT FROM customer_data.evidence_link l
          JOIN reports c ON (c.workspace_id,c.customer_id,c.id)=(l.workspace_id,l.customer_id,l.record_revision_id)
          LEFT JOIN reports s ON (s.workspace_id,s.customer_id,s.id)=(l.workspace_id,l.customer_id,l.evidence_revision_id)
          WHERE s.scope_revision_id IS DISTINCT FROM c.scope_revision_id
        UNION ALL SELECT FROM commands o WHERE NOT o.alder AND o.action='ingestEvidence' AND NOT EXISTS (
          SELECT FROM local_logs l WHERE (l.workspace_id,l.customer_id,l.parent_id)=(o.workspace_id,o.customer_id,o.target_id))
      ) leaked) AS "crossScopeRows"`,
    [
      '00000000-0000-4000-8000-000000000100',
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000120',
      '00000000-0000-4000-8000-000000000200',
      '00000000-0000-4000-8000-000000000220',
    ],
  );
  ensure(rows.length === 1 && Object.values(rows[0]).every(Number.isSafeInteger));
  return rows[0];
}

// Independent revision-1 catalog in journey order. Never derive the verifier's
// expected codes, identities or digests from the issuer or its fixture builder.
const stages = [
  'owner approval checks use benefit',
  'controls denial failure evals monitor recovery',
  'path independent support',
  'changes fault authority comparison',
  'loop feedback recovery',
  'functions outcomes controls reconcile fallback improvement',
  'units onboard emergency loop portfolio',
];
const fixtureId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const reviewKeys = Array.from({ length: 7 }, (_, index) => fixtureId(9001 + index));

// Both snapshots recognize only keyed, committed successors of the original
// Procurement decision. No blanket exemption for post-issue rows or commands.
const reviewedRevisions = `
  reviewed AS (
    SELECT k.n,o.id AS operation_id,o.workspace_id,o.customer_id,o.target_id,r.id AS revision_id,
      r.number,r.predecessor_id,d.id AS decision_id
    FROM expected_keys k JOIN customer_data.operation o ON (o.workspace_id,o.customer_id,o.target_id,o.key)=
      ($1,$2,k.assessment_id,k.key)
    JOIN customer_data.review_decision d ON (d.workspace_id,d.customer_id,d.operation_id)=(o.workspace_id,o.customer_id,o.id)
    JOIN customer_data.assessment_revision r ON (r.workspace_id,r.customer_id,r.parent_id,r.id,r.predecessor_id,r.content_digest)=
      (o.workspace_id,o.customer_id,o.target_id,d.resulting_assessment_revision_id,d.assessment_revision_id,o.input_digest)
    JOIN customer_data.record_effect f ON (f.workspace_id,f.customer_id,f.operation_id,f.parent_id,f.revision_id,f.generation)=
      (o.workspace_id,o.customer_id,o.id,o.target_id,r.id,r.number)
    WHERE current_user='turas_verifier' AND o.run_id=customer_data.current_run()
      AND o.action='reviewRequirement' AND o.status='committed' AND d.requirement_code='S2.recovery'
      AND r.number BETWEEN 2 AND 8 AND r.status='approved' AND r.reviewer_id=d.reviewer_id AND r.decided_at=d.decided_at
  )`;

/** Verify the original DATA04 decisions in one run-scoped snapshot, even after proof lapses. */
export async function assessmentState(client: Client): Promise<AssessmentState> {
  const { rows } = await client.query<AssessmentState>(
    `
    WITH controls(n,target,stage,blocker) AS (
      VALUES (1,2,1,'S2.monitor'), (2,5,5,NULL), (3,7,7,NULL),
        (11,2,2,'S3.path'), (12,3,3,'S4.changes'), (13,4,4,'S5.loop'), (14,6,6,'S7.units'),
        (15,1,NULL,'S1.use'), (16,2,1,'S2.denial'), (17,3,2,'S3.independent'),
        (18,4,3,'S4.fault'), (19,5,4,'S5.feedback'), (20,6,3,'S6.reconcile'),
        (21,7,6,'S7.portfolio'), (22,1,NULL,'S1.owner')
      UNION ALL SELECT generate_series(4,10),1,1,'S2.controls'
    ), expected AS (
      SELECT c.workspace_id,c.id AS customer_id,x.*,m.target,m.stage,m.blocker,
        n IN (2,3) OR n>=11 AS portfolio,
        CASE WHEN n IN (1,3,14,20,21) THEN 'business' ELSE 'engineering' END AS lane
      FROM customer_data.customer c
      CROSS JOIN unnest($6::uuid[],$7::uuid[]) WITH ORDINALITY AS x(parent_id,scope_id,n)
      JOIN controls m USING(n)
      WHERE current_user='turas_verifier' AND c.run_id=customer_data.current_run()
        AND (c.workspace_id,c.id)=($1,$2)
    ), pin AS (
      SELECT * FROM customer_data.rubric WHERE run_id=customer_data.current_run()
        AND (workspace_id,id,version)=($1,$3,1) AND effective_from='2026-12-17T00:00:00Z'
        AND effective_to IS NULL
    ), catalog AS (
      SELECT q.*,row_number() OVER (PARTITION BY q.stage ORDER BY q.ordinal) AS rank
      FROM pin p JOIN customer_data.requirement q ON (q.workspace_id,q.rubric_id)=(p.workspace_id,p.id)
    ), expected_keys AS (
      SELECT k.*,($6::uuid[])[1] AS assessment_id FROM unnest($15::uuid[]) WITH ORDINALITY k(key,n)
    ), ${reviewedRevisions}, decisions AS (
      SELECT x.n,x.stage,x.target,x.blocker,x.portfolio,r.*,r.number AS generation
      FROM expected x JOIN customer_data.assessment a ON (a.workspace_id,a.customer_id,a.id,a.scope_id,a.track,a.rubric_id)=
        (x.workspace_id,x.customer_id,x.parent_id,x.scope_id,x.lane,$3)
      JOIN customer_data.assessment_revision r ON (r.workspace_id,r.customer_id,r.parent_id)=
        (a.workspace_id,a.customer_id,a.id)
      WHERE a.generation=a.stream_position AND a.created_by=$4 AND r.author_id=$4
        AND ((a.generation=1 AND a.head_revision_id=r.id) OR (x.n=1 AND a.generation=8
          AND (SELECT count(DISTINCT number) FROM reviewed)=7 AND EXISTS (
            SELECT FROM reviewed WHERE number=8 AND revision_id=a.head_revision_id)))
        AND r.reviewer_id=$4 AND r.status='approved' AND r.number=1 AND r.predecessor_id IS NULL
    ), members AS (
      SELECT r.n,r.portfolio,m.*,t.number AS team_number,w.number AS workload_number
      FROM decisions r JOIN customer_data.capability_scope_revision s ON
        (s.workspace_id,s.customer_id,s.parent_id,s.id)=(r.workspace_id,r.customer_id,r.scope_id,r.scope_revision_id)
      JOIN customer_data.scope_member m ON (m.workspace_id,m.customer_id,m.scope_revision_id)=(s.workspace_id,s.customer_id,s.id)
      JOIN customer_data.team_revision t ON (t.workspace_id,t.customer_id,t.parent_id,t.id)=
        (m.workspace_id,m.customer_id,m.team_id,m.team_revision_id)
      JOIN customer_data.workload_revision w ON (w.workspace_id,w.customer_id,w.parent_id,w.id)=
        (m.workspace_id,m.customer_id,m.workload_id,m.workload_revision_id)
      WHERE s.number=1 AND s.kind=CASE WHEN r.portfolio THEN 'portfolio' ELSE 'pair' END
        AND s.member_count=CASE WHEN r.portfolio THEN 2 ELSE 1 END
    ), findings AS (
      -- Start from the expected codes so a missing finding or a null grant cannot disappear.
      SELECT r.n,r.portfolio,r.decided_at,q.stable_code,q.stage,q.components,f.*,g.id AS matched_grant,
        CASE WHEN r.n=22 OR (r.n BETWEEN 15 AND 21 AND q.stable_code=r.blocker) THEN 'unknown'
          WHEN r.n=1 AND q.stable_code='S2.evals' THEN 'inapplicable'
          WHEN r.n=1 AND q.stable_code IN ('S2.monitor','S2.recovery') THEN 'unknown'
          WHEN q.stage<=r.target THEN 'passed' ELSE 'unknown' END AS expected_result
      FROM decisions r JOIN catalog q ON (q.workspace_id,q.rubric_id)=(r.workspace_id,r.rubric_id)
        AND q.track_rule IN ('either',r.track)
      LEFT JOIN customer_data.finding f ON (f.workspace_id,f.customer_id,f.assessment_revision_id,f.requirement_code)=
        (r.workspace_id,r.customer_id,r.id,q.stable_code)
      LEFT JOIN customer_data.review_grant g ON
        (g.workspace_id,g.customer_id,g.id,g.membership_id,g.scope_id,g.rubric_id,g.requirement_code,g.grantor_id)=
        (r.workspace_id,r.customer_id,f.review_grant_id,r.reviewer_id,r.scope_id,r.rubric_id,q.stable_code,$5)
        AND f.reviewer_id=r.reviewer_id AND f.reviewed_at=r.decided_at
        AND g.valid_from<=r.decided_at AND r.decided_at<g.valid_to
        AND (g.revoked_at IS NULL OR r.decided_at<g.revoked_at)
    ), scores AS (
      SELECT r.n,r.decided_at,d.* FROM decisions r JOIN customer_data.dimension_score d ON
        (d.workspace_id,d.customer_id,d.assessment_revision_id,d.scope_revision_id)=
        (r.workspace_id,r.customer_id,r.id,r.scope_revision_id)
    ), admitted AS (
      -- A later withdrawal, replacement or conflict must not rewrite what was admitted at issue.
      SELECT r.workspace_id,r.customer_id,r.scope_revision_id,e.id,e.locator,s.generation,e.author_id,
        h.external_key,e.creation_evidence_id,e.dimension_levels
      FROM decisions r JOIN customer_data.evidence_revision e ON
        (e.workspace_id,e.customer_id,e.scope_id,e.scope_revision_id)=(r.workspace_id,r.customer_id,r.scope_id,r.scope_revision_id)
      JOIN customer_data.evidence h ON (h.workspace_id,h.customer_id,h.id)=(e.workspace_id,e.customer_id,e.parent_id)
        AND e.external_revision='1' AND h.origin='customer-v1' AND h.record_type='log'
        AND e.excerpt='Verified operating log '||h.external_key
      JOIN customer_data.evidence_state s ON (s.workspace_id,s.customer_id,s.evidence_id,s.revision_id)=
        (e.workspace_id,e.customer_id,e.parent_id,e.id)
      WHERE s.state='admitted' AND s.effective_at<=r.decided_at AND e.verified_at<=r.decided_at
        AND (e.expires_at IS NULL OR r.decided_at<e.expires_at)
    ), passages AS (
      SELECT f.n,f.portfolio,f.stable_code,f.components,p.*,e.author_id,e.external_key,e.creation_evidence_id
      FROM findings f JOIN customer_data.finding_evidence p ON (p.workspace_id,p.customer_id,p.finding_id)=
        (f.workspace_id,f.customer_id,f.id)
      LEFT JOIN admitted e ON (e.workspace_id,e.customer_id,e.scope_revision_id,e.id,e.locator,e.generation)=
        (p.workspace_id,p.customer_id,p.scope_revision_id,p.evidence_revision_id,p.locator,p.generation)
    ), links AS (
      -- The originating evidence must be used for BOTH creation steps on this
      -- exact member of the linked engineering revision, not merely in its scope.
      SELECT f.n,d.workspace_id,d.customer_id,d.id,f.id AS finding_id
      FROM findings f JOIN customer_data.assessment_dependency d ON
        (d.workspace_id,d.customer_id,d.finding_id)=(f.workspace_id,f.customer_id,f.id)
      JOIN decisions r ON (r.workspace_id,r.customer_id,r.id,r.scope_revision_id,r.generation,r.rubric_id)=
        (d.workspace_id,d.customer_id,d.prerequisite_assessment_revision_id,d.prerequisite_scope_revision_id,d.generation,d.rubric_id)
      WHERE f.n IN (3,14,20,21) AND f.stable_code='S6.improvement' AND r.n=2 AND r.verified_stage=5 AND d.required_stage=5
        AND 2=(SELECT count(*) FROM customer_data.dependency_member m WHERE
          (m.workspace_id,m.customer_id,m.dependency_id)=(d.workspace_id,d.customer_id,d.id))
    ), traces AS (
      SELECT l.n,p.id,b.team_id,b.workload_id
      FROM links l JOIN passages p ON (p.workspace_id,p.customer_id,p.finding_id)=(l.workspace_id,l.customer_id,l.finding_id)
      JOIN customer_data.finding_component b ON (b.workspace_id,b.customer_id,b.passage_id)=(p.workspace_id,p.customer_id,p.id)
      JOIN customer_data.dependency_member m ON (m.workspace_id,m.customer_id,m.dependency_id,m.team_id,m.workload_id)=
        (l.workspace_id,l.customer_id,l.id,b.team_id,b.workload_id)
      WHERE b.instance=p.creation_evidence_id::text AND 2=(
        SELECT count(DISTINCT origin.stable_code) FROM passages origin
        JOIN customer_data.finding_component step ON (step.workspace_id,step.customer_id,step.passage_id)=
          (origin.workspace_id,origin.customer_id,origin.id)
        WHERE origin.n=2 AND origin.stable_code IN ('S5.loop','S5.feedback')
          AND (origin.workspace_id,origin.customer_id,origin.evidence_revision_id,step.team_id,step.workload_id)=
            (p.workspace_id,p.customer_id,p.creation_evidence_id,b.team_id,b.workload_id))
      GROUP BY l.n,p.id,b.team_id,b.workload_id,p.components
      HAVING count(*)=cardinality(p.components)
    ), issued AS (
      SELECT r.n,r.workspace_id,r.customer_id,r.parent_id,r.id AS revision_id,o.id AS operation_id,
        b.id AS receipt,a.id AS audit,e.id AS event
      FROM decisions r JOIN customer_data.operation o ON
        (o.workspace_id,o.customer_id,o.target_id,o.actor_id,o.input_digest)=
        (r.workspace_id,r.customer_id,r.parent_id,r.reviewer_id,r.content_digest)
      JOIN customer_data.record_effect f ON (f.workspace_id,f.customer_id,f.operation_id,f.parent_id,f.revision_id,f.generation)=
        (r.workspace_id,r.customer_id,o.id,r.parent_id,r.id,1)
      JOIN customer_data.receipt b ON (b.workspace_id,b.customer_id,b.operation_id,b.id,b.effect_id,b.result_revision_id)=
        (r.workspace_id,r.customer_id,o.id,o.receipt_id,r.parent_id,r.id)
      JOIN customer_data.audit_event a ON (a.workspace_id,a.operation_id,a.opaque_subject,a.actor_id,a.correlation_id,a.policy_revision)=
        (r.workspace_id,o.id,r.parent_id,r.reviewer_id,o.correlation_id,o.policy_revision)
      JOIN customer_data.outbox e ON (e.workspace_id,e.customer_id,e.operation_id,e.aggregate_id,e.aggregate_revision,e.position)=
        (r.workspace_id,r.customer_id,o.id,r.parent_id,1,1)
      WHERE o.action='issueAssessment' AND o.expected_revision_id IS NULL AND o.status='committed'
        AND f.record_type='assessment' AND b.result_kind='assessment' AND a.decision='success'
        AND a.reason_code='accepted' AND e.event_type='assessment.issued'
        AND 2=(SELECT count(*) FROM customer_data.delivery d JOIN customer_data.dispatch_binding u
          USING(workspace_id,customer_id,event_id,recipient)
          WHERE (d.workspace_id,d.customer_id,d.event_id)=(e.workspace_id,e.customer_id,e.id)
            AND u.expires_at>r.decided_at+interval '30 seconds'
            AND u.expires_at<=(SELECT min(g.valid_to) FROM findings z JOIN customer_data.review_grant g
                ON (g.workspace_id,g.customer_id,g.id)=(z.workspace_id,z.customer_id,z.review_grant_id)
                WHERE (z.workspace_id,z.customer_id,z.assessment_revision_id)=(r.workspace_id,r.customer_id,r.id))
            AND (u.membership_id,u.action,u.revision_id,u.generation,u.content_digest)=
              (r.reviewer_id,o.action,r.id,1,o.input_digest))
    ), accounted AS (
      SELECT n,workspace_id,customer_id,operation_id,revision_id FROM issued
      UNION ALL SELECT 1,workspace_id,customer_id,operation_id,revision_id FROM reviewed
    ), unexpected AS (
      -- Denied and stale keys roll back. Check the complement of all complete
      -- issue and review commits, not just rows reachable from a head.
      -- Composite foreign keys tie every child and effect to its scoped parent.
      SELECT FROM customer_data.operation o WHERE o.run_id=customer_data.current_run()
        AND o.target_kind='assessment' AND NOT EXISTS (SELECT FROM accounted i WHERE
          (i.workspace_id,i.customer_id,i.operation_id)=(o.workspace_id,o.customer_id,o.id))
      UNION ALL SELECT FROM customer_data.assessment a WHERE a.run_id=customer_data.current_run()
        AND NOT EXISTS (SELECT FROM issued i WHERE (i.workspace_id,i.customer_id,i.parent_id)=
          (a.workspace_id,a.customer_id,a.id))
      UNION ALL SELECT FROM customer_data.assessment_revision r WHERE r.run_id=customer_data.current_run()
        AND NOT EXISTS (SELECT FROM accounted i WHERE (i.workspace_id,i.customer_id,i.revision_id)=
          (r.workspace_id,r.customer_id,r.id))
      UNION ALL SELECT FROM customer_data.finding f WHERE f.run_id=customer_data.current_run()
        AND NOT EXISTS (SELECT FROM reviewed v WHERE (v.workspace_id,v.customer_id,v.revision_id)=
          (f.workspace_id,f.customer_id,f.assessment_revision_id))
        AND NOT EXISTS (SELECT FROM findings x WHERE (x.workspace_id,x.customer_id,x.id)=
          (f.workspace_id,f.customer_id,f.id))
    )
    SELECT
      (SELECT count(*)::int FROM pin WHERE source_digest='e586a8def1d6e52b5b9dd8dbcfe8928086977c09ecd81c05c1bad0cf7852e37e') AS "pinnedSource",
      (SELECT count(*)::int FROM pin WHERE rules_digest='4b38797395878d397e066e1bd67a940ee766cd1494562fcc3aff760ba7578e66') AS "pinnedRules",
      (SELECT CASE WHEN count(*)=32 AND bool_and(ordinal=rank AND mandatory AND
          track_rule=CASE WHEN stage<=3 THEN 'either' WHEN stage<=5 THEN 'engineering' ELSE 'business' END)
        AND array_agg(stable_code ORDER BY stage,ordinal)=$8::text[] THEN 32 ELSE 0 END FROM catalog) AS "orderedCodes",
      (SELECT (count(*)=36 AND bool_and(team_number=1 AND workload_number=CASE WHEN n BETWEEN 8 AND 10 THEN n-7 ELSE 1 END AND
        CASE WHEN n=1 THEN (team_id,workload_id)=($9,$10)
          WHEN portfolio THEN (team_id,workload_id) IN (($9,$10),($11,$12))
          WHEN n<8 THEN (team_id,workload_id)=($11,$12)
          ELSE (team_id,workload_id)=($13,$14) END))::int FROM members) AS "frozenMembers",
      (SELECT (count(*)=22 AND bool_and(period_from='2026-01-01T00:00:00Z' AND period_to='2026-03-01T00:00:00Z'))::int
        FROM decisions) AS "frozenPeriod",
      (SELECT count(*)::int FROM decisions WHERE n=1) AS "approvedHeads",
      (SELECT count(*)::int FROM issued WHERE n=1) AS "issuedRevisions",
      (SELECT count(receipt)::int FROM issued WHERE n=1) AS receipts,
      (SELECT count(audit)::int FROM issued WHERE n=1) AS audits,
      (SELECT count(event)::int FROM issued WHERE n=1) AS "issuedEvents",
      (SELECT count(*)::int FROM scores WHERE n=1) AS dimensions,
      (SELECT count(DISTINCT reviewer_id)::int FROM decisions WHERE n=1) AS "independentIssuers",
      -- Seventeen engineering decisions (21 codes each), five business decisions (25 each).
      (SELECT (count(*)=17*21+5*25 AND count(matched_grant)=count(*))::int FROM findings) AS "allGrantsMatched",
      (SELECT (count(*)>0 AND count(matched_grant)=count(*))::int FROM findings WHERE n=1 AND result='unknown') AS "unknownAttributed",
      (SELECT count(*)::int FROM findings WHERE n=1 AND stable_code='S2.evals' AND result='inapplicable'
        AND matched_grant IS NOT NULL) AS "exemptionAttributed",
      (SELECT (NOT EXISTS (SELECT FROM findings f WHERE
          (SELECT count(*) FROM passages p WHERE (p.workspace_id,p.customer_id,p.finding_id)=(f.workspace_id,f.customer_id,f.id))
          <>CASE WHEN f.expected_result<>'passed' THEN 0 WHEN f.stable_code='S7.units' THEN 4 WHEN f.portfolio THEN 2 ELSE 1 END)
        AND NOT EXISTS (SELECT FROM passages p WHERE p.author_id IS DISTINCT FROM $5 OR p.relation<>'supports'
          OR p.disposition<>'affirmed' OR p.explanation<>'Witnessed '||p.stable_code
          OR NOT EXISTS (SELECT FROM customer_data.finding_component b
            WHERE (b.workspace_id,b.customer_id,b.passage_id)=(p.workspace_id,p.customer_id,p.id)
            HAVING count(*)=cardinality(p.components) AND array_agg(b.component::text) @> p.components
              AND bool_and(p.external_key='journey-'||p.n||'-'||CASE
                WHEN p.stable_code='S7.units' THEN
                  CASE WHEN b.team_id=$9 THEN 2 ELSE 0 END + CASE
                    WHEN b.window_from='2026-01-01T00:00:00Z' AND b.window_to='2026-02-01T00:00:00Z' THEN 0
                    WHEN b.window_from='2026-02-01T00:00:00Z' AND b.window_to='2026-03-01T00:00:00Z' THEN 1 ELSE -10 END
                WHEN p.portfolio AND b.team_id=$9 THEN 1 ELSE 0 END))))::int) AS "passageDispositions",
      (SELECT (count(DISTINCT n)=4 AND count(*)=8 AND count(DISTINCT (n,team_id,workload_id))=8)::int
        FROM traces) AS "linkedRevisions",
      (SELECT count(*)::int FROM (
        SELECT FROM decisions WHERE (verified_stage,target_stage,first_unmet_code) IS DISTINCT FROM (stage,target,blocker)
        UNION ALL SELECT FROM findings WHERE result IS DISTINCT FROM expected_result
        UNION ALL SELECT FROM scores s LEFT JOIN customer_data.dimension_evidence d ON
          (d.workspace_id,d.customer_id,d.score_id)=(s.workspace_id,s.customer_id,s.id)
          LEFT JOIN admitted e ON (e.workspace_id,e.customer_id,e.scope_revision_id,e.id,e.locator,e.generation)=
            (d.workspace_id,d.customer_id,d.scope_revision_id,d.evidence_revision_id,d.locator,d.generation)
          WHERE (s.reviewer_id,s.reviewed_at) IS DISTINCT FROM ($4::uuid,s.decided_at)
            OR s.basis<>CASE WHEN s.dimension='L' THEN 'unknown' WHEN s.dimension='B' THEN 'absent'
                WHEN s.n=1 AND s.dimension='C' THEN 'inapplicable' ELSE 'once' END
            -- L is unknown and has no proof link. Every other level must match
            -- the attestation on the exact admitted revision used for its score.
            OR CASE WHEN s.dimension='L' THEN d.id IS NOT NULL
              ELSE e.author_id IS DISTINCT FROM $5 OR e.external_key IS DISTINCT FROM 'journey-'||s.n||'-0'
                OR e.dimension_levels[strpos('APGVCBL',s.dimension)] IS DISTINCT FROM s.basis
                OR e.dimension_levels[7] IS DISTINCT FROM 'unknown' END
        UNION ALL SELECT WHERE (SELECT count(*) FROM scores)<>22*7
        UNION ALL SELECT WHERE (SELECT count(*) FROM customer_data.dimension_evidence d JOIN scores s ON
          (d.workspace_id,d.customer_id,d.score_id)=(s.workspace_id,s.customer_id,s.id))<>22*6
        UNION ALL SELECT WHERE (SELECT count(*) FROM customer_data.assessment_dependency WHERE run_id=customer_data.current_run())<>4
      ) changed) AS "historicalChanges",
      (SELECT count(*)::int FROM unexpected) AS "crossScopeRows",
      (SELECT count(*)::int FROM customer_data.operation o WHERE o.run_id=customer_data.current_run()
        AND o.target_kind='assessment' AND o.target_id=($6::uuid[])[1] AND NOT EXISTS (
          SELECT FROM accounted i WHERE i.n=1 AND (i.workspace_id,i.customer_id,i.operation_id)=(o.workspace_id,o.customer_id,o.id))) AS "deniedRows",
      (SELECT count(*)::int FROM customer_data.assessment_revision r WHERE r.run_id=customer_data.current_run()
        AND r.parent_id=($6::uuid[])[1] AND NOT EXISTS (SELECT FROM accounted i WHERE i.n=1 AND
          (i.workspace_id,i.customer_id,i.revision_id)=(r.workspace_id,r.customer_id,r.id))) AS "staleRows"`,
    [
      fixtureId(100),
      fixtureId(1),
      fixtureId(4000),
      fixtureId(104),
      fixtureId(101),
      Array.from({ length: 22 }, (_, i) => fixtureId(4101 + i)),
      Array.from({ length: 22 }, (_, i) => fixtureId(i === 0 ? 1013 : 4201 + i)),
      stages.flatMap((names, i) => names.split(' ').map((name) => `S${i + 1}.${name}`)),
      fixtureId(1011),
      fixtureId(1012),
      fixtureId(1021),
      fixtureId(1022),
      fixtureId(4400),
      fixtureId(4401),
      reviewKeys,
    ],
  );
  ensure(rows.length === 1 && Object.values(rows[0]).every(Number.isSafeInteger));
  return rows[0];
}

/** Reopen the seven DATA05 decisions in a single verifier snapshot. Only counts leave SQL. */
export async function reviewState(client: Client): Promise<ReviewState> {
  const { rows } = await client.query<ReviewState>(
    `
    WITH expected_keys AS (
      SELECT k.*,$3::uuid AS assessment_id FROM unnest($4::uuid[]) WITH ORDINALITY k(key,n)
    ), ${reviewedRevisions}, revisions AS (
      SELECT r.* FROM customer_data.assessment_revision r WHERE r.run_id=customer_data.current_run()
        AND (r.workspace_id,r.customer_id,r.parent_id)=($1,$2,$3)
    ), sources AS (
      SELECT r.*,e.external_key,e.head_revision_id FROM customer_data.evidence e
      JOIN customer_data.evidence_revision r ON (r.workspace_id,r.customer_id,r.parent_id,r.scope_id)=
        (e.workspace_id,e.customer_id,e.id,e.scope_id)
      WHERE e.run_id=customer_data.current_run() AND (e.workspace_id,e.customer_id,e.scope_id)=($1,$2,$5)
        AND e.origin='customer-v1' AND e.record_type='log'
        AND (e.external_key LIKE 'fallback-%' OR e.external_key='control-report')
    ), commits AS (
      SELECT v.n,v.number,d.*,o.input_digest,o.policy_revision,b.id AS receipt,a.id AS audit,e.id AS event,
        p.parent_id AS proposal_id,s.parent_id AS source_id,s.external_key,s.predecessor_id AS prior_source,
        s.head_revision_id AS source_head,i.generation,i.effective_at,g.valid_to,g.revoked_at,
        sub.action AS submission, f.id AS finding_id, f.result AS finding_result,
        (h.head_revision_id=p.id AND h.draft_tip_id IS NULL AND h.generation=p.number+1) AS closed,
        (g.grantor_id=$6 AND g.valid_from<=d.decided_at AND d.decided_at<least(g.valid_to,g.revoked_at)
          AND d.grant_version=1 AND g.version=d.grant_version+(g.revoked_at IS NOT NULL)::int) AS qualified
      FROM reviewed v JOIN customer_data.review_decision d ON (d.workspace_id,d.customer_id,d.id)=
        (v.workspace_id,v.customer_id,v.decision_id)
      JOIN customer_data.operation o ON (o.workspace_id,o.customer_id,o.id)=(v.workspace_id,v.customer_id,v.operation_id)
      JOIN revisions r ON r.id=v.revision_id JOIN revisions prev ON prev.id=v.predecessor_id
      JOIN customer_data.finding f ON (f.workspace_id,f.customer_id,f.assessment_revision_id,f.requirement_code,f.rationale)=
        ($1,$2,r.id,d.requirement_code,d.rationale)
      JOIN customer_data.proposal_revision p ON (p.workspace_id,p.customer_id,p.id)=($1,$2,d.proposal_revision_id)
      JOIN customer_data.proposal h ON (h.workspace_id,h.customer_id,h.id,h.evidence_revision_id)=($1,$2,p.parent_id,d.evidence_revision_id)
      JOIN customer_data.operation sub ON (sub.workspace_id,sub.customer_id,sub.id,sub.actor_id,sub.status)=
        ($1,$2,p.operation_id,d.submitter_id,'committed')
      JOIN sources s ON (s.id,s.scope_revision_id)=(d.evidence_revision_id,d.scope_revision_id)
      JOIN customer_data.evidence_state i ON (i.workspace_id,i.customer_id,i.id,i.revision_id,i.state,i.actor_id)=
        ($1,$2,d.intake_state_id,s.id,'admitted',$6)
      JOIN customer_data.review_grant g ON (g.workspace_id,g.customer_id,g.id,g.membership_id,g.scope_id,g.rubric_id,g.requirement_code)=
        ($1,$2,d.review_grant_id,d.reviewer_id,$5,d.rubric_id,d.requirement_code)
      LEFT JOIN customer_data.receipt b ON (b.workspace_id,b.customer_id,b.operation_id,b.id,b.effect_id,b.result_revision_id,b.created_by)=
        ($1,$2,o.id,o.receipt_id,$3,r.id,d.reviewer_id)
      LEFT JOIN customer_data.audit_event a ON (a.workspace_id,a.operation_id,a.opaque_subject,a.actor_id,a.correlation_id,a.policy_revision)=
        ($1,o.id,$3,d.reviewer_id,o.correlation_id,o.policy_revision) AND a.action=o.action AND a.decision='success' AND a.reason_code='accepted'
      LEFT JOIN customer_data.outbox e ON (e.workspace_id,e.customer_id,e.operation_id,e.aggregate_id,e.aggregate_revision,e.position)=
        ($1,$2,o.id,$3,r.number,r.number) AND e.event_type=CASE WHEN v.n=4 THEN 'requirement.disputed' ELSE 'requirement.accepted' END
      WHERE d.reviewer_id=$7 AND d.submitter_id=$8 AND d.audience='delivery' AND d.rubric_id=$9
        AND d.verdict=CASE WHEN v.n=4 THEN 'dispute' ELSE 'accept' END
        AND (v.n=4 OR d.rationale='Manual route reconciled') AND i.effective_at<=d.decided_at
        AND s.external_key='fallback-'||(ARRAY['main','before','between','dispute','dispute','conflict','conflict'])[v.n]
        AND (r.scope_id,r.scope_revision_id,r.track,r.period_from,r.period_to,r.target_stage,r.number,r.author_id)=
          ($5,prev.scope_revision_id,prev.track,prev.period_from,prev.period_to,prev.target_stage,prev.number+1,$7)
    ), main AS (SELECT * FROM commits WHERE n=1 AND number=2),
    -- Compare all copied rows by their business keys, not regenerated IDs. The
    -- only mutable fields on the reviewed finding are its verdict and attribution.
    facts AS (
      SELECT r.number,f.requirement_code AS code,f.result,f.review_grant_id,
        to_jsonb(f)-ARRAY['id','assessment_revision_id'] AS value,
        (SELECT jsonb_agg(jsonb_build_array(to_jsonb(p)-ARRAY['id','finding_id'],
          (SELECT jsonb_agg(to_jsonb(b)-ARRAY['id','passage_id','created_at'] ORDER BY b.component,b.instance)
            FROM customer_data.finding_component b WHERE (b.workspace_id,b.customer_id,b.passage_id)=($1,$2,p.id)))
          ORDER BY p.relation,p.evidence_revision_id,p.locator) FROM customer_data.finding_evidence p
          WHERE (p.workspace_id,p.customer_id,p.finding_id)=($1,$2,f.id)) AS links
      FROM revisions r JOIN customer_data.finding f ON (f.workspace_id,f.customer_id,f.assessment_revision_id)=($1,$2,r.id)
    ), scores AS (
      SELECT r.number,d.dimension,to_jsonb(d)-ARRAY['id','assessment_revision_id'] AS value,
        (SELECT jsonb_agg(to_jsonb(b)-ARRAY['id','score_id','created_at'] ORDER BY b.evidence_revision_id,b.locator)
          FROM customer_data.dimension_evidence b WHERE (b.workspace_id,b.customer_id,b.score_id)=($1,$2,d.id)) AS links
      FROM revisions r JOIN customer_data.dimension_score d ON (d.workspace_id,d.customer_id,d.assessment_revision_id)=($1,$2,r.id)
    ), changes AS (
      SELECT c.n,f.code,f.result,f.review_grant_id IS DISTINCT FROM z.review_grant_id AS grant_changed,
        (f.value,f.links) IS DISTINCT FROM (z.value,z.links) AS changed,
        f.value-ARRAY['created_at','created_by','reviewer_id','reviewed_at','review_grant_id','result','rationale'] IS DISTINCT FROM
          z.value-ARRAY['created_at','created_by','reviewer_id','reviewed_at','review_grant_id','result','rationale'] AS edited
      FROM commits c CROSS JOIN facts z LEFT JOIN facts f ON f.number=c.number AND f.code=z.code WHERE z.number=1
    ), dependencies AS (
      SELECT d.*,s.external_key,s.author_id,x.id AS successor,x.intake_state_id,x.generation AS admitted,
        (s.content_digest=d.content_digest AND s.author_id=d.submitter_id AND s.audience=d.audience
          AND d.scope_generation=1 AND (d.evidence_revision_id=p.evidence_revision_id OR s.external_key='control-report')
          AND s.scope_revision_id=d.scope_revision_id AND d.assessment_revision_id=p.assessment_revision_id
          AND d.scope_revision_id=p.scope_revision_id AND d.audience=p.audience) AS matched
      FROM customer_data.draft_dependency d JOIN customer_data.proposal_revision p ON
        (p.workspace_id,p.customer_id,p.id)=($1,$2,d.proposal_revision_id)
      JOIN sources s ON s.id=d.evidence_revision_id
      LEFT JOIN customer_data.intake_successor x ON (x.workspace_id,x.customer_id,x.dependency_id)=($1,$2,d.id)
      WHERE (d.workspace_id,d.customer_id)=($1,$2)
    ), successors AS (
      SELECT d.*,i.id AS valid_intake FROM dependencies d LEFT JOIN customer_data.evidence_state i ON
        (i.workspace_id,i.customer_id,i.revision_id,i.generation,i.id,i.actor_id,i.approved_audience)=
        ($1,$2,d.evidence_revision_id,d.generation+1,d.intake_state_id,$6,d.audience)
        AND i.state='admitted' AND i.intake_basis='reviewed' AND d.matched AND d.submitter_id=$8
        AND EXISTS (SELECT FROM customer_data.evidence_state p WHERE (p.workspace_id,p.customer_id,p.revision_id,p.generation,p.state)=
          ($1,$2,d.evidence_revision_id,d.generation,'pending'))
      WHERE d.successor IS NOT NULL
    ), expected_passages AS (
      SELECT m.evidence_revision_id AS revision,m.generation,'supports' AS relation,l.locator,
        'affirmed' AS disposition,'  Independently checked.  ' AS explanation FROM main m
        CROSS JOIN (VALUES ('entry-1'),('entry-2')) l(locator)
      UNION ALL SELECT s.id,i.generation,'contradicts','entry-1','resolved','Subsequent exercise fixed this.'
        FROM main m JOIN sources s ON s.scope_revision_id=m.scope_revision_id AND s.external_key='control-report'
        JOIN customer_data.evidence_state i ON (i.workspace_id,i.customer_id,i.revision_id,i.state)=($1,$2,s.id,'admitted')
        WHERE s.author_id=$6 AND s.number=1 AND s.locator='entry-1' AND s.excerpt='Manual route did not reconcile.'
          AND i.effective_at<=m.decided_at
    ), passages AS (
      SELECT c.n,p.* FROM commits c JOIN customer_data.finding_evidence p ON (p.workspace_id,p.customer_id,p.finding_id)=($1,$2,c.finding_id)
    ), compared AS (
      SELECT e.*,p.evidence_revision_id AS actual_revision,p.generation AS actual_generation,p.locator AS actual_locator,
        p.disposition AS actual_disposition,p.explanation AS actual_explanation
      FROM expected_passages e FULL JOIN (SELECT * FROM passages WHERE n=1) p USING(relation,locator)
    ), conflict AS (
      SELECT x.*,z.id AS fresh,z.evidence_revision_id,z.source_head,z.prior_source,z.effective_at,z.decided_at,
        z.generation AS intake_generation,d.generation AS rebound,z.submission,d.created_at AS reproposed_at
      FROM commits a JOIN customer_data.source_conflict x ON
        (x.workspace_id,x.customer_id,x.evidence_id,x.original_revision_id)=($1,$2,a.source_id,a.evidence_revision_id)
      JOIN commits z ON z.n=7 AND z.source_id=a.source_id AND z.number>a.number
      JOIN dependencies d ON d.proposal_revision_id=z.proposal_revision_id AND d.evidence_revision_id=z.evidence_revision_id
      WHERE a.n=6 AND x.received_at>=a.decided_at
    ),
    recipients AS (
      -- Start from both required destinations; a missing binding, receipt or
      -- cursor must not drop the row that would reveal its absence.
      SELECT c.n,c.id AS decision,c.event,x.recipient,d.state,r.outcome,r.effect_ref,m.id AS marker,
        k.last_position,c.revoked_at,r.completed_at,
        (b.membership_id,b.action,b.policy_revision,b.revision_id,b.generation,b.content_digest) IS DISTINCT FROM
          (c.reviewer_id,c.action,c.policy_revision,c.resulting_assessment_revision_id,c.number,c.input_digest)
          OR b.expires_at<=c.decided_at OR b.expires_at>c.valid_to AS invalid_binding,
        CASE WHEN c.n=2 OR (c.n=3 AND x.recipient='draft-refresh') THEN 'suppressed' ELSE 'applied' END AS expected
      FROM commits c CROSS JOIN (VALUES ('posture-refresh'),('draft-refresh')) x(recipient)
      LEFT JOIN customer_data.delivery d ON (d.workspace_id,d.customer_id,d.event_id,d.recipient)=($1,$2,c.event,x.recipient)
      LEFT JOIN customer_data.consumer_receipt r ON (r.workspace_id,r.customer_id,r.event_id,r.recipient)=($1,$2,c.event,x.recipient)
      LEFT JOIN customer_data.refresh_marker m ON (m.workspace_id,m.customer_id,m.event_id,m.recipient)=($1,$2,c.event,x.recipient)
      LEFT JOIN customer_data.dispatch_binding b ON (b.workspace_id,b.customer_id,b.event_id,b.recipient)=($1,$2,c.event,x.recipient)
      LEFT JOIN customer_data.consumer_cursor k ON (k.workspace_id,k.customer_id,k.subject_kind,k.aggregate_id,k.recipient)=
        ($1,$2,'assessment',$3,x.recipient)
    ), delivery AS (
      SELECT n,jsonb_build_object('decisions',count(DISTINCT decision),'events',count(DISTINCT event),
        'applied',count(*) FILTER (WHERE outcome='applied' AND state='done'),
        'suppressed',count(*) FILTER (WHERE outcome='suppressed' AND state='suppressed'),
        'effects',count(marker),'replayDelta',count(marker)-count(DISTINCT effect_ref)) AS report
      FROM recipients WHERE n<=3 GROUP BY n
    ), rejected AS (
      SELECT * FROM customer_data.operation WHERE run_id=customer_data.current_run() AND key BETWEEN $11 AND $12
    ), broken AS (
      SELECT WHERE (SELECT count(*) FROM commits)<>7 OR (SELECT count(*) FROM revisions)<>8
        OR (SELECT count(*) FROM customer_data.review_decision WHERE run_id=customer_data.current_run())<>7
        OR (SELECT count(*) FROM customer_data.operation WHERE run_id=customer_data.current_run() AND action='reviewRequirement')<>7
        OR NOT EXISTS (SELECT FROM customer_data.assessment a JOIN revisions r ON r.id=a.head_revision_id
          WHERE (a.workspace_id,a.customer_id,a.id,a.generation,a.stream_position,r.number)=($1,$2,$3,8,8,8))
      UNION ALL SELECT FROM commits c WHERE num_nulls(c.receipt,c.audit,c.event)>0 OR c.qualified IS NOT TRUE OR c.closed IS NOT TRUE
        OR (SELECT count(*) FROM dependencies d WHERE d.proposal_revision_id=c.proposal_revision_id AND d.matched)<>2
        OR (SELECT count(*) FROM facts f WHERE f.number=c.number)<>25
        OR (SELECT count(*) FROM scores s WHERE s.number=c.number)<>7
        OR (SELECT count(*) FROM passages p WHERE p.n=c.n)<>3
        OR NOT EXISTS (SELECT FROM passages p LEFT JOIN customer_data.finding_component b ON
          (b.workspace_id,b.customer_id,b.passage_id)=($1,$2,p.id) WHERE p.n=c.n
          HAVING count(b.id)=CASE WHEN c.verdict='accept' THEN 3 ELSE 0 END
            AND (c.verdict='dispute' OR (array_agg(b.component::text) @> ARRAY['incident','rehearsal','operator']
              AND bool_and(b.instance=c.evidence_revision_id::text AND p.locator='entry-1' AND p.relation='supports')
                FILTER (WHERE b.id IS NOT NULL))))
      UNION ALL SELECT FROM passages p JOIN commits c ON c.n=p.n
        LEFT JOIN dependencies d ON (d.proposal_revision_id,d.evidence_revision_id)=(c.proposal_revision_id,p.evidence_revision_id)
        WHERE p.generation IS DISTINCT FROM coalesce(d.admitted,d.generation)
          OR (p.relation='supports') IS DISTINCT FROM (p.evidence_revision_id=c.evidence_revision_id)
          OR (p.relation='contradicts' OR p.locator<>'entry-1') AND NOT EXISTS (SELECT FROM customer_data.evidence_link l WHERE
            (l.workspace_id,l.customer_id,l.record_revision_id,l.evidence_revision_id,l.locator,l.relation)=
            ($1,$2,c.evidence_revision_id,p.evidence_revision_id,p.locator,p.relation))
      UNION ALL SELECT FROM sources s JOIN customer_data.evidence_state i ON
        (i.workspace_id,i.customer_id,i.revision_id,i.state)=($1,$2,s.id,'admitted')
        WHERE s.external_key LIKE 'fallback-%' AND NOT EXISTS (SELECT FROM successors x WHERE x.valid_intake=i.id)
      UNION ALL SELECT FROM customer_data.proposal p WHERE p.run_id=customer_data.current_run() AND p.head_revision_id IS NOT NULL
        AND NOT EXISTS (SELECT FROM commits c WHERE (p.workspace_id,p.customer_id,p.head_revision_id)=($1,$2,c.proposal_revision_id))
    )
    SELECT jsonb_build_object(
      'exactSuccessor',(SELECT count(*) FROM main m JOIN successors x ON (x.proposal_revision_id,x.valid_intake,x.admitted)=
        (m.proposal_revision_id,m.intake_state_id,m.generation) WHERE x.external_key='fallback-main' AND x.created_by=$8),
      'replaySuccessors',(SELECT count(*)-count(DISTINCT intake_state_id) FROM successors),
      'staleSuccessors',(SELECT count(*) FROM successors WHERE valid_intake IS NULL),
      'partialAdmissions',(SELECT count(*) FROM customer_data.intake_successor WHERE run_id=customer_data.current_run())-
        (SELECT count(valid_intake) FROM successors),
      'inheritedApprovals',(SELECT count(*) FROM commits c WHERE c.finding_result IS DISTINCT FROM c.result
        OR (c.n=5 AND NOT EXISTS (SELECT FROM commits d WHERE d.n=4 AND d.proposal_id<>c.proposal_id
          AND d.evidence_revision_id=c.evidence_revision_id AND d.intake_state_id=c.intake_state_id
          AND d.resulting_assessment_revision_id=c.assessment_revision_id AND c.submission='reproposeEvidence'))),
      'reproposalSources',(SELECT count(*)-1 FROM sources WHERE external_key='fallback-dispute'),
      'disputeRecorded',(SELECT count(*) FROM commits WHERE n=4 AND finding_result='disputed'),
      'disputePasses',(SELECT count(*) FROM commits WHERE n=4 AND finding_result='passed'),
      'globalWithdrawals',(SELECT count(*) FROM sources s JOIN customer_data.evidence_state i ON
        (i.workspace_id,i.customer_id,i.revision_id)=($1,$2,s.id) WHERE s.external_key='fallback-dispute'
        AND i.state IN ('withdrawn','disputed'))) AS intake,
    jsonb_build_object(
      'heads',(SELECT count(*) FROM main),
      'findings',(SELECT count(*) FROM changes WHERE n=1 AND changed),
      'recoveryPassed',(SELECT count(*) FROM main WHERE finding_result='passed'),
      'decisions',(SELECT count(*) FROM main WHERE verdict='accept'),
      'operations',(SELECT count(*) FROM customer_data.operation WHERE (workspace_id,customer_id,key,action,status)=
        ($1,$2,($4::uuid[])[1],'reviewRequirement','committed')),
      'receipts',(SELECT count(receipt) FROM main),'successAudits',(SELECT count(audit) FROM main),
      'acceptedEvents',(SELECT count(event) FROM main),
      'monitorOpen',(SELECT count(*) FROM changes WHERE n=1 AND code='S2.monitor' AND result='unknown'),
      'promotions',(SELECT count(*) FROM revisions WHERE (verified_stage,first_unmet_code) IS DISTINCT FROM (1,'S2.monitor'::text)),
      'engineering',(SELECT count(*) FROM customer_data.assessment_revision WHERE (workspace_id,customer_id,parent_id)=($1,$2,$10)
        AND number<>1),
      'unrelated',(SELECT count(*) FROM changes WHERE edited OR (code<>'S2.recovery' AND changed)),
      'changedScores',(SELECT count(*) FROM commits c CROSS JOIN scores z LEFT JOIN scores s
        ON s.number=c.number AND s.dimension=z.dimension WHERE z.number=1 AND (s.value,s.links) IS DISTINCT FROM (z.value,z.links)),
      'changedOtherGrants',(SELECT count(*) FROM changes WHERE code<>'S2.recovery' AND grant_changed),
      'priorHeadEdits',(SELECT count(*) FROM facts WHERE number=1 AND code IN ('S2.monitor','S2.recovery')
        AND (result<>'unknown' OR links IS NOT NULL))) AS delta,
    jsonb_build_object(
      'exactDecision',(SELECT count(*) FROM main m JOIN sources s ON s.id=m.evidence_revision_id
        WHERE s.author_id=$8 AND s.external_revision='1' AND s.locator='entry-1' AND s.exercise_kind='recovery'
          AND s.exercise_result='passed' AND s.exercise_test='Reconcile a case and restore service'
          AND s.excerpt='Manual case reconciled. Service restored.' AND s.exercise_performer_id=s.observer_id
          AND m.verdict='accept' AND m.rationale='Manual route reconciled'),
      'exactReceipt',(SELECT count(receipt) FROM main),'exactGrant',(SELECT count(*) FROM main WHERE qualified),
      'closedTip',(SELECT count(*) FROM main WHERE closed),
      'multipleLocators',(SELECT (count(DISTINCT locator)=2 AND count(DISTINCT evidence_revision_id)=1)::int FROM passages
        WHERE n=1 AND relation='supports'),
      'supportAffirmed',(SELECT (count(*)=2)::int FROM passages WHERE n=1 AND relation='supports' AND disposition='affirmed'),
      'oppositionResolved',(SELECT count(*) FROM passages WHERE n=1 AND relation='contradicts' AND disposition='resolved'),
      'revisionMismatches',(SELECT count(*) FROM compared WHERE revision IS DISTINCT FROM actual_revision),
      'generationMismatches',(SELECT count(*) FROM compared WHERE generation IS DISTINCT FROM actual_generation),
      'locatorMismatches',(SELECT count(*) FROM compared WHERE locator IS DISTINCT FROM actual_locator),
      'dispositionMismatches',(SELECT count(*) FROM compared WHERE disposition IS DISTINCT FROM actual_disposition),
      'explanationMismatches',(SELECT count(*) FROM compared WHERE explanation IS DISTINCT FROM actual_explanation)) AS basis,
    jsonb_build_object(
      'allResolved',(SELECT (count(*)>0 AND bool_and(state='resolved' AND resolved_by=$6 AND disposition IS NOT NULL
        AND replacement_revision_id=evidence_revision_id))::int FROM conflict),
      'replacementAdmitted',(SELECT count(DISTINCT evidence_revision_id) FROM conflict WHERE source_head=evidence_revision_id
        AND prior_source=original_revision_id AND effective_at<=resolved_at AND resolved_at<=decided_at),
      'freshDecision',(SELECT count(DISTINCT fresh) FROM conflict c WHERE replacement_revision_id=evidence_revision_id
        AND submission='reproposeEvidence' AND reproposed_at>=resolved_at AND decided_at>=reproposed_at
        AND rebound=intake_generation+1 AND 2=(SELECT count(*) FROM passages p WHERE p.n=7 AND p.relation='supports'
          AND p.evidence_revision_id=c.evidence_revision_id AND p.generation=c.rebound)),
      'originalReused',(SELECT count(*) FROM conflict c JOIN passages p ON p.n=7 AND p.evidence_revision_id=c.original_revision_id)) AS conflict,
    jsonb_build_object(
      -- An audit-fault retry reuses the primary key. Only an excess effect or
      -- audit could remain visible; the rollback itself is witnessed live.
      'failedAuditRows',(SELECT count(*)-1 FROM customer_data.audit_event a JOIN main m ON
        (a.workspace_id,a.operation_id)=($1,m.operation_id)),
      'deniedRows',(SELECT count(*) FROM rejected),
      'staleRows',(SELECT count(*) FROM rejected WHERE expected_revision_id IS NOT NULL),
      'losingRaceRows',(SELECT count(*) FROM rejected WHERE key=ANY($13::uuid[])),
      'orphanRows',(SELECT count(*) FROM broken),
      'crossScopeRows',(SELECT count(*) FROM customer_data.proposal_revision p LEFT JOIN sources s ON
        (s.workspace_id,s.customer_id,s.id,s.scope_revision_id)=(p.workspace_id,p.customer_id,p.evidence_revision_id,p.scope_revision_id)
        LEFT JOIN revisions r ON r.id=p.assessment_revision_id WHERE p.run_id=customer_data.current_run()
        AND (s.id IS NULL OR r.id IS NULL OR s.external_key NOT LIKE 'fallback-%' OR p.requirement_code<>'S2.recovery'))) AS failures,
    (SELECT report FROM delivery WHERE n=1) AS eligible,
    (SELECT report FROM delivery WHERE n=2) AS "beforeEither",
    (SELECT report FROM delivery WHERE n=3) AS "between",
    jsonb_build_object(
      'bindingMismatches',(SELECT count(*) FROM recipients WHERE invalid_binding IS NOT FALSE OR effect_ref IS DISTINCT FROM marker
        OR outcome IS NULL OR state IS DISTINCT FROM CASE WHEN outcome='applied' THEN 'done' ELSE 'suppressed' END),
      'cursorMismatches',(SELECT count(*) FROM recipients WHERE last_position IS DISTINCT FROM 8),
      'suppressedEffects',(SELECT count(marker) FROM recipients WHERE outcome='suppressed'),
      'duplicateEffects',(SELECT count(marker)-count(DISTINCT marker) FROM recipients),
      'unrelatedChanges',(SELECT count(*) FROM customer_data.outbox e WHERE e.run_id=customer_data.current_run()
        AND e.event_type IN ('requirement.accepted','requirement.disputed') AND NOT EXISTS (
          SELECT FROM commits c WHERE (e.workspace_id,e.customer_id,e.id)=($1,$2,c.event))),
      'regrantEffects',(SELECT count(*) FROM recipients WHERE n<=3 AND (outcome IS DISTINCT FROM expected OR
        (n IN (2,3) AND (revoked_at IS NULL OR (expected='suppressed' AND completed_at<revoked_at)
          OR (expected='applied' AND completed_at>revoked_at)))))) AS recipients`,
    [
      fixtureId(100),
      fixtureId(1),
      fixtureId(4101),
      reviewKeys,
      fixtureId(1013),
      fixtureId(101),
      fixtureId(102),
      fixtureId(103),
      fixtureId(4000),
      fixtureId(4111),
      fixtureId(9100),
      fixtureId(9199),
      [9100, 9101, 9102, 9103, 9104, 9115].map(fixtureId),
    ],
  );
  ensure(
    rows.length === 1 &&
      Object.values(rows[0]).every(
        (group) => group && Object.values(group).every(Number.isSafeInteger),
      ),
  );
  return rows[0];
}
