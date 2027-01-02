-- Synthetic DATA targets only. Application roles receive no direct table grants.
DO $guard$
BEGIN
    IF current_database() NOT IN ('turas_a','turas_b','turas_rollback')
       OR current_user <> 'turas_migrator' OR session_user <> current_user
       OR current_setting('server_version_num')::integer / 10000 <> 18
       OR NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname=current_user
              AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication))
       OR NOT EXISTS (SELECT FROM pg_catalog.pg_namespace WHERE nspname='customer_data'
              AND nspowner=current_user::regrole)
       OR NOT EXISTS (SELECT FROM customer_data.probe
              WHERE run_id='00000000-0000-0000-0000-000000000000' AND kind='control')
       OR EXISTS (SELECT FROM customer_data.probe WHERE kind='exercise') THEN
        RAISE EXCEPTION 'rehearsal only' USING ERRCODE='42501';
    END IF;
    PERFORM request_key FROM knowledge.research_attempt LIMIT 0;
END
$guard$;

CREATE TABLE customer_data.engagement (
    workspace_id uuid NOT NULL,
    customer_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    recorded_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    PRIMARY KEY (workspace_id,customer_id,id),
    external_ref customer_data.passage NOT NULL, title customer_data.passage NOT NULL,
    kind text NOT NULL CHECK(kind IN ('FDE','Partner')),
    starts date NOT NULL CHECK(isfinite(starts)), target date CHECK(isfinite(target) AND target>=starts),
    zone customer_data.passage NOT NULL, commercial customer_data.passage NOT NULL,
    delivery text NOT NULL CHECK(delivery IN ('planned','active','complete')),
    head uuid NOT NULL DEFAULT gen_random_uuid(), pending_report uuid,
    UNIQUE(workspace_id,customer_id,external_ref),
    FOREIGN KEY(workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id)
);

CREATE TABLE customer_data.engagement_workload (
    workspace_id uuid NOT NULL,
    customer_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    recorded_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    engagement_id uuid NOT NULL,
    FOREIGN KEY (workspace_id,customer_id,engagement_id) REFERENCES customer_data.engagement(workspace_id,customer_id,id),
    PRIMARY KEY (workspace_id,customer_id,engagement_id,id),
    workload_id uuid NOT NULL,
    recovery_proof_id uuid,
    FOREIGN KEY(workspace_id,customer_id,recovery_proof_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,id),
    UNIQUE(workspace_id,customer_id,engagement_id,recovery_proof_id),
    UNIQUE(workspace_id,customer_id,engagement_id,workload_id),
    FOREIGN KEY(workspace_id,customer_id,workload_id) REFERENCES customer_data.workload(workspace_id,customer_id,id)
);

CREATE TABLE customer_data.engagement_assignment (
    workspace_id uuid NOT NULL,
    customer_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    recorded_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    engagement_id uuid NOT NULL,
    FOREIGN KEY (workspace_id,customer_id,engagement_id) REFERENCES customer_data.engagement(workspace_id,customer_id,id),
    workload_id uuid NOT NULL,
    FOREIGN KEY (workspace_id,customer_id,engagement_id,workload_id) REFERENCES customer_data.engagement_workload(workspace_id,customer_id,engagement_id,workload_id),
    PRIMARY KEY (workspace_id,customer_id,engagement_id,workload_id,id),
    member_id uuid NOT NULL, responsibility customer_data.passage NOT NULL,
    account_lead boolean NOT NULL DEFAULT false, contact_id uuid, commitments jsonb,
    CHECK((responsibility IN ('Coverage','Eligible contact'))=(contact_id IS NOT NULL)),
    CHECK(commitments IS NULL OR (responsibility='Coverage' AND jsonb_typeof(commitments)='array')),
    FOREIGN KEY(workspace_id,customer_id,contact_id) REFERENCES customer_data.relationship_revision(workspace_id,customer_id,id),
    log_work boolean NOT NULL DEFAULT false, team_notes boolean NOT NULL DEFAULT false,
    valid_from customer_data.instant NOT NULL, valid_to customer_data.instant,
    CHECK(valid_to>valid_from),
    FOREIGN KEY(workspace_id,member_id) REFERENCES customer_data.membership(workspace_id,id)
);

CREATE UNIQUE INDEX engagement_open_coverage ON customer_data.engagement_assignment
 (workspace_id,customer_id,engagement_id,workload_id) WHERE responsibility='Coverage' AND valid_to IS NULL;
CREATE UNIQUE INDEX engagement_open_receiver ON customer_data.engagement_assignment
 (workspace_id,customer_id,engagement_id,workload_id) WHERE responsibility='Receiving operator' AND valid_to IS NULL;
CREATE UNIQUE INDEX engagement_roster ON customer_data.engagement_assignment
 (workspace_id,customer_id,engagement_id,workload_id,contact_id) WHERE responsibility='Eligible contact' AND valid_to IS NULL;

CREATE TABLE customer_data.engagement_baseline (
    workspace_id uuid NOT NULL,
    customer_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    recorded_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    engagement_id uuid NOT NULL,
    FOREIGN KEY (workspace_id,customer_id,engagement_id) REFERENCES customer_data.engagement(workspace_id,customer_id,id),
    PRIMARY KEY (workspace_id,customer_id,engagement_id,id),
    accepted_at customer_data.instant, superseded_at customer_data.instant,
    CHECK(superseded_at IS NULL OR (accepted_at IS NOT NULL AND superseded_at>accepted_at)),
    evidence_id uuid NOT NULL, outcome customer_data.passage NOT NULL,
    recovery_test customer_data.passage, initial_value numeric NOT NULL, target_value numeric NOT NULL, unit customer_data.passage NOT NULL,
    period_start date NOT NULL, period_end date NOT NULL CHECK(period_end>=period_start),
    review_targets jsonb CHECK(jsonb_typeof(review_targets)='object'),
    committed_minutes integer CHECK(committed_minutes>=0),
    forecast_minutes integer CHECK(forecast_minutes>=0), forecast_day date,
    CHECK((forecast_minutes IS NULL)=(forecast_day IS NULL) AND
      (forecast_day IS NULL OR forecast_day BETWEEN period_start AND period_end)),
    rule text CHECK(rule IN ('equal','weighted')), denominator bigint CHECK(denominator>0),
    CHECK((denominator IS NOT NULL)=(rule IS NOT DISTINCT FROM 'weighted')),
    FOREIGN KEY(workspace_id,customer_id,evidence_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,id)
);
CREATE UNIQUE INDEX engagement_current_baseline ON customer_data.engagement_baseline
 (workspace_id,customer_id,engagement_id) WHERE accepted_at IS NOT NULL AND superseded_at IS NULL;

CREATE TABLE customer_data.engagement_objective (
    workspace_id uuid NOT NULL,
    customer_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    recorded_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    engagement_id uuid NOT NULL,
    FOREIGN KEY (workspace_id,customer_id,engagement_id) REFERENCES customer_data.engagement(workspace_id,customer_id,id),
    workload_id uuid NOT NULL,
    FOREIGN KEY (workspace_id,customer_id,engagement_id,workload_id) REFERENCES customer_data.engagement_workload(workspace_id,customer_id,engagement_id,workload_id),
    PRIMARY KEY (workspace_id,customer_id,engagement_id,workload_id,id),
    baseline_id uuid NOT NULL, objective_id uuid NOT NULL, title customer_data.passage NOT NULL,
    owner_id uuid NOT NULL, due_day date NOT NULL, weight bigint CHECK(weight>0),
    UNIQUE(workspace_id,customer_id,engagement_id,baseline_id,objective_id),
    FOREIGN KEY(workspace_id,owner_id) REFERENCES customer_data.membership(workspace_id,id),
    FOREIGN KEY(workspace_id,customer_id,engagement_id,baseline_id) REFERENCES customer_data.engagement_baseline
);

CREATE TABLE customer_data.engagement_report (
    workspace_id uuid NOT NULL,
    customer_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    recorded_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    engagement_id uuid NOT NULL,
    FOREIGN KEY (workspace_id,customer_id,engagement_id) REFERENCES customer_data.engagement(workspace_id,customer_id,id),
    PRIMARY KEY (workspace_id,customer_id,engagement_id,id),
    baseline_id uuid NOT NULL, author_id uuid NOT NULL, reviewer_id uuid,
    report_day date NOT NULL, health text CHECK(health IN ('On Track','At Risk','Blocked')),
    state text NOT NULL CHECK(state IN ('pending','returned','approved')),
    submission_id uuid, decision_day date, rationale customer_data.passage,
    FOREIGN KEY(workspace_id,customer_id,engagement_id,submission_id) REFERENCES customer_data.engagement_report,
    UNIQUE(workspace_id,customer_id,engagement_id,submission_id),
    CHECK((submission_id IS NULL AND decision_day IS NULL AND rationale IS NULL) OR
      (submission_id IS NOT NULL AND decision_day IS NOT NULL AND decision_day>=report_day AND rationale IS NOT NULL AND state<>'pending')),
    CHECK((state='pending')=(reviewer_id IS NULL)), CHECK(author_id<>reviewer_id),
    facts jsonb NOT NULL CHECK(jsonb_typeof(facts)='object'),
    FOREIGN KEY(workspace_id,customer_id,engagement_id,baseline_id) REFERENCES customer_data.engagement_baseline,
    FOREIGN KEY(workspace_id,author_id) REFERENCES customer_data.membership(workspace_id,id),
    FOREIGN KEY(workspace_id,reviewer_id) REFERENCES customer_data.membership(workspace_id,id)
);

ALTER TABLE customer_data.engagement ADD FOREIGN KEY (workspace_id,customer_id,id,pending_report)
    REFERENCES customer_data.engagement_report DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE customer_data.engagement_entry (
    workspace_id uuid NOT NULL,
    customer_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    recorded_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    engagement_id uuid NOT NULL,
    FOREIGN KEY (workspace_id,customer_id,engagement_id) REFERENCES customer_data.engagement(workspace_id,customer_id,id),
    workload_id uuid NOT NULL,
    FOREIGN KEY (workspace_id,customer_id,engagement_id,workload_id) REFERENCES customer_data.engagement_workload(workspace_id,customer_id,engagement_id,workload_id),
    PRIMARY KEY (workspace_id,customer_id,engagement_id,workload_id,id),
    author_id uuid NOT NULL, work_day date NOT NULL, kind text NOT NULL CHECK(kind IN ('activity','note')),
    body customer_data.passage NOT NULL, diagnosis text, solution text, result text,
    CHECK(char_length(body)<=CASE WHEN kind='note' THEN 2000 ELSE 750 END),
    CHECK(greatest(char_length(diagnosis),char_length(solution),char_length(result))<=3000),
    CHECK(kind='activity' OR num_nonnulls(diagnosis,solution,result)=0),
    UNIQUE(workspace_id,customer_id,engagement_id,workload_id,id,kind),
    FOREIGN KEY(workspace_id,author_id) REFERENCES customer_data.membership(workspace_id,id)
);
CREATE INDEX engagement_timeline ON customer_data.engagement_entry
 (workspace_id,customer_id,engagement_id,work_day DESC,recorded_at DESC,id DESC);

CREATE TABLE customer_data.engagement_effort (
    workspace_id uuid NOT NULL,
    customer_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    recorded_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    engagement_id uuid NOT NULL,
    FOREIGN KEY (workspace_id,customer_id,engagement_id) REFERENCES customer_data.engagement(workspace_id,customer_id,id),
    workload_id uuid NOT NULL,
    FOREIGN KEY (workspace_id,customer_id,engagement_id,workload_id) REFERENCES customer_data.engagement_workload(workspace_id,customer_id,engagement_id,workload_id),
    PRIMARY KEY (workspace_id,customer_id,engagement_id,workload_id,id),
    minutes integer NOT NULL CHECK(minutes BETWEEN 1 AND 1440),
    kind text GENERATED ALWAYS AS ('activity'::text) STORED,
    FOREIGN KEY(workspace_id,customer_id,engagement_id,workload_id,id,kind) REFERENCES customer_data.engagement_entry
      (workspace_id,customer_id,engagement_id,workload_id,id,kind)
);

CREATE TABLE customer_data.engagement_transfer (
    workspace_id uuid NOT NULL,
    customer_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    recorded_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    engagement_id uuid NOT NULL,
    FOREIGN KEY (workspace_id,customer_id,engagement_id) REFERENCES customer_data.engagement(workspace_id,customer_id,id),
    workload_id uuid NOT NULL,
    FOREIGN KEY (workspace_id,customer_id,engagement_id,workload_id) REFERENCES customer_data.engagement_workload(workspace_id,customer_id,engagement_id,workload_id),
    PRIMARY KEY (workspace_id,customer_id,engagement_id,workload_id,id),
    baseline_id uuid NOT NULL, handoff_id uuid NOT NULL, followup_owner uuid NOT NULL,
    transferred_at customer_data.instant NOT NULL, replaced_at customer_data.instant CHECK(replaced_at>transferred_at),
    FOREIGN KEY(workspace_id,customer_id,engagement_id,baseline_id) REFERENCES customer_data.engagement_baseline,
    FOREIGN KEY(workspace_id,customer_id,handoff_id) REFERENCES customer_data.handoff_revision(workspace_id,customer_id,id),
    FOREIGN KEY(workspace_id,followup_owner) REFERENCES customer_data.membership(workspace_id,id)
);
CREATE UNIQUE INDEX engagement_current_transfer ON customer_data.engagement_transfer
 (workspace_id,customer_id,engagement_id,workload_id) WHERE replaced_at IS NULL;

CREATE TABLE customer_data.engagement_window (
    workspace_id uuid NOT NULL,
    customer_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    recorded_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    engagement_id uuid NOT NULL,
    FOREIGN KEY (workspace_id,customer_id,engagement_id) REFERENCES customer_data.engagement(workspace_id,customer_id,id),
    workload_id uuid NOT NULL,
    FOREIGN KEY (workspace_id,customer_id,engagement_id,workload_id) REFERENCES customer_data.engagement_workload(workspace_id,customer_id,engagement_id,workload_id),
    PRIMARY KEY (workspace_id,customer_id,engagement_id,workload_id,id),
    transfer_id uuid NOT NULL, days integer NOT NULL CHECK(days IN (30,90)),
    UNIQUE(run_id,id),
    due_at customer_data.instant NOT NULL, owner_id uuid, generation customer_data.counter NOT NULL DEFAULT 1,
    lease_until customer_data.instant, due_event uuid UNIQUE, superseded boolean NOT NULL DEFAULT false,
    CHECK(NOT superseded OR due_event IS NULL),
    UNIQUE(workspace_id,customer_id,engagement_id,workload_id,transfer_id,days),
    FOREIGN KEY(workspace_id,customer_id,engagement_id,workload_id,transfer_id) REFERENCES customer_data.engagement_transfer,
    FOREIGN KEY(workspace_id,owner_id) REFERENCES customer_data.membership(workspace_id,id)
);
CREATE INDEX engagement_pending ON customer_data.engagement_window(due_at,id)
 WHERE NOT superseded AND due_event IS NULL;

CREATE TABLE customer_data.engagement_decision (
    workspace_id uuid NOT NULL,
    customer_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    recorded_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    engagement_id uuid NOT NULL,
    FOREIGN KEY (workspace_id,customer_id,engagement_id) REFERENCES customer_data.engagement(workspace_id,customer_id,id),
    workload_id uuid NOT NULL,
    FOREIGN KEY (workspace_id,customer_id,engagement_id,workload_id) REFERENCES customer_data.engagement_workload(workspace_id,customer_id,engagement_id,workload_id),
    PRIMARY KEY (workspace_id,customer_id,engagement_id,workload_id,id),
    window_id uuid NOT NULL, reviewer_id uuid NOT NULL, evidence_id uuid NOT NULL,
    outcome text NOT NULL CHECK(outcome IN ('independent','corrective','unknown')),
    observations jsonb NOT NULL CHECK(jsonb_typeof(observations)='object'),
    action_owner uuid, action_due date, replaced_at customer_data.instant,
    CHECK(outcome<>'corrective' OR (action_owner IS NOT NULL AND action_due IS NOT NULL)),
    FOREIGN KEY(workspace_id,customer_id,engagement_id,workload_id,window_id) REFERENCES customer_data.engagement_window,
    FOREIGN KEY(workspace_id,customer_id,evidence_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,id),
    FOREIGN KEY(workspace_id,reviewer_id) REFERENCES customer_data.membership(workspace_id,id),
    FOREIGN KEY(workspace_id,action_owner) REFERENCES customer_data.membership(workspace_id,id)
);
CREATE UNIQUE INDEX engagement_current_decision ON customer_data.engagement_decision
 (workspace_id,customer_id,engagement_id,workload_id,window_id) WHERE replaced_at IS NULL;

CREATE TABLE customer_data.engagement_operation (
    workspace_id uuid NOT NULL,
    customer_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    recorded_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    engagement_id uuid NOT NULL,
    FOREIGN KEY (workspace_id,customer_id,engagement_id) REFERENCES customer_data.engagement(workspace_id,customer_id,id),
    PRIMARY KEY (workspace_id,customer_id,engagement_id,id),
    actor_id uuid NOT NULL, intent_key uuid NOT NULL, command_hash customer_data.digest NOT NULL,
    epoch customer_data.counter NOT NULL, action customer_data.passage NOT NULL,
    prior_head uuid NOT NULL, next_head uuid NOT NULL, effect_id uuid NOT NULL,
    UNIQUE(workspace_id,customer_id,actor_id,intent_key),
    FOREIGN KEY(workspace_id,actor_id) REFERENCES customer_data.membership(workspace_id,id)
);

-- The protected probe table permits only one exercise. A session setting
-- alone cannot select a different run. Only protected routines owned by
-- the migrator may operate for the listed login roles. Verification and
-- cleanup cannot insert or replace a row, even through a definer routine.
ALTER TABLE customer_data.engagement ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_data.engagement FORCE ROW LEVEL SECURITY;
CREATE POLICY owned ON customer_data.engagement FOR ALL TO turas_migrator
    USING (session_user IN ('turas_fixture','turas_service','turas_consumer','turas_verifier','turas_cleanup')
           AND run_id=(SELECT p.run_id FROM customer_data.probe p WHERE p.kind='exercise')
           AND run_id=customer_data.current_run())
    WITH CHECK (session_user IN ('turas_fixture','turas_service')
           AND run_id=(SELECT p.run_id FROM customer_data.probe p WHERE p.kind='exercise')
           AND run_id=customer_data.current_run());

ALTER TABLE customer_data.engagement_workload ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_data.engagement_workload FORCE ROW LEVEL SECURITY;
CREATE POLICY owned ON customer_data.engagement_workload FOR ALL TO turas_migrator
    USING (session_user IN ('turas_fixture','turas_service','turas_consumer','turas_verifier','turas_cleanup')
           AND run_id=(SELECT p.run_id FROM customer_data.probe p WHERE p.kind='exercise')
           AND run_id=customer_data.current_run())
    WITH CHECK (session_user IN ('turas_fixture')
           AND run_id=(SELECT p.run_id FROM customer_data.probe p WHERE p.kind='exercise')
           AND run_id=customer_data.current_run());

ALTER TABLE customer_data.engagement_assignment ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_data.engagement_assignment FORCE ROW LEVEL SECURITY;
CREATE POLICY owned ON customer_data.engagement_assignment FOR ALL TO turas_migrator
    USING (session_user IN ('turas_fixture','turas_service','turas_consumer','turas_verifier','turas_cleanup')
           AND run_id=(SELECT p.run_id FROM customer_data.probe p WHERE p.kind='exercise')
           AND run_id=customer_data.current_run())
    WITH CHECK (session_user IN ('turas_fixture','turas_service')
           AND run_id=(SELECT p.run_id FROM customer_data.probe p WHERE p.kind='exercise')
           AND run_id=customer_data.current_run());

ALTER TABLE customer_data.engagement_baseline ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_data.engagement_baseline FORCE ROW LEVEL SECURITY;
CREATE POLICY owned ON customer_data.engagement_baseline FOR ALL TO turas_migrator
    USING (session_user IN ('turas_fixture','turas_service','turas_consumer','turas_verifier','turas_cleanup')
           AND run_id=(SELECT p.run_id FROM customer_data.probe p WHERE p.kind='exercise')
           AND run_id=customer_data.current_run())
    WITH CHECK (session_user IN ('turas_fixture')
           AND run_id=(SELECT p.run_id FROM customer_data.probe p WHERE p.kind='exercise')
           AND run_id=customer_data.current_run());

ALTER TABLE customer_data.engagement_objective ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_data.engagement_objective FORCE ROW LEVEL SECURITY;
CREATE POLICY owned ON customer_data.engagement_objective FOR ALL TO turas_migrator
    USING (session_user IN ('turas_fixture','turas_service','turas_consumer','turas_verifier','turas_cleanup')
           AND run_id=(SELECT p.run_id FROM customer_data.probe p WHERE p.kind='exercise')
           AND run_id=customer_data.current_run())
    WITH CHECK (session_user IN ('turas_fixture')
           AND run_id=(SELECT p.run_id FROM customer_data.probe p WHERE p.kind='exercise')
           AND run_id=customer_data.current_run());

ALTER TABLE customer_data.engagement_report ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_data.engagement_report FORCE ROW LEVEL SECURITY;
CREATE POLICY owned ON customer_data.engagement_report FOR ALL TO turas_migrator
    USING (session_user IN ('turas_fixture','turas_service','turas_consumer','turas_verifier','turas_cleanup')
           AND run_id=(SELECT p.run_id FROM customer_data.probe p WHERE p.kind='exercise')
           AND run_id=customer_data.current_run())
    WITH CHECK (session_user IN ('turas_fixture','turas_service')
           AND run_id=(SELECT p.run_id FROM customer_data.probe p WHERE p.kind='exercise')
           AND run_id=customer_data.current_run());

ALTER TABLE customer_data.engagement_entry ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_data.engagement_entry FORCE ROW LEVEL SECURITY;
CREATE POLICY owned ON customer_data.engagement_entry FOR ALL TO turas_migrator
    USING (session_user IN ('turas_fixture','turas_service','turas_consumer','turas_verifier','turas_cleanup')
           AND run_id=(SELECT p.run_id FROM customer_data.probe p WHERE p.kind='exercise')
           AND run_id=customer_data.current_run())
    WITH CHECK (session_user IN ('turas_fixture','turas_service')
           AND run_id=(SELECT p.run_id FROM customer_data.probe p WHERE p.kind='exercise')
           AND run_id=customer_data.current_run());

ALTER TABLE customer_data.engagement_effort ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_data.engagement_effort FORCE ROW LEVEL SECURITY;
CREATE POLICY owned ON customer_data.engagement_effort FOR ALL TO turas_migrator
    USING (session_user IN ('turas_fixture','turas_service','turas_consumer','turas_verifier','turas_cleanup')
           AND run_id=(SELECT p.run_id FROM customer_data.probe p WHERE p.kind='exercise')
           AND run_id=customer_data.current_run())
    WITH CHECK (session_user IN ('turas_fixture','turas_service')
           AND run_id=(SELECT p.run_id FROM customer_data.probe p WHERE p.kind='exercise')
           AND run_id=customer_data.current_run());

ALTER TABLE customer_data.engagement_transfer ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_data.engagement_transfer FORCE ROW LEVEL SECURITY;
CREATE POLICY owned ON customer_data.engagement_transfer FOR ALL TO turas_migrator
    USING (session_user IN ('turas_fixture','turas_service','turas_consumer','turas_verifier','turas_cleanup')
           AND run_id=(SELECT p.run_id FROM customer_data.probe p WHERE p.kind='exercise')
           AND run_id=customer_data.current_run())
    WITH CHECK (session_user IN ('turas_fixture')
           AND run_id=(SELECT p.run_id FROM customer_data.probe p WHERE p.kind='exercise')
           AND run_id=customer_data.current_run());

-- Only record_transfer needs to insert on behalf of the service. Replacement
-- remains fixture-only and service callers have no direct table privileges.
CREATE POLICY record_accepted_transfer ON customer_data.engagement_transfer FOR INSERT TO turas_migrator
    WITH CHECK (session_user='turas_service' AND current_database() IN ('turas_a','turas_b')
           AND replaced_at IS NULL AND run_id=customer_data.current_run()
           AND run_id=(SELECT p.run_id FROM customer_data.probe p WHERE p.kind='exercise'));

ALTER TABLE customer_data.engagement_window ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_data.engagement_window FORCE ROW LEVEL SECURITY;
CREATE POLICY owned ON customer_data.engagement_window FOR ALL TO turas_migrator
    USING (session_user IN ('turas_fixture','turas_service','turas_consumer','turas_verifier','turas_cleanup')
           AND run_id=(SELECT p.run_id FROM customer_data.probe p WHERE p.kind='exercise')
           AND run_id=customer_data.current_run())
    WITH CHECK (session_user IN ('turas_fixture','turas_service','turas_consumer')
           AND run_id=(SELECT p.run_id FROM customer_data.probe p WHERE p.kind='exercise')
           AND run_id=customer_data.current_run());

ALTER TABLE customer_data.engagement_decision ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_data.engagement_decision FORCE ROW LEVEL SECURITY;
CREATE POLICY owned ON customer_data.engagement_decision FOR ALL TO turas_migrator
    USING (session_user IN ('turas_fixture','turas_service','turas_consumer','turas_verifier','turas_cleanup')
           AND run_id=(SELECT p.run_id FROM customer_data.probe p WHERE p.kind='exercise')
           AND run_id=customer_data.current_run())
    WITH CHECK (session_user IN ('turas_fixture','turas_service')
           AND run_id=(SELECT p.run_id FROM customer_data.probe p WHERE p.kind='exercise')
           AND run_id=customer_data.current_run());

ALTER TABLE customer_data.engagement_operation ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_data.engagement_operation FORCE ROW LEVEL SECURITY;
CREATE POLICY owned ON customer_data.engagement_operation FOR ALL TO turas_migrator
    USING (session_user IN ('turas_fixture','turas_service','turas_consumer','turas_verifier','turas_cleanup')
           AND run_id=(SELECT p.run_id FROM customer_data.probe p WHERE p.kind='exercise')
           AND run_id=customer_data.current_run())
    WITH CHECK (session_user IN ('turas_fixture','turas_service')
           AND run_id=(SELECT p.run_id FROM customer_data.probe p WHERE p.kind='exercise')
           AND run_id=customer_data.current_run());

-- Build a reviewed synthetic starting position using existing customer identities.
-- This fixture has no callers in the hosted application.
CREATE FUNCTION customer_data.seed_delivery(w uuid,c uuid,l uuid,a uuid,r uuid,proof uuid,secondary boolean,former uuid DEFAULT NULL,original_contact uuid DEFAULT NULL,next_contact uuid DEFAULT NULL,drill boolean DEFAULT false,slot integer DEFAULT NULL,receiver uuid DEFAULT NULL,other_workload uuid DEFAULT NULL,first_proof uuid DEFAULT NULL,second_proof uuid DEFAULT NULL)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,customer_data,pg_temp AS $$
DECLARE e uuid; b uuid; primary_demo uuid; trial uuid; first_goal uuid:=gen_random_uuid(); second_goal uuid:=gen_random_uuid();
BEGIN
    IF session_user<>'turas_fixture' OR current_database() NOT IN ('turas_a','turas_b') OR a=r
       OR NOT EXISTS (SELECT FROM probe WHERE run_id=current_run() AND kind='exercise')
       OR (slot IS NOT NULL AND (slot NOT BETWEEN 1 AND 52 OR secondary OR drill)) THEN RAISE EXCEPTION 'fixture denied'; END IF;
    INSERT INTO engagement(workspace_id,customer_id,external_ref,title,kind,starts,target,zone,commercial,delivery)
      VALUES(w,c,CASE WHEN other_workload IS NOT NULL THEN 'combined' WHEN slot IS NOT NULL THEN 'scale-'||slot::text WHEN drill THEN 'rollback' WHEN secondary THEN 'supplier' ELSE 'release' END,
      CASE WHEN other_workload IS NOT NULL THEN 'Shared operating baseline' WHEN slot>50 THEN 'Restricted scale marker' WHEN drill THEN 'Restore service' WHEN secondary THEN 'Supplier onboarding' ELSE 'Release readiness' END,
      CASE WHEN secondary THEN 'Partner' ELSE 'FDE' END,'2026-01-01','2027-03-31','UTC','sold','active') RETURNING id INTO e;
    INSERT INTO engagement_workload(workspace_id,customer_id,engagement_id,workload_id) VALUES(w,c,e,l);
    INSERT INTO engagement_assignment(workspace_id,customer_id,engagement_id,workload_id,member_id,responsibility,valid_from,log_work,team_notes,account_lead)
      VALUES(w,c,e,l,a,CASE WHEN secondary THEN 'Reviewer' ELSE 'Lead' END,'2026-01-01',NOT secondary,NOT secondary,true);
    IF secondary AND former IS NOT NULL THEN
      -- Only the live coverage assignment permits the outgoing contact's draft.
      INSERT INTO engagement_assignment(workspace_id,customer_id,engagement_id,workload_id,member_id,responsibility,valid_from,contact_id,team_notes,commitments)
        VALUES(w,c,e,l,former,'Coverage','2026-01-01',original_contact,true,
          jsonb_build_array(jsonb_build_object('day','2026-02-04','action','Check the approval backlog'))),
              (w,c,e,l,former,'Eligible contact','2026-01-01',original_contact,false,NULL),
              (w,c,e,l,r,'Eligible contact','2026-01-01',next_contact,false,NULL);
    END IF;
    INSERT INTO engagement_assignment(workspace_id,customer_id,engagement_id,workload_id,member_id,responsibility,valid_from)
      VALUES(w,c,e,l,r,CASE WHEN secondary THEN 'Lead' ELSE 'Reviewer' END,'2026-01-01');
    IF receiver IS NOT NULL THEN
      IF receiver IN (a,r) OR NOT EXISTS (SELECT FROM membership WHERE (workspace_id,id,run_id)=(w,receiver,current_run())
         AND state='active' AND role='User' FOR SHARE) THEN RAISE EXCEPTION 'invalid successor'; END IF;
      INSERT INTO engagement_assignment(workspace_id,customer_id,engagement_id,workload_id,member_id,responsibility,valid_from)
        VALUES(w,c,e,l,receiver,CASE WHEN other_workload IS NULL THEN 'Receiving operator' ELSE 'Reviewer' END,'2026-01-01');
      IF drill AND other_workload IS NULL THEN
        BEGIN
          INSERT INTO engagement_assignment(workspace_id,customer_id,engagement_id,workload_id,member_id,responsibility,valid_from)
            VALUES(w,c,e,l,a,'Receiving operator','2026-02-01');
          RAISE EXCEPTION 'ambiguous receiving assignment accepted';
        EXCEPTION WHEN unique_violation THEN NULL;
        END;
      END IF;
    END IF;
    IF drill THEN
      IF original_contact IS NOT NULL THEN
        INSERT INTO engagement_assignment(workspace_id,customer_id,engagement_id,workload_id,member_id,responsibility,valid_from,contact_id)
          VALUES(w,c,e,l,a,'Coverage','2026-01-01',original_contact),
                (w,c,e,l,a,'Eligible contact','2026-01-01',original_contact);
      END IF;
      INSERT INTO engagement_baseline(workspace_id,customer_id,engagement_id,accepted_at,evidence_id,outcome,recovery_test,
        initial_value,target_value,unit,period_start,period_end,rule)
        VALUES(w,c,e,'2026-01-01',proof,'Recover independently','Rollback',1,0,'interventions','2026-01-01','2026-06-30','equal')
        RETURNING id INTO b;
      INSERT INTO engagement_objective(workspace_id,customer_id,engagement_id,workload_id,baseline_id,objective_id,title,owner_id,due_day)
        VALUES(w,c,e,l,b,first_goal,'Restore service',a,'2026-02-02'),
              (w,c,e,l,b,second_goal,'Confirm customer operation',a,'2026-02-03');
      RETURN e;
    END IF;
    INSERT INTO engagement_baseline(workspace_id,customer_id,engagement_id,accepted_at,evidence_id,outcome,recovery_test,
      initial_value,target_value,unit,period_start,period_end,rule,denominator,committed_minutes,forecast_minutes,forecast_day)
      VALUES(w,c,e,'2026-01-01',proof,'Recover stalled purchase approvals independently','Manual fallback, reconciliation and restoration',60,15,'minutes','2026-01-01','2027-03-31','weighted',100,CASE WHEN secondary THEN 60 ELSE 480 END,
        CASE WHEN secondary THEN 90 END,CASE WHEN secondary THEN DATE '2026-02-01' END)
      RETURNING id INTO b;
    INSERT INTO engagement_objective(workspace_id,customer_id,engagement_id,workload_id,baseline_id,objective_id,title,owner_id,due_day,weight)
      VALUES(w,c,e,l,b,first_goal,'Document the approval process',a,'2026-01-15',20),
            (w,c,e,l,b,second_goal,'Validate the runbook',a,'2026-02-01',25),
            (w,c,e,l,b,gen_random_uuid(),'Verify escalation',a,'2027-01-15',15),
            (w,c,e,l,b,gen_random_uuid(),'Reconcile outstanding approvals',a,'2027-02-15',20),
            (w,c,e,l,b,gen_random_uuid(),'Verify unassisted recovery',a,'2027-03-31',20);
    IF other_workload IS NOT NULL THEN
      IF other_workload=l OR secondary OR slot IS NOT NULL OR NOT EXISTS (
        SELECT FROM evidence_revision er JOIN scope_member sm ON
          (sm.workspace_id,sm.customer_id,sm.scope_revision_id)=(er.workspace_id,er.customer_id,er.scope_revision_id)
          WHERE (er.workspace_id,er.customer_id,er.id,sm.workload_id)=(w,c,proof,other_workload))
        THEN RAISE EXCEPTION 'missing shared scope'; END IF;
      UPDATE engagement_workload SET recovery_proof_id=first_proof
        WHERE (workspace_id,customer_id,engagement_id,workload_id)=(w,c,e,l);
      INSERT INTO engagement_workload(workspace_id,customer_id,engagement_id,workload_id,recovery_proof_id)
        VALUES(w,c,e,other_workload,second_proof);
      INSERT INTO engagement_assignment(workspace_id,customer_id,engagement_id,workload_id,member_id,responsibility,valid_from)
        VALUES(w,c,e,other_workload,a,'Lead','2026-01-01'),
              (w,c,e,other_workload,r,'Reviewer','2026-01-01');
      INSERT INTO engagement_entry(workspace_id,customer_id,engagement_id,workload_id,author_id,work_day,kind,body)
        VALUES(w,c,e,l,a,'2026-01-03','note','Private shared baseline note');
      UPDATE engagement_objective SET workload_id=other_workload
        WHERE (workspace_id,customer_id,engagement_id,baseline_id,objective_id)=(w,c,e,b,second_goal);
      -- Exercise the real transfer trigger without adding due items to the
      -- separate worker race. The second operator accepted one second later.
      SELECT id INTO STRICT primary_demo FROM handoff_revision
        WHERE (workspace_id,customer_id,evidence_revision_id)=(w,c,first_proof);
      BEGIN
        INSERT INTO engagement_assignment(workspace_id,customer_id,engagement_id,workload_id,member_id,responsibility,valid_from,contact_id)
          VALUES(w,c,e,l,a,'Coverage','2026-01-01',original_contact),
                (w,c,e,l,a,'Eligible contact','2026-01-01',original_contact);
        BEGIN
          INSERT INTO engagement_transfer(workspace_id,customer_id,engagement_id,workload_id,baseline_id,handoff_id,followup_owner,transferred_at)
            VALUES(w,c,e,l,b,primary_demo,a,'2026-02-02T12:00:00Z');
          RAISE EXCEPTION 'premature shared transfer';
        EXCEPTION WHEN raise_exception THEN
          IF SQLERRM<>'handoff unavailable' THEN RAISE; END IF;
        END;
        INSERT INTO engagement_transfer(workspace_id,customer_id,engagement_id,workload_id,baseline_id,handoff_id,followup_owner,transferred_at)
          VALUES(w,c,e,l,b,primary_demo,a,'2026-02-02T12:00:01Z') RETURNING id INTO trial;
        IF (SELECT count(*) FROM engagement_window WHERE transfer_id=trial)<>2 THEN
          RAISE EXCEPTION 'missing shared follow-up';
        END IF;
        RAISE SQLSTATE 'Z9001' USING MESSAGE='discard isolated schedule';
      EXCEPTION WHEN SQLSTATE 'Z9001' THEN NULL;
      END;
    END IF;
    INSERT INTO engagement_report(workspace_id,customer_id,engagement_id,baseline_id,author_id,reviewer_id,
      report_day,health,state,facts) VALUES(w,c,e,b,a,r,CASE WHEN secondary OR other_workload IS NOT NULL THEN DATE '2026-02-02' ELSE DATE '2026-12-21' END,'Blocked','approved',
      jsonb_build_object('complete',jsonb_build_array(first_goal,second_goal),'summary','Runbook validated',
        'blocker','Recovery still requires assistance. Orders remain on hold.',
        'recovery','Operator Rin will schedule an independent drill. Customer proof pending.',
        'decisionDay',CASE WHEN NOT secondary THEN '2026-12-23' ELSE '2026-02-05' END,
        'champion',CASE WHEN NOT secondary THEN 'Operations lead' ELSE 'Procurement lead' END,
        'decision',CASE WHEN NOT secondary THEN 'The sponsor decides whether to resume the release on 23 December 2026 after the customer rollback test.' ELSE 'Sponsor reviews the approval backlog.' END));
    IF secondary THEN
      -- Historical approved recovery whose supporting operator is no longer current.
      INSERT INTO engagement_report(workspace_id,customer_id,engagement_id,baseline_id,author_id,reviewer_id,
        report_day,health,state,facts) VALUES(w,c,e,b,a,r,'2026-02-03','On Track','approved',
        jsonb_build_object('complete',jsonb_build_array(first_goal,second_goal),
          'summary','Withdrawn closure','mode','verified'));
    END IF;
    IF slot IS NOT NULL THEN RETURN e; END IF;
    WITH activity AS (
      INSERT INTO engagement_entry(workspace_id,customer_id,engagement_id,workload_id,author_id,work_day,kind,body)
      SELECT w,c,e,l,a,DATE '2026-02-01'+n,'activity','Validate the approval runbook'
        FROM generate_series(0,CASE WHEN secondary THEN 0 ELSE 99 END) n RETURNING id,work_day
    ) INSERT INTO engagement_effort(workspace_id,customer_id,engagement_id,workload_id,id,minutes)
      SELECT w,c,e,l,id,CASE WHEN secondary THEN 60 WHEN work_day<DATE '2026-02-21' THEN 4 ELSE 5 END FROM activity;
    RETURN e;
END $$;
REVOKE ALL ON FUNCTION customer_data.seed_delivery FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_data.seed_delivery TO turas_fixture;

-- Cleanup runs before the parent workload and evidence rows are removed.
CREATE FUNCTION customer_data.retire_delivery(clean boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,customer_data,pg_temp AS $$
DECLARE retiring_run uuid:=current_run();
BEGIN
    IF current_database() NOT IN ('turas_a','turas_b') OR retiring_run IS NULL OR clean IS NULL
       OR retiring_run='00000000-0000-0000-0000-000000000000'::uuid THEN RETURN false; END IF;
    IF clean THEN
        IF session_user<>'turas_cleanup' OR NOT EXISTS (
            SELECT FROM probe WHERE run_id=retiring_run AND kind='exercise'
        ) THEN RETURN false; END IF;
        DELETE FROM customer_data.engagement_operation WHERE run_id=retiring_run;
        DELETE FROM customer_data.engagement_decision WHERE run_id=retiring_run;
        DELETE FROM customer_data.engagement_window WHERE run_id=retiring_run;
        DELETE FROM customer_data.engagement_transfer WHERE run_id=retiring_run;
        DELETE FROM customer_data.engagement_effort WHERE run_id=retiring_run;
        DELETE FROM customer_data.engagement_entry WHERE run_id=retiring_run;
        DELETE FROM customer_data.engagement_report WHERE run_id=retiring_run;
        DELETE FROM customer_data.engagement_objective WHERE run_id=retiring_run;
        DELETE FROM customer_data.engagement_baseline WHERE run_id=retiring_run;
        DELETE FROM customer_data.engagement_assignment WHERE run_id=retiring_run;
        DELETE FROM customer_data.engagement_workload WHERE run_id=retiring_run;
        DELETE FROM customer_data.engagement WHERE run_id=retiring_run;
    ELSIF session_user NOT IN ('turas_cleanup','turas_verifier') THEN RETURN false;
    END IF;
    RETURN NOT EXISTS (
        SELECT 1 FROM customer_data.engagement_operation WHERE run_id=retiring_run UNION ALL
        SELECT 1 FROM customer_data.engagement_decision WHERE run_id=retiring_run UNION ALL
        SELECT 1 FROM customer_data.engagement_window WHERE run_id=retiring_run UNION ALL
        SELECT 1 FROM customer_data.engagement_transfer WHERE run_id=retiring_run UNION ALL
        SELECT 1 FROM customer_data.engagement_effort WHERE run_id=retiring_run UNION ALL
        SELECT 1 FROM customer_data.engagement_entry WHERE run_id=retiring_run UNION ALL
        SELECT 1 FROM customer_data.engagement_report WHERE run_id=retiring_run UNION ALL
        SELECT 1 FROM customer_data.engagement_objective WHERE run_id=retiring_run UNION ALL
        SELECT 1 FROM customer_data.engagement_baseline WHERE run_id=retiring_run UNION ALL
        SELECT 1 FROM customer_data.engagement_assignment WHERE run_id=retiring_run UNION ALL
        SELECT 1 FROM customer_data.engagement_workload WHERE run_id=retiring_run UNION ALL
        SELECT 1 FROM customer_data.engagement WHERE run_id=retiring_run
    );
END $$;
REVOKE ALL ON FUNCTION customer_data.retire_delivery FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_data.retire_delivery TO turas_cleanup,turas_verifier;

-- Scope and lock before selecting any report, reading an intent or releasing a note.
-- Resolve the exact agreed test through the current scope, operator and handoff.
-- Called only after authorizing the baseline evidence for this workload.
CREATE FUNCTION customer_data.workload_recovery(w uuid,c uuid,e uuid,l uuid,b uuid,as_of date DEFAULT NULL,exact_handoff uuid DEFAULT NULL,internal_proof boolean DEFAULT false,cutoff timestamptz DEFAULT NULL)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,customer_data,pg_temp AS $$
 SELECT EXISTS (
   SELECT FROM engagement_baseline base JOIN engagement delivery ON
     (delivery.workspace_id,delivery.customer_id,delivery.id)=(w,c,e)
   JOIN engagement_workload part ON (part.workspace_id,part.customer_id,part.engagement_id,part.workload_id)=(w,c,e,l)
   JOIN evidence_revision basis ON (basis.workspace_id,basis.customer_id,basis.id)=(w,c,base.evidence_id)
   JOIN evidence anchor ON (anchor.workspace_id,anchor.customer_id,anchor.head_revision_id)=(w,c,basis.id)
   JOIN handoff_revision h ON
     (h.workspace_id,h.customer_id,h.scope_revision_id,h.acceptance_test)=
     (base.workspace_id,base.customer_id,basis.scope_revision_id,base.recovery_test)
   JOIN evidence_revision er ON (er.workspace_id,er.customer_id,er.id,er.scope_revision_id)=
     (w,c,h.evidence_revision_id,h.scope_revision_id)
     AND er.id=coalesce(part.recovery_proof_id, CASE WHEN NOT EXISTS (SELECT FROM engagement_workload other
        WHERE (other.workspace_id,other.customer_id,other.engagement_id)=(w,c,e) AND other.workload_id<>l)
        THEN base.evidence_id END)
   JOIN evidence ev ON (ev.workspace_id,ev.customer_id,ev.head_revision_id)=(w,c,er.id)
   JOIN handoff p ON (p.workspace_id,p.customer_id,p.head_revision_id)=(w,c,h.id)
   JOIN capability_scope cs ON (cs.workspace_id,cs.customer_id,cs.head_revision_id)=(w,c,h.scope_revision_id)
   JOIN scope_member sm ON (sm.workspace_id,sm.customer_id,sm.scope_revision_id,sm.workload_id)=(w,c,h.scope_revision_id,l)
   JOIN team team_head ON (team_head.workspace_id,team_head.customer_id,team_head.id,team_head.head_revision_id)=
     (w,c,sm.team_id,sm.team_revision_id)
   JOIN workload work_head ON (work_head.workspace_id,work_head.customer_id,work_head.id,work_head.head_revision_id)=
     (w,c,l,sm.workload_revision_id)
   JOIN workload_revision wr ON (wr.workspace_id,wr.customer_id,wr.id,wr.operating_owner_id)=
     (w,c,sm.workload_revision_id,h.operator_id)
   JOIN relationship_revision r ON (r.workspace_id,r.customer_id,r.id,r.team_id)=(w,c,h.operator_id,sm.team_id)
   JOIN relationship link ON (link.workspace_id,link.customer_id,link.head_revision_id)=(w,c,r.id)
   JOIN relationship_revision lead_role ON (lead_role.workspace_id,lead_role.customer_id,lead_role.id)=(w,c,h.delivery_lead_id)
   JOIN relationship lead_link ON (lead_link.workspace_id,lead_link.customer_id,lead_link.head_revision_id)=(w,c,lead_role.id)
   WHERE (base.workspace_id,base.customer_id,base.engagement_id,base.id)=(w,c,e,b)
    AND base.superseded_at IS NULL AND base.accepted_at<=h.exercised_at
    AND (exact_handoff IS NULL OR h.id=exact_handoff)
    AND base.run_id=current_run() AND h.delivery_state='complete'
    AND (basis.expires_at IS NULL OR basis.expires_at>clock_timestamp())
    AND NOT EXISTS (SELECT FROM evidence_tombstone x WHERE (x.workspace_id,x.customer_id,x.revision_id)=(w,c,basis.id))
    AND (SELECT s.state='admitted' AND (internal_proof OR s.approved_audience='delivery') FROM evidence_state s WHERE (s.workspace_id,s.customer_id,s.revision_id)=(w,c,basis.id)
         ORDER BY s.generation DESC LIMIT 1)
    AND (er.expires_at IS NULL OR er.expires_at>clock_timestamp())
    AND NOT EXISTS (SELECT FROM evidence_tombstone x WHERE (x.workspace_id,x.customer_id,x.revision_id)=(w,c,er.id))
    AND (SELECT s.state='admitted' AND (internal_proof OR s.approved_audience='delivery') FROM evidence_state s WHERE (s.workspace_id,s.customer_id,s.revision_id)=(w,c,er.id)
         ORDER BY s.generation DESC LIMIT 1)
    AND h.exercise_kind='recovery' AND h.result='passed' AND h.fde_intervention IS FALSE
    AND r.role='operator' AND r.valid_from<=h.exercised_at AND (r.valid_to IS NULL OR r.valid_to>clock_timestamp())
    AND lead_role.valid_from<=h.exercised_at AND (lead_role.valid_to IS NULL OR lead_role.valid_to>clock_timestamp())
    AND (h.delivery_mode='customer-led' OR (lead_role.role='delivery-lead'
      AND lead_role.parent_id<>r.parent_id AND lead_role.party_ref<>r.party_ref))
    AND h.operator_id=h.performer_id AND h.operator_id=h.accepted_by
    AND h.exercised_at<=h.accepted_at AND h.accepted_at<=clock_timestamp()
    AND (cutoff IS NULL OR h.accepted_at<=cutoff)
    AND (as_of IS NULL OR (h.accepted_at AT TIME ZONE delivery.zone)::date<=as_of)
    FOR SHARE OF p,cs,link,lead_link,ev,team_head,work_head,part,anchor
 )
$$;
REVOKE ALL ON FUNCTION customer_data.workload_recovery FROM PUBLIC;

-- A single successful demonstration cannot close the other workloads.
CREATE FUNCTION customer_data.verified_recovery(w uuid,c uuid,e uuid,l uuid,b uuid,as_of date DEFAULT NULL,exact_handoff uuid DEFAULT NULL,internal_proof boolean DEFAULT false,cutoff timestamptz DEFAULT NULL)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,customer_data,pg_temp AS $$
 SELECT workload_recovery(w,c,e,l,b,as_of,exact_handoff,internal_proof,cutoff) AND NOT EXISTS (
   SELECT FROM engagement_workload x
   WHERE (x.workspace_id,x.customer_id,x.engagement_id)=(w,c,e) AND x.workload_id<>l
     AND NOT workload_recovery(w,c,e,x.workload_id,b,as_of,NULL,internal_proof,cutoff)
 )
$$;
REVOKE ALL ON FUNCTION customer_data.verified_recovery FROM PUBLIC;

-- A contact change never grants membership. Once coverage is managed, a lapse
-- must hold routing, including prior leases. A historical transfer without a
-- contact rotation still uses its independently accepted follow-up owner.
CREATE FUNCTION customer_data.coverage_live(w uuid,c uuid,e uuid,l uuid,member uuid)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,customer_data,pg_temp AS $$
 SELECT EXISTS (
   SELECT FROM engagement_assignment a
   JOIN engagement_assignment roster ON
     (roster.workspace_id,roster.customer_id,roster.engagement_id,roster.workload_id,roster.member_id,roster.contact_id)=
     (w,c,e,l,member,a.contact_id)
   JOIN relationship_revision r ON (r.workspace_id,r.customer_id,r.id)=(w,c,a.contact_id)
   JOIN relationship p ON (p.workspace_id,p.customer_id,p.head_revision_id)=(w,c,r.id)
   JOIN membership m ON (m.workspace_id,m.id)=(w,member)
   WHERE (a.workspace_id,a.customer_id,a.engagement_id,a.workload_id,a.member_id)=(w,c,e,l,member)
     AND a.responsibility='Coverage' AND a.valid_from<=clock_timestamp()
     AND (a.valid_to IS NULL OR a.valid_to>clock_timestamp())
     AND roster.responsibility='Eligible contact' AND roster.valid_from<=clock_timestamp()
     AND (roster.valid_to IS NULL OR roster.valid_to>clock_timestamp())
     AND m.state='active' AND m.role IN ('Admin','User')
     AND r.role IN ('TAM','strategic-owner') AND r.valid_from<=clock_timestamp()
     AND (r.valid_to IS NULL OR r.valid_to>clock_timestamp())
     FOR SHARE OF a,roster,p,m
 )
$$;
REVOKE ALL ON FUNCTION customer_data.coverage_live FROM PUBLIC;

CREATE FUNCTION customer_data.delivery_frame(c uuid,e uuid,l uuid,k uuid,details boolean DEFAULT true)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,customer_data,pg_temp AS $$
DECLARE auth record; item engagement%ROWTYPE; b engagement_baseline%ROWTYPE; proof evidence_revision%ROWTYPE;
    report engagement_report%ROWTYPE; internal boolean; today date; assignment engagement_assignment%ROWTYPE;
    linked uuid; locked_heads integer; peer engagement_assignment%ROWTYPE; common_duty boolean:=true;
BEGIN
    IF session_user<>'turas_service' OR current_database() NOT IN ('turas_a','turas_b')
       OR current_run() IS NULL OR NOT EXISTS (
         SELECT FROM probe WHERE run_id=current_run() AND kind='exercise'
       ) THEN RETURN NULL; END IF;
    SELECT * INTO auth FROM account_bindings(ARRAY[c],NULL);
    IF NOT FOUND OR auth.active IS NOT TRUE OR auth.customer IS DISTINCT FROM c
       OR auth.purpose IS DISTINCT FROM 'delivery' OR auth.destination NOT IN ('profile','conversation')
       OR auth.role NOT IN ('Admin','User','Partner') OR auth.audience NOT IN ('internal','delivery')
       THEN RETURN NULL; END IF;
    internal:=auth.audience='internal' AND auth.role IN ('Admin','User');
    SELECT * INTO item FROM engagement WHERE (workspace_id,customer_id,id)=(auth.workspace,c,e)
        AND delivery='active' FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT * INTO assignment FROM engagement_assignment WHERE (workspace_id,customer_id,engagement_id,workload_id,member_id)=
      (auth.workspace,c,e,l,auth.actor) AND responsibility<>'Eligible contact'
      AND (responsibility<>'Coverage' OR coverage_live(auth.workspace,c,e,l,auth.actor)) AND valid_from<=clock_timestamp()
      AND (valid_to IS NULL OR valid_to>clock_timestamp())
      ORDER BY (responsibility IN ('Lead','Reviewer')) DESC,valid_from DESC,id DESC LIMIT 1 FOR SHARE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    today:=(clock_timestamp() AT TIME ZONE item.zone)::date;
    SELECT * INTO b FROM engagement_baseline WHERE (workspace_id,customer_id,engagement_id)=(auth.workspace,c,e)
      AND accepted_at<=clock_timestamp() AND superseded_at IS NULL FOR SHARE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT er.* INTO proof FROM evidence_revision er
      JOIN evidence ev ON (ev.workspace_id,ev.customer_id,ev.head_revision_id)=(er.workspace_id,er.customer_id,er.id)
      JOIN capability_scope cs ON (cs.workspace_id,cs.customer_id,cs.id,cs.head_revision_id)=
          (er.workspace_id,er.customer_id,er.scope_id,er.scope_revision_id)
      JOIN scope_member sm ON (sm.workspace_id,sm.customer_id,sm.scope_revision_id,sm.workload_id)=
          (er.workspace_id,er.customer_id,er.scope_revision_id,l)
      WHERE (er.workspace_id,er.customer_id,er.id)=(auth.workspace,c,b.evidence_id)
        AND (er.expires_at IS NULL OR er.expires_at>clock_timestamp())
        AND NOT EXISTS (SELECT FROM evidence_tombstone t WHERE
          (t.workspace_id,t.customer_id,t.revision_id)=(auth.workspace,c,er.id)) FOR SHARE OF ev,cs;
    IF NOT FOUND OR NOT EXISTS (SELECT FROM evidence_state s WHERE
      (s.workspace_id,s.customer_id,s.revision_id)=(auth.workspace,c,b.evidence_id)
      AND s.state='admitted' AND (internal OR s.approved_audience='delivery')
      AND NOT EXISTS (SELECT FROM evidence_state n WHERE
        (n.workspace_id,n.customer_id,n.revision_id)=(s.workspace_id,s.customer_id,s.revision_id)
        AND n.generation>s.generation)) THEN RETURN NULL; END IF;
    -- Evidence follows the authorized audience. Notes additionally require a profile grant.
    internal:=internal AND assignment.team_notes AND auth.destination='profile';
    -- A scope revision alone does not establish that its team or workload
    -- is still current. Lock all heads until the scoped transaction ends.
    PERFORM FROM scope_member sm JOIN team th ON
      (th.workspace_id,th.customer_id,th.id,th.head_revision_id)=(auth.workspace,c,sm.team_id,sm.team_revision_id)
      JOIN workload wh ON (wh.workspace_id,wh.customer_id,wh.id,wh.head_revision_id)=
        (auth.workspace,c,sm.workload_id,sm.workload_revision_id)
      WHERE (sm.workspace_id,sm.customer_id,sm.scope_revision_id)=(auth.workspace,c,proof.scope_revision_id)
      ORDER BY th.id,wh.id FOR SHARE OF th,wh;
    GET DIAGNOSTICS locked_heads = ROW_COUNT;
    IF locked_heads=0 OR locked_heads<>(SELECT count(*) FROM scope_member sm WHERE
      (sm.workspace_id,sm.customer_id,sm.scope_revision_id)=(auth.workspace,c,proof.scope_revision_id))
      THEN RETURN NULL; END IF;
    -- A shared baseline is one denominator. Require a current assignment and
    -- the same approved scope for each linked workload before disclosing it.
    FOR linked IN SELECT workload_id FROM engagement_workload
        WHERE (workspace_id,customer_id,engagement_id)=(auth.workspace,c,e)
          AND workload_id<>l ORDER BY workload_id FOR SHARE LOOP
      IF NOT EXISTS (SELECT FROM scope_member sm WHERE
        (sm.workspace_id,sm.customer_id,sm.scope_revision_id,sm.workload_id)=
          (auth.workspace,c,proof.scope_revision_id,linked)) THEN RETURN NULL; END IF;
      SELECT * INTO peer FROM engagement_assignment x WHERE
        (x.workspace_id,x.customer_id,x.engagement_id,x.workload_id,x.member_id)=
          (auth.workspace,c,e,linked,auth.actor)
        AND x.responsibility<>'Eligible contact'
        AND (x.responsibility<>'Coverage' OR coverage_live(auth.workspace,c,e,linked,auth.actor))
        AND x.valid_from<=clock_timestamp() AND (x.valid_to IS NULL OR x.valid_to>clock_timestamp())
        ORDER BY (x.responsibility IN ('Lead','Reviewer')) DESC,x.valid_from DESC,x.id DESC LIMIT 1 FOR SHARE;
      IF NOT FOUND THEN RETURN NULL; END IF;
      internal:=internal AND peer.team_notes;
      common_duty:=common_duty AND peer.responsibility=assignment.responsibility;
    END LOOP;
    SELECT * INTO report FROM engagement_report WHERE (workspace_id,customer_id,engagement_id,baseline_id)=
      (auth.workspace,c,e,b.id) AND state='approved' AND report_day<=today
      ORDER BY report_day DESC,recorded_at DESC,id DESC LIMIT 1;
    IF report.facts->>'mode'='verified' AND NOT verified_recovery(auth.workspace,c,e,l,b.id,report.report_day,internal_proof=>auth.audience='internal' AND auth.role IN ('Admin','User')) THEN
      -- Do not silently restore an older report when a later decision loses support.
      report:=NULL;
    END IF;
    RETURN jsonb_build_object('commonDuty',CASE WHEN common_duty THEN assignment.responsibility END,'sold',CASE WHEN auth.audience='internal' AND auth.destination='profile'
      THEN item.commercial='sold' END,'head',item.head,'title',item.title,'team',item.kind,'start',item.starts,
      'target',item.target,'today',today,'goal',b.outcome,'rule',b.rule,'denominator',b.denominator,
      'initial',b.initial_value,'targetValue',b.target_value,'unit',b.unit,
      'proof',concat('Accepted baseline · ',proof.claim_kind,' · revision ',proof.number),
      'observed',(proof.observed_at AT TIME ZONE 'UTC')::date,'recoveryTest',b.recovery_test,
      'verified',coalesce(report.facts->>'mode'='verified',false),
      'forecast',CASE WHEN b.forecast_day<=report.report_day THEN b.forecast_minutes END,
      'forecastDay',CASE WHEN b.forecast_day<=report.report_day THEN b.forecast_day END,
      'lead',(SELECT CASE WHEN count(*)=1 THEN CASE WHEN bool_and(x.member_id=auth.actor)
         THEN 'You' ELSE 'Delivery lead' END ELSE 'Lead unavailable' END
         FROM engagement_assignment x JOIN membership m ON (m.workspace_id,m.id)=(x.workspace_id,x.member_id)
         WHERE (x.workspace_id,x.customer_id,x.engagement_id,x.workload_id)=(auth.workspace,c,e,l)
           AND x.responsibility='Lead' AND m.state='active' AND x.valid_from<=clock_timestamp()
           AND (x.valid_to IS NULL OR x.valid_to>clock_timestamp())),
      -- Commitments stay within the current handoff. The prior holder's
      -- revision is retained for audit but cannot supply today's contact.
      'coverage',CASE WHEN details AND auth.destination='profile' AND auth.audience='internal'
         AND auth.role IN ('Admin','User') THEN (
         SELECT jsonb_build_object('kind',CASE WHEN r.role='TAM' THEN 'TAM' ELSE 'account contact' END,
           'own',x.member_id=auth.actor,'commitments',x.commitments)
         FROM engagement_assignment x JOIN relationship_revision r ON
           (r.workspace_id,r.customer_id,r.id)=(x.workspace_id,x.customer_id,x.contact_id)
         WHERE (x.workspace_id,x.customer_id,x.engagement_id,x.workload_id)=(auth.workspace,c,e,l)
           AND x.responsibility='Coverage' AND (assignment.account_lead OR x.member_id=auth.actor)
           AND x.valid_from<=clock_timestamp() AND (x.valid_to IS NULL OR x.valid_to>clock_timestamp())
           AND x.commitments IS NOT NULL AND coverage_live(auth.workspace,c,e,l,x.member_id)
         FOR SHARE OF x
      ) END,
      -- Prior actions do not establish current ownership or completion.
      'priorActions',CASE WHEN details AND auth.audience='internal' AND auth.role IN ('Admin','User')
        AND EXISTS (SELECT FROM engagement_assignment a
          WHERE (a.workspace_id,a.customer_id,a.engagement_id,a.workload_id)=(auth.workspace,c,e,l)
            AND a.responsibility='Coverage' AND a.valid_to IS NULL AND a.valid_from<=clock_timestamp()
            AND (assignment.account_lead OR a.member_id=auth.actor)
            AND coverage_live(auth.workspace,c,e,l,a.member_id)) THEN (
        SELECT jsonb_agg(x.action ORDER BY x.valid_to DESC,x.id DESC,x.position) FROM (
          SELECT entry.action,a.valid_to,a.id,entry.position FROM engagement_assignment a
          CROSS JOIN LATERAL jsonb_array_elements(a.commitments) WITH ORDINALITY entry(action,position)
          WHERE (workspace_id,customer_id,engagement_id,workload_id)=(auth.workspace,c,e,l)
            AND responsibility='Coverage' AND valid_to<=clock_timestamp() AND commitments IS NOT NULL
          ORDER BY a.valid_to DESC,a.id DESC,entry.position LIMIT 20
        ) x) END,
      'returnedDay',CASE WHEN details AND auth.audience='internal' AND auth.role IN ('Admin','User') THEN (
        SELECT max(r.decision_day) FROM engagement_report r
        WHERE (r.workspace_id,r.customer_id,r.engagement_id,r.baseline_id)=(auth.workspace,c,e,b.id)
          AND auth.actor IN (r.author_id,r.reviewer_id) AND r.state='returned'
          AND r.decision_day<=today AND r.recorded_at>report.recorded_at) END,
      'previous',CASE WHEN details AND report.facts->>'decision' IS NULL AND report.facts->>'champion' IS NULL THEN (
        SELECT jsonb_build_object('day',r.report_day,'decision',r.facts->>'decision',
          'decisionDay',r.facts->>'decisionDay','champion',r.facts->>'champion')
        FROM engagement_report r
        WHERE (r.workspace_id,r.customer_id,r.engagement_id,r.baseline_id)=(auth.workspace,c,e,b.id)
          AND r.state='approved' AND r.report_day<report.report_day
          AND (r.facts->>'decision' IS NOT NULL OR r.facts->>'champion' IS NOT NULL)
          AND (r.facts->>'mode' IS DISTINCT FROM 'verified' OR verified_recovery(auth.workspace,c,e,l,b.id,r.report_day,internal_proof=>auth.audience='internal' AND auth.role IN ('Admin','User')))
        ORDER BY r.report_day DESC,r.recorded_at DESC,r.id DESC LIMIT 1) END,
      'history',CASE WHEN details AND auth.destination='profile' THEN
        (SELECT jsonb_agg(jsonb_build_object('revision',recent.id,'day',recent.report_day,'health',recent.health,
          'summary',recent.facts->>'summary','current',coalesce(recent.id=report.id,false))
          ORDER BY recent.report_day DESC,recent.recorded_at DESC,recent.id DESC) FROM (
          SELECT r.id,r.report_day,r.health,r.facts,r.recorded_at FROM engagement_report r
          WHERE (r.workspace_id,r.customer_id,r.engagement_id,r.baseline_id)=(auth.workspace,c,e,b.id)
            AND r.state='approved' AND r.report_day<=today AND
              (r.facts->>'mode' IS DISTINCT FROM 'verified' OR verified_recovery(auth.workspace,c,e,l,b.id,r.report_day,internal_proof=>auth.audience='internal' AND auth.role IN ('Admin','User')))
          ORDER BY r.report_day DESC,r.recorded_at DESC,r.id DESC LIMIT 20
        ) recent) END,
      'reportId',report.id,'startPeriod',b.period_start,'endPeriod',b.period_end,
      'role',auth.role,'canLog',assignment.log_work AND auth.destination='profile','commitment',b.committed_minutes,'internal',internal,'day',report.report_day,'health',report.health,
      'summary',report.facts->>'summary','blocker',report.facts->>'blocker','recovery',concat_ws(' · ',report.facts->>'mode',report.facts->>'recovery',report.facts->>'decision'),
      'decision',report.facts->>'decision','decisionDay',report.facts->>'decisionDay','champion',report.facts->>'champion',
      'objectives',CASE WHEN report.id IS NOT NULL THEN (SELECT jsonb_agg(jsonb_build_object('id',o.objective_id,'weight',o.weight,
        'title',o.title,'due',o.due_day,'owner',CASE WHEN o.owner_id=auth.actor THEN 'You'
          ELSE coalesce((SELECT CASE WHEN x.responsibility='Lead' THEN 'Delivery lead' ELSE 'Reviewer' END
            FROM engagement_assignment x JOIN membership m ON (m.workspace_id,m.id)=(x.workspace_id,x.member_id)
            WHERE (x.workspace_id,x.customer_id,x.engagement_id,x.workload_id,x.member_id)=(auth.workspace,c,e,o.workload_id,o.owner_id)
              AND x.responsibility IN ('Lead','Reviewer') AND m.state='active' AND x.valid_from<=clock_timestamp()
              AND (x.valid_to IS NULL OR x.valid_to>clock_timestamp()) ORDER BY x.valid_from DESC,x.id DESC LIMIT 1),
            'Owner unavailable') END,'complete',(report.facts->'complete') ? o.objective_id::text)
        ORDER BY o.due_day,o.id) FROM engagement_objective o WHERE
        (o.workspace_id,o.customer_id,o.engagement_id,o.baseline_id)=(auth.workspace,c,e,b.id)) END,
      'entries',(SELECT jsonb_agg(jsonb_build_object('id',x.id,'day',x.work_day,'kind',x.kind,'work',x.body,
        'diagnosis',x.diagnosis,'solution',x.solution,'result',x.result,'minutes',t.minutes,'own',x.author_id=auth.actor)
        ORDER BY x.work_day DESC,x.recorded_at DESC,x.id DESC)
        FROM engagement_entry x LEFT JOIN engagement_effort t USING(workspace_id,customer_id,engagement_id,workload_id,id)
        WHERE (x.workspace_id,x.customer_id,x.engagement_id)=(auth.workspace,c,e)
          AND (internal OR x.kind='activity')),
      'prior',(SELECT jsonb_build_object('key',intent_key,'digest',command_hash,'effect',effect_id)
        FROM engagement_operation op WHERE (op.workspace_id,op.customer_id,op.engagement_id,op.actor_id,op.intent_key)=
          (auth.workspace,c,e,auth.actor,k) AND op.epoch=auth.access
          AND auth.destination='profile' AND (op.action='activity' OR (internal AND op.action='note'))
          AND EXISTS (SELECT FROM engagement_entry x WHERE (x.workspace_id,x.customer_id,x.engagement_id,x.workload_id,x.id)=
            (auth.workspace,c,e,l,op.effect_id))));
END $$;
REVOKE ALL ON FUNCTION customer_data.delivery_frame FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_data.delivery_frame TO turas_service;

CREATE FUNCTION customer_data.append_delivery(c uuid,e uuid,l uuid,k uuid,prior uuid,h customer_data.digest,
    category text,d date,body_text text,minutes_spent integer,diagnosis_text text,solution_text text,result_text text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,customer_data,pg_temp AS $$
DECLARE auth record; frame jsonb; effect uuid:=gen_random_uuid(); successor uuid:=gen_random_uuid();
BEGIN
    IF session_user<>'turas_service' OR k IS NULL OR prior IS NULL OR h IS NULL
       OR d IS NULL OR NOT isfinite(d) OR body_text IS NULL OR body_text !~ '[^[:space:]]'
       OR category IS NULL OR category NOT IN ('note','activity') THEN RETURN false; END IF;
    frame:=delivery_frame(c,e,l,k);
    IF frame IS NULL OR (frame->>'head')::uuid IS DISTINCT FROM prior
       OR frame->'prior' IS DISTINCT FROM 'null'::jsonb
       OR d NOT BETWEEN (frame->>'start')::date AND (frame->>'today')::date THEN RETURN false; END IF;
    IF category='note' THEN
        IF frame->>'internal' IS DISTINCT FROM 'true' OR d IS DISTINCT FROM (frame->>'today')::date
           OR length(body_text)>2000 OR num_nonnulls(minutes_spent,diagnosis_text,solution_text,result_text)<>0
           THEN RETURN false; END IF;
    ELSIF frame->>'canLog' IS DISTINCT FROM 'true' OR length(body_text)>750
       OR minutes_spent IS NULL OR minutes_spent NOT BETWEEN 1 AND 1440
       OR greatest(length(diagnosis_text),length(solution_text),length(result_text))>3000
       THEN RETURN false;
    END IF;
    SELECT * INTO auth FROM account_bindings(ARRAY[c],NULL);
    IF NOT FOUND OR auth.destination IS DISTINCT FROM 'profile' OR auth.active IS NOT TRUE
       OR auth.customer IS DISTINCT FROM c THEN RETURN false; END IF;
    INSERT INTO engagement_entry(workspace_id,customer_id,engagement_id,workload_id,id,author_id,work_day,
      kind,body,diagnosis,solution,result)
      VALUES(auth.workspace,c,e,l,effect,auth.actor,d,category,body_text,diagnosis_text,solution_text,result_text);
    IF category='activity' THEN
      INSERT INTO engagement_effort(workspace_id,customer_id,engagement_id,workload_id,id,minutes)
        VALUES(auth.workspace,c,e,l,effect,minutes_spent);
    END IF;
    INSERT INTO engagement_operation(workspace_id,customer_id,engagement_id,actor_id,intent_key,command_hash,
        epoch,action,prior_head,next_head,effect_id)
      VALUES(auth.workspace,c,e,auth.actor,k,h,auth.access,category,prior,successor,effect);
    UPDATE engagement SET head=successor WHERE (workspace_id,customer_id,id,head)=(auth.workspace,c,e,prior);
    IF NOT FOUND THEN RAISE EXCEPTION 'stale delivery'; END IF;
    RETURN true;
END $$;
REVOKE ALL ON FUNCTION customer_data.append_delivery FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_data.append_delivery TO turas_service;

-- One confirmed transfer creates exactly two obligations. Reassignment never
-- changes the original calendar and replacement cannot erase overdue work.
CREATE FUNCTION customer_data.schedule_transfer() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,customer_data,pg_temp AS $$
DECLARE tz text;
BEGIN
    IF TG_OP='UPDATE' THEN
        IF OLD.replaced_at IS NOT NULL OR NEW.replaced_at IS NULL
           OR (to_jsonb(OLD)-'replaced_at')<>(to_jsonb(NEW)-'replaced_at') THEN
            RAISE EXCEPTION 'immutable transfer';
        END IF;
        UPDATE engagement_window SET generation=generation+1,lease_until=NULL,
          superseded=due_at>NEW.replaced_at
        WHERE (workspace_id,customer_id,engagement_id,workload_id,transfer_id)=
          (NEW.workspace_id,NEW.customer_id,NEW.engagement_id,NEW.workload_id,NEW.id)
          AND due_event IS NULL;
        RETURN NEW;
    END IF;
    SELECT zone INTO STRICT tz FROM engagement WHERE (workspace_id,customer_id,id)=
      (NEW.workspace_id,NEW.customer_id,NEW.engagement_id) FOR SHARE;
    IF NEW.replaced_at IS NOT NULL OR NEW.transferred_at>clock_timestamp() THEN
        RAISE EXCEPTION 'invalid transfer date';
    END IF;
    PERFORM 1 FROM handoff_revision h
      JOIN handoff p ON (p.workspace_id,p.customer_id,p.head_revision_id)=(h.workspace_id,h.customer_id,h.id)
      JOIN scope_member sm ON (sm.workspace_id,sm.customer_id,sm.scope_revision_id,sm.workload_id)=
        (h.workspace_id,h.customer_id,h.scope_revision_id,NEW.workload_id)
      JOIN engagement_baseline b ON (b.workspace_id,b.customer_id,b.engagement_id,b.id)=
        (h.workspace_id,h.customer_id,NEW.engagement_id,NEW.baseline_id)
      JOIN membership m ON (m.workspace_id,m.id)=(h.workspace_id,NEW.followup_owner)
      WHERE (h.workspace_id,h.customer_id,h.id)=(NEW.workspace_id,NEW.customer_id,NEW.handoff_id)
        AND h.result='passed' AND h.fde_intervention IS FALSE AND h.performer_id=h.operator_id
        AND h.exercise_kind='recovery' AND h.acceptance_test=b.recovery_test
        AND h.accepted_by=h.operator_id AND h.exercised_at<=h.accepted_at AND h.exercised_at<=NEW.transferred_at
        AND h.accepted_at<=NEW.transferred_at AND h.delivery_state='complete'
        AND b.accepted_at<=NEW.transferred_at AND b.superseded_at IS NULL
        AND m.state='active' FOR SHARE OF p,b,m;
    IF NOT FOUND OR NOT verified_recovery(NEW.workspace_id,NEW.customer_id,NEW.engagement_id,NEW.workload_id,NEW.baseline_id,exact_handoff=>NEW.handoff_id,cutoff=>NEW.transferred_at)
      OR NOT coverage_live(NEW.workspace_id,NEW.customer_id,NEW.engagement_id,NEW.workload_id,NEW.followup_owner)
      THEN RAISE EXCEPTION 'handoff unavailable'; END IF;
    INSERT INTO engagement_window(workspace_id,customer_id,engagement_id,workload_id,transfer_id,days,due_at,owner_id)
      SELECT NEW.workspace_id,NEW.customer_id,NEW.engagement_id,NEW.workload_id,NEW.id,offset_days,
        (((NEW.transferred_at AT TIME ZONE tz)::date+offset_days)::timestamp AT TIME ZONE tz),NEW.followup_owner
        FROM (VALUES(30),(90)) offsets(offset_days);
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION customer_data.schedule_transfer FROM PUBLIC;
CREATE TRIGGER delivery_schedule AFTER INSERT OR UPDATE ON customer_data.engagement_transfer
  FOR EACH ROW EXECUTE FUNCTION customer_data.schedule_transfer();

-- The job learns opaque work identifiers only. No account content or
-- sensitive destination is copied to the dispatch receipt.
CREATE FUNCTION customer_data.claim_windows(batch integer)
RETURNS TABLE(window_id uuid,lease_generation integer)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,customer_data,pg_temp AS $$
    WITH due AS (
      SELECT w.workspace_id,w.customer_id,w.engagement_id,w.workload_id,w.id FROM engagement_window w
        JOIN membership m ON (m.workspace_id,m.id)=(w.workspace_id,w.owner_id)
        JOIN engagement_transfer t ON (t.workspace_id,t.customer_id,t.engagement_id,t.workload_id,t.id)=
          (w.workspace_id,w.customer_id,w.engagement_id,w.workload_id,w.transfer_id)
      WHERE session_user IN ('turas_consumer','turas_fixture') AND current_database() IN ('turas_a','turas_b')
        AND EXISTS (SELECT FROM probe WHERE kind='exercise' AND run_id=current_run())
        AND w.run_id=current_run() AND m.run_id=w.run_id AND t.run_id=w.run_id AND m.state='active'
        AND coverage_live(w.workspace_id,w.customer_id,w.engagement_id,w.workload_id,w.owner_id) AND w.due_event IS NULL AND NOT w.superseded
        AND w.due_at<=statement_timestamp() AND (t.replaced_at IS NULL OR t.replaced_at>=w.due_at)
        AND (w.lease_until IS NULL OR w.lease_until<=statement_timestamp())
      ORDER BY w.due_at,w.id LIMIT CASE WHEN batch BETWEEN 1 AND 20 THEN batch ELSE 0 END
      FOR UPDATE OF w SKIP LOCKED
    )
    UPDATE engagement_window w SET generation=w.generation+1,lease_until=clock_timestamp()+interval '10 seconds'
    FROM due d WHERE w.run_id=current_run() AND (w.workspace_id,w.customer_id,w.engagement_id,w.workload_id,w.id)=
      (d.workspace_id,d.customer_id,d.engagement_id,d.workload_id,d.id) RETURNING w.id,w.generation
$$;
REVOKE ALL ON FUNCTION customer_data.claim_windows FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_data.claim_windows TO turas_consumer;

CREATE FUNCTION customer_data.publish_window(key_id uuid,epoch integer)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,customer_data,pg_temp AS $$
DECLARE entry engagement_window%ROWTYPE; receipt uuid;
BEGIN
    IF session_user NOT IN ('turas_consumer','turas_fixture') OR current_database() NOT IN ('turas_a','turas_b')
      OR NOT EXISTS (SELECT FROM probe WHERE kind='exercise' AND run_id=current_run()) THEN RETURN NULL; END IF;
    SELECT * INTO entry FROM engagement_window WHERE id=key_id AND run_id=current_run()
      AND generation=epoch AND NOT superseded AND due_at<=clock_timestamp() FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    PERFORM 1 FROM membership WHERE (workspace_id,id)=(entry.workspace_id,entry.owner_id)
      AND state='active' FOR SHARE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF NOT coverage_live(entry.workspace_id,entry.customer_id,entry.engagement_id,entry.workload_id,entry.owner_id)
      THEN RETURN NULL; END IF;
    IF entry.due_event IS NOT NULL THEN RETURN entry.due_event; END IF;
    UPDATE engagement_window SET due_event=gen_random_uuid(),lease_until=NULL
      WHERE id=key_id AND run_id=current_run() AND generation=epoch
        AND lease_until>clock_timestamp() RETURNING due_event INTO receipt;
    RETURN receipt;
END $$;
REVOKE ALL ON FUNCTION customer_data.publish_window FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_data.publish_window TO turas_consumer;

-- Resolve the sole accepted recovery on this workload. A transfer changes
-- follow-up responsibility only. It never grants access or closes delivery.
CREATE FUNCTION customer_data.transfer_basis(c uuid,e uuid,l uuid,k uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,customer_data,pg_temp AS $$
DECLARE auth record; frame jsonb; basis jsonb;
BEGIN
    frame:=delivery_frame(c,e,l,NULL);
    IF frame IS NULL OR frame->>'commonDuty' IS DISTINCT FROM 'Lead' OR k IS NULL
       OR frame->>'role' NOT IN ('Admin','User') OR frame->>'reportId' IS NULL THEN RETURN NULL; END IF;
    SELECT * INTO auth FROM account_bindings(ARRAY[c],NULL);
    IF NOT FOUND OR auth.active IS NOT TRUE OR auth.destination<>'profile'
      OR auth.audience<>'internal' OR auth.purpose<>'delivery' OR auth.customer<>c THEN RETURN NULL; END IF;
    SELECT jsonb_build_object('head',x.head,'title',x.title,'zone',x.zone,'day',frame->>'today',
      'role',auth.role,'actor',auth.actor,'epoch',auth.access,'baseline',b.id,'test',b.recovery_test,
      'handoff',h.id,'operator',h.operator_id,'receiver',receiver.member_id,'reviewer',reviewer.member_id,
      'proof',h.evidence_revision_id,'scope',h.scope_revision_id,'team',op.team_id,
      'lead',h.delivery_lead_id,'operatorIdentity',op.parent_id,'leadIdentity',dl.parent_id,
      'mode',h.delivery_mode,'locator',h.locator,'exercised',h.exercised_at,'accepted',h.accepted_at,
      'validFrom',op.valid_from,'validTo',op.valid_to,'owner',contact.member_id,'contact',contact.contact_id,
      'transfer', (SELECT t.id FROM engagement_transfer t WHERE
        (t.workspace_id,t.customer_id,t.engagement_id,t.workload_id)=(auth.workspace,c,e,l) AND t.replaced_at IS NULL),
      'prior',(SELECT jsonb_build_object('digest',o.command_hash,'effect',o.effect_id,'expected',o.prior_head)
        FROM engagement_operation o WHERE
        (o.workspace_id,o.customer_id,o.engagement_id,o.actor_id,o.intent_key)=(auth.workspace,c,e,auth.actor,k)
        AND o.action='transfer' AND o.epoch=auth.access))
    INTO STRICT basis FROM engagement x
    JOIN engagement_baseline b ON (b.workspace_id,b.customer_id,b.engagement_id)=(x.workspace_id,c,e)
    JOIN engagement_report approved ON (approved.workspace_id,approved.customer_id,approved.engagement_id,
      approved.baseline_id,approved.id)=(x.workspace_id,c,e,b.id,(frame->>'reportId')::uuid)
    JOIN handoff_revision h ON (h.workspace_id,h.customer_id,h.evidence_revision_id)=(x.workspace_id,c,b.evidence_id)
    JOIN relationship_revision op ON (op.workspace_id,op.customer_id,op.id)=(x.workspace_id,c,h.operator_id)
    JOIN relationship_revision dl ON (dl.workspace_id,dl.customer_id,dl.id)=(x.workspace_id,c,h.delivery_lead_id)
    JOIN engagement_assignment reviewer ON (reviewer.workspace_id,reviewer.customer_id,reviewer.engagement_id,reviewer.workload_id,reviewer.member_id)=
      (x.workspace_id,c,e,l,approved.reviewer_id) AND reviewer.responsibility='Reviewer'
    JOIN engagement_assignment receiver ON (receiver.workspace_id,receiver.customer_id,receiver.engagement_id,receiver.workload_id)=
      (x.workspace_id,c,e,l) AND receiver.responsibility='Receiving operator'
    JOIN engagement_assignment contact ON (contact.workspace_id,contact.customer_id,contact.engagement_id,contact.workload_id)=
      (x.workspace_id,c,e,l) AND contact.responsibility='Coverage' AND contact.valid_to IS NULL
    JOIN membership rm ON (rm.workspace_id,rm.id)=(x.workspace_id,receiver.member_id)
    JOIN membership vm ON (vm.workspace_id,vm.id)=(x.workspace_id,reviewer.member_id)
    WHERE (x.workspace_id,x.customer_id,x.id)=(auth.workspace,c,e)
      AND approved.state='approved' AND approved.facts->>'mode'='verified' AND approved.author_id=auth.actor
      AND reviewer.member_id<>auth.actor AND receiver.member_id NOT IN (auth.actor,reviewer.member_id)
      AND rm.state='active' AND vm.state='active' AND rm.role IN ('Admin','User') AND vm.role IN ('Admin','User')
      AND reviewer.valid_from<=clock_timestamp() AND (reviewer.valid_to IS NULL OR reviewer.valid_to>clock_timestamp())
      AND receiver.valid_from<=clock_timestamp() AND (receiver.valid_to IS NULL OR receiver.valid_to>clock_timestamp())
      AND contact.valid_from<=clock_timestamp() AND coverage_live(auth.workspace,c,e,l,contact.member_id)
      AND b.superseded_at IS NULL AND h.risk_notes IS NULL
      AND verified_recovery(auth.workspace,c,e,l,b.id,exact_handoff=>h.id)
    FOR SHARE OF b,reviewer,receiver,contact,rm,vm;
    RETURN basis;
EXCEPTION WHEN no_data_found OR too_many_rows THEN
    RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION customer_data.transfer_basis FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_data.transfer_basis TO turas_service;

CREATE FUNCTION customer_data.record_transfer(c uuid,e uuid,l uuid,k uuid,expected jsonb,digest customer_data.digest)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,customer_data,pg_temp AS $$
DECLARE auth record; live jsonb; effect uuid:=gen_random_uuid(); moment timestamptz;
BEGIN
    live:=transfer_basis(c,e,l,k);
    IF live IS NULL OR live IS DISTINCT FROM expected OR digest IS NULL OR live->>'prior' IS NOT NULL
       OR live->>'transfer' IS NOT NULL THEN RETURN NULL; END IF;
    SELECT * INTO auth FROM account_bindings(ARRAY[c],NULL);
    IF NOT FOUND OR auth.active IS NOT TRUE OR auth.actor<>(live->>'actor')::uuid THEN RETURN NULL; END IF;
    moment:=clock_timestamp();
    IF (moment AT TIME ZONE (live->>'zone'))::date<>(live->>'day')::date THEN RETURN NULL; END IF;
    INSERT INTO engagement_transfer(workspace_id,customer_id,engagement_id,workload_id,id,baseline_id,handoff_id,followup_owner,transferred_at)
      VALUES(auth.workspace,c,e,l,effect,(live->>'baseline')::uuid,(live->>'handoff')::uuid,(live->>'owner')::uuid,moment);
    INSERT INTO engagement_operation(workspace_id,customer_id,engagement_id,actor_id,intent_key,command_hash,epoch,action,prior_head,next_head,effect_id)
      VALUES(auth.workspace,c,e,auth.actor,k,digest,auth.access,'transfer',(live->>'head')::uuid,effect,effect);
    UPDATE engagement SET head=effect WHERE (workspace_id,customer_id,id,head)=(auth.workspace,c,e,(live->>'head')::uuid);
    IF NOT FOUND THEN RAISE EXCEPTION 'transfer changed'; END IF;
    RETURN effect;
END $$;
REVOKE ALL ON FUNCTION customer_data.record_transfer FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_data.record_transfer TO turas_service;

-- Synthetic transfer replay checks independent engineering or business
-- recovery. No access to this setup routine is available to service callers.
CREATE FUNCTION customer_data.rehearse_windows(w uuid,c uuid,l uuid,a uuid,proof uuid,reviewer uuid,contact uuid,business boolean DEFAULT false)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,customer_data,pg_temp AS $$
DECLARE criterion text:=CASE WHEN business THEN 'Manual fallback, reconciliation and restoration' ELSE 'Rollback' END;
    e uuid; b uuid; h uuid; t uuid; leased record; reclaimed record; members integer; started timestamptz:='2026-02-02T18:00:00Z';
BEGIN
    IF session_user<>'turas_fixture' OR current_database() NOT IN ('turas_a','turas_b')
       OR current_run() IS NULL OR a=reviewer OR NOT EXISTS (
         SELECT FROM probe WHERE kind='exercise' AND run_id=current_run()
       ) THEN RETURN false; END IF;
    PERFORM 1 FROM membership WHERE (run_id,workspace_id)=(current_run(),w)
      AND id IN (a,reviewer) AND state='active' AND role IN ('Admin','User') FOR SHARE;
    GET DIAGNOSTICS members = ROW_COUNT;
    IF members<>2 THEN RETURN false; END IF;
    PERFORM 1 FROM relationship_revision rr JOIN relationship rel
      ON (rel.workspace_id,rel.customer_id,rel.head_revision_id)=(w,c,rr.id)
      WHERE (rr.workspace_id,rr.customer_id,rr.id)=(w,c,contact)
        AND rr.role IN ('TAM','strategic-owner') AND rr.valid_from<=clock_timestamp()
        AND (rr.valid_to IS NULL OR rr.valid_to>clock_timestamp()) FOR SHARE OF rel;
    IF NOT FOUND THEN RETURN false; END IF;
    SELECT r.id INTO h FROM handoff_revision r JOIN handoff p
      ON (p.workspace_id,p.customer_id,p.head_revision_id)=(r.workspace_id,r.customer_id,r.id)
      JOIN scope_member sm ON (sm.workspace_id,sm.customer_id,sm.scope_revision_id,sm.workload_id)=
        (w,c,r.scope_revision_id,l)
      JOIN evidence_revision er ON (er.workspace_id,er.customer_id,er.scope_revision_id,er.id)=
        (w,c,r.scope_revision_id,proof)
      JOIN evidence ev ON (ev.workspace_id,ev.customer_id,ev.head_revision_id)=(w,c,er.id)
      WHERE (r.run_id,r.workspace_id,r.customer_id,r.evidence_revision_id)=(current_run(),w,c,proof)
        AND er.observed_at<=r.exercised_at AND er.verified_at BETWEEN er.observed_at AND started
        AND (er.expires_at IS NULL OR er.expires_at>clock_timestamp())
        AND r.exercise_kind='recovery' AND r.acceptance_test=criterion AND r.accepted_at<=started
        AND r.accepted_by=r.operator_id AND r.performer_id=r.operator_id AND r.fde_intervention IS FALSE
        AND r.result='passed' AND r.delivery_state='complete' FOR SHARE OF p,ev;
    IF NOT FOUND THEN RETURN false; END IF;
    INSERT INTO engagement(workspace_id,customer_id,external_ref,title,kind,starts,zone,commercial,delivery)
      VALUES(w,c,CASE WHEN business THEN 'approval-handoff' ELSE 'handoff' END,
        CASE WHEN business THEN 'Approval recovery' ELSE 'Engineering recovery' END,
        CASE WHEN business THEN 'Partner' ELSE 'FDE' END,'2026-01-01','America/New_York','sold','complete') RETURNING id INTO e;
    INSERT INTO engagement_workload(workspace_id,customer_id,engagement_id,workload_id) VALUES(w,c,e,l);
    INSERT INTO engagement_baseline(workspace_id,customer_id,engagement_id,accepted_at,evidence_id,outcome,recovery_test,
      initial_value,target_value,unit,period_start,period_end,rule,review_targets)
      VALUES(w,c,e,'2026-01-01',proof,'Recover independently',criterion,1,0,'interventions','2026-01-01','2026-06-30','equal',
        jsonb_build_object('usage',3,'quality',98,'minutes',60,'costCents',1000))
      RETURNING id INTO b;
    IF verified_recovery(w,c,e,l,b,exact_handoff=>gen_random_uuid()) THEN
        RAISE EXCEPTION 'unrelated handoff accepted';
    END IF;
    INSERT INTO engagement_assignment(workspace_id,customer_id,engagement_id,workload_id,member_id,responsibility,valid_from)
      VALUES(w,c,e,l,reviewer,'Reviewer','2026-01-01');
    INSERT INTO engagement_assignment(workspace_id,customer_id,engagement_id,workload_id,member_id,responsibility,valid_from,contact_id)
      VALUES(w,c,e,l,a,'Coverage','2026-01-01',contact),
            (w,c,e,l,a,'Eligible contact','2026-01-01',contact);
    INSERT INTO engagement_transfer(workspace_id,customer_id,engagement_id,workload_id,baseline_id,handoff_id,followup_owner,transferred_at)
      VALUES(w,c,e,l,b,h,a,started) RETURNING id INTO t;
    IF (SELECT array_agg(due_at::timestamptz ORDER BY days) FROM engagement_window WHERE transfer_id=t)
      IS DISTINCT FROM ARRAY['2026-03-04T05:00:00Z'::timestamptz,'2026-05-03T04:00:00Z'::timestamptz]
      THEN RETURN false; END IF;
    UPDATE engagement_window SET lease_until=clock_timestamp()-interval '1 second' WHERE transfer_id=t;
    UPDATE engagement_transfer SET replaced_at='2026-03-19T18:00:00Z' WHERE id=t;
    IF NOT (SELECT count(*)=2 AND bool_and(superseded=(days=90) AND generation=2 AND lease_until IS NULL)
        FROM engagement_window WHERE transfer_id=t) THEN RETURN false; END IF;
    -- The replacement inherits neither the previous lease nor its schedule.
    -- The old day 30 remains independently due alongside both new dates.
    INSERT INTO engagement_transfer(workspace_id,customer_id,engagement_id,workload_id,baseline_id,handoff_id,followup_owner,transferred_at)
      VALUES(w,c,e,l,b,h,a,'2026-03-19T18:00:00Z');
    -- Expire only the lease. The assigned contact and the due date stay
    -- fixed. Undo this simulation before the independent worker connections.
    BEGIN
      SELECT * INTO STRICT leased FROM claim_windows(1);
      UPDATE engagement_window SET lease_until=statement_timestamp()-interval '1 second'
        WHERE id=leased.window_id AND generation=leased.lease_generation AND run_id=current_run();
      IF NOT FOUND OR publish_window(leased.window_id,leased.lease_generation) IS NOT NULL
        THEN RETURN false; END IF;
      SELECT * INTO STRICT reclaimed FROM claim_windows(1);
      IF reclaimed.window_id<>leased.window_id OR reclaimed.lease_generation<>leased.lease_generation+1
        OR publish_window(leased.window_id,leased.lease_generation) IS NOT NULL
        OR publish_window(reclaimed.window_id,reclaimed.lease_generation) IS NULL
        THEN RETURN false; END IF;
      RAISE EXCEPTION USING ERRCODE='Z9002';
    EXCEPTION WHEN SQLSTATE 'Z9002' THEN NULL;
    END;
    -- Expire the current assignment between claim and publish. Undo only
    -- this simulation so the competing workers can recover the same dates.
    BEGIN
      SELECT * INTO STRICT leased FROM claim_windows(1);
      UPDATE engagement_assignment SET valid_to=clock_timestamp()
        WHERE (workspace_id,customer_id,engagement_id,workload_id,member_id)=(w,c,e,l,a)
          AND responsibility='Coverage' AND valid_to IS NULL;
      IF NOT FOUND OR publish_window(leased.window_id,leased.lease_generation) IS NOT NULL
        OR EXISTS (SELECT FROM claim_windows(3)) THEN RETURN false; END IF;
      RAISE EXCEPTION USING ERRCODE='Z9001';
    EXCEPTION WHEN SQLSTATE 'Z9001' THEN NULL;
    END;
    RETURN (SELECT array_agg(due_at::timestamptz ORDER BY due_at) FROM engagement_window
      WHERE (workspace_id,customer_id,engagement_id,workload_id)=(w,c,e,l) AND NOT superseded)
      = ARRAY['2026-03-04T05:00:00Z'::timestamptz,'2026-04-18T04:00:00Z'::timestamptz,'2026-06-17T04:00:00Z'::timestamptz];
END $$;
REVOKE ALL ON FUNCTION customer_data.rehearse_windows FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_data.rehearse_windows TO turas_fixture;

-- Report and decision are separate immutable rows. The engagement head
-- serializes replacement, entry writes and review across service sessions.
CREATE FUNCTION customer_data.report_basis(c uuid,e uuid,l uuid,k uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,customer_data,pg_temp AS $$
DECLARE auth record; frame jsonb; b engagement_baseline%ROWTYPE; duty text;
BEGIN
    frame:=delivery_frame(c,e,l,NULL);
    IF frame IS NULL THEN RETURN NULL; END IF;
    SELECT * INTO auth FROM account_bindings(ARRAY[c],NULL);
    IF NOT FOUND OR auth.destination<>'profile' OR auth.audience<>'internal'
       OR auth.role NOT IN ('Admin','User') THEN RETURN NULL; END IF;
    SELECT responsibility INTO duty FROM engagement_assignment
      WHERE responsibility IN ('Lead','Reviewer') AND (workspace_id,customer_id,engagement_id,workload_id,member_id)=(auth.workspace,c,e,l,auth.actor)
      AND valid_from<=clock_timestamp() AND (valid_to IS NULL OR valid_to>clock_timestamp())
      ORDER BY valid_from DESC,id DESC LIMIT 1 FOR SHARE;
    IF NOT FOUND OR duty NOT IN ('Lead','Reviewer') OR duty IS DISTINCT FROM frame->>'commonDuty' THEN RETURN NULL; END IF;
    SELECT * INTO STRICT b FROM engagement_baseline WHERE (workspace_id,customer_id,engagement_id)=
      (auth.workspace,c,e) AND accepted_at<=clock_timestamp() AND superseded_at IS NULL FOR SHARE;
    RETURN jsonb_build_object('scope',jsonb_build_object('workspace',auth.workspace,'customer',c,
      'engagement',e,'workload',l,'actor',auth.actor,'epoch',auth.access),
      'head',frame->'head','start',frame->'start','day',frame->'today',
      'customerVerified',verified_recovery(auth.workspace,c,e,l,b.id),'criteria',frame->'objectives',
      'published',frame->'reportId','baseline',b.id,'evidence',b.evidence_id,'role',auth.role,
      'evidenceLabel',(SELECT concat('Accepted baseline · ',er.claim_kind,' · revision ',er.number,' · observed ',
        (er.observed_at AT TIME ZONE 'UTC')::date) FROM evidence_revision er
        WHERE (er.workspace_id,er.customer_id,er.id)=(auth.workspace,c,b.evidence_id)),
      'action',CASE WHEN duty='Reviewer' THEN 'review' ELSE 'submit' END,
      'objectives',(SELECT jsonb_agg(o.objective_id ORDER BY o.due_day,o.objective_id) FROM engagement_objective o
        WHERE (o.workspace_id,o.customer_id,o.engagement_id,o.baseline_id)=(auth.workspace,c,e,b.id)),
      'pending',(SELECT jsonb_build_object('revision',r.id,'author',r.author_id,'health',r.health,
        'facts',r.facts,'recovery',r.facts->'mode','day',r.report_day,'evidence',r.facts->'evidence')
        FROM engagement_report r WHERE (r.workspace_id,r.customer_id,r.engagement_id,r.baseline_id,r.id)=
          (auth.workspace,c,e,b.id,(SELECT pending_report FROM engagement WHERE
           (workspace_id,customer_id,id)=(auth.workspace,c,e))) AND r.state='pending'),
      'prior',(SELECT jsonb_build_object('key',op.intent_key,'digest',op.command_hash,'effect',op.effect_id)
        FROM engagement_operation op JOIN engagement_report r ON
         (r.workspace_id,r.customer_id,r.engagement_id,r.id)=(op.workspace_id,op.customer_id,op.engagement_id,op.effect_id)
        WHERE (op.workspace_id,op.customer_id,op.engagement_id,op.actor_id,op.intent_key)=
         (auth.workspace,c,e,auth.actor,k) AND op.epoch=auth.access AND r.baseline_id=b.id
         AND op.action=CASE WHEN duty='Reviewer' THEN 'review' ELSE 'submit' END
         AND (r.state='returned' OR r.facts->>'mode' IN ('open','workaround','exception')
           OR (r.facts->>'mode'='verified' AND verified_recovery(auth.workspace,c,e,l,b.id,r.report_day)))));
END $$;
REVOKE ALL ON FUNCTION customer_data.report_basis FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_data.report_basis TO turas_service;

CREATE FUNCTION customer_data.record_report(c uuid,e uuid,l uuid,command jsonb,h customer_data.digest)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,customer_data,pg_temp AS $$
DECLARE auth record; basis jsonb; k uuid:=(command->>'key')::uuid; effect uuid:=gen_random_uuid();
    prior uuid:=(command->>'expected')::uuid; b uuid:=(command->>'baseline')::uuid; d date:=(command->>'day')::date;
BEGIN
    basis:=report_basis(c,e,l,k);
    IF basis IS NULL OR k IS NULL OR h IS NULL OR jsonb_typeof(command) IS DISTINCT FROM 'object'
       OR basis->>'evidence' IS NULL OR command->>'action' IS DISTINCT FROM basis->>'action'
       OR prior IS DISTINCT FROM (basis->>'head')::uuid OR b IS DISTINCT FROM (basis->>'baseline')::uuid
       OR basis->'prior'<>'null'::jsonb OR d IS NULL OR d NOT BETWEEN (basis->>'start')::date AND (basis->>'day')::date
       OR command->'evidence' IS DISTINCT FROM jsonb_build_array(basis->'evidence') THEN RETURN NULL; END IF;
    SELECT * INTO auth FROM account_bindings(ARRAY[c],NULL);
    -- A receipt hidden by changed scope or evidence must not free its key.
    IF NOT FOUND OR EXISTS (SELECT FROM engagement_operation op WHERE
      (op.workspace_id,op.customer_id,op.actor_id,op.intent_key)=(auth.workspace,c,auth.actor,k))
      THEN RETURN NULL; END IF;
    IF command->>'action'='submit' THEN
      IF basis->'pending' IS DISTINCT FROM 'null'::jsonb
        OR command - ARRAY['action','key','expected','baseline','day','evidence','summary','blocker','next','recovery','complete','health'] <> '{}'::jsonb
        OR command->>'health' IS NULL OR command->>'health' NOT IN ('On Track','At Risk','Blocked')
        OR EXISTS (SELECT FROM unnest(ARRAY['summary','blocker','next']) AS field(name)
          WHERE jsonb_typeof(command->field.name) IS DISTINCT FROM 'string'
            OR length(command->>field.name) NOT BETWEEN 1 AND 750
            OR (command->>field.name) !~ '[^[:space:]]')
        OR jsonb_typeof(command->'complete') IS DISTINCT FROM 'array' THEN RETURN NULL; END IF;
      IF jsonb_array_length(command->'complete')>100
        OR basis->'objectives' IS NULL OR basis->'objectives'='null'::jsonb
        OR NOT ((basis->'objectives') @> (command->'complete'))
        OR jsonb_array_length(command->'complete')<>(SELECT count(DISTINCT value) FROM jsonb_array_elements(command->'complete'))
        OR command->>'recovery' IS NULL
        OR (command->>'recovery'='verified' AND NOT verified_recovery(auth.workspace,c,e,l,b,d))
        OR command->>'recovery' NOT IN ('verified','open','workaround','exception') THEN RETURN NULL; END IF;
      INSERT INTO engagement_report(workspace_id,customer_id,engagement_id,id,baseline_id,author_id,report_day,health,state,facts)
        VALUES(auth.workspace,c,e,effect,b,auth.actor,d,command->>'health','pending',
          jsonb_build_object('complete',command->'complete','summary',command->'summary','blocker',command->'blocker',
            'mode',command->'recovery','recovery',command->'next','evidence',command->'evidence'));
    ELSE
      IF command - ARRAY['action','key','expected','baseline','day','evidence','reason','decision','revision'] <> '{}'::jsonb
          OR jsonb_typeof(command->'reason') IS DISTINCT FROM 'string'
          OR length(command->>'reason') NOT BETWEEN 1 AND 750 OR (command->>'reason') !~ '[^[:space:]]'
          OR command->>'revision' IS DISTINCT FROM basis->'pending'->>'revision' OR command->>'decision' IS NULL
          OR command->>'decision' NOT IN ('approve','return') THEN RETURN NULL; END IF;
      -- A fixture assertion or workaround is never customer verification.
      INSERT INTO engagement_report(workspace_id,customer_id,engagement_id,id,baseline_id,author_id,
        reviewer_id,report_day,health,state,facts,submission_id,decision_day,rationale)
      SELECT auth.workspace,c,e,effect,b,r.author_id,auth.actor,r.report_day,r.health,
        CASE WHEN command->>'decision'='approve' THEN 'approved' ELSE 'returned' END,
        r.facts,r.id,d,command->>'reason' FROM engagement_report r
        WHERE (r.workspace_id,r.customer_id,r.engagement_id,r.baseline_id,r.id)=(auth.workspace,c,e,b,(command->>'revision')::uuid)
          AND r.state='pending' AND r.author_id<>auth.actor AND r.report_day<=d
          AND r.facts->'evidence'=command->'evidence'
          AND (command->>'decision'='return' OR r.facts->>'mode' IN ('open','workaround','exception')
            OR (r.facts->>'mode'='verified' AND verified_recovery(auth.workspace,c,e,l,b,r.report_day)));
      IF NOT FOUND THEN RETURN NULL; END IF;
    END IF;
    INSERT INTO engagement_operation(workspace_id,customer_id,engagement_id,actor_id,intent_key,command_hash,
        epoch,action,prior_head,next_head,effect_id)
      VALUES(auth.workspace,c,e,auth.actor,k,h,auth.access,command->>'action',prior,effect,effect);
    UPDATE engagement SET head=effect, pending_report=CASE WHEN command->>'action'='submit' THEN effect END WHERE (workspace_id,customer_id,id,head)=(auth.workspace,c,e,prior);
    IF NOT FOUND THEN RAISE EXCEPTION 'report changed'; END IF;
    RETURN effect;
END $$;
REVOKE ALL ON FUNCTION customer_data.record_report FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_data.record_report TO turas_service;

-- Pre-approved contacts are not readers. A time-bounded coverage assignment is
-- required in addition to the current account grant, even for an old selection.
CREATE FUNCTION customer_data.coverage_basis(c uuid,e uuid,l uuid,k uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,customer_data,pg_temp AS $$
DECLARE auth record; frame jsonb; candidates jsonb;
BEGIN
    frame:=delivery_frame(c,e,l,NULL);
    IF frame IS NULL THEN RETURN NULL; END IF;
    SELECT * INTO auth FROM account_bindings(ARRAY[c],NULL);
    IF NOT FOUND OR auth.destination<>'profile' OR auth.audience<>'internal'
       OR auth.role NOT IN ('Admin','User') THEN RETURN NULL; END IF;
    PERFORM 1 FROM engagement_assignment WHERE (workspace_id,customer_id,engagement_id,workload_id,member_id)=
      (auth.workspace,c,e,l,auth.actor) AND account_lead AND valid_from<=clock_timestamp()
      AND (valid_to IS NULL OR valid_to>clock_timestamp()) FOR SHARE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT jsonb_agg(jsonb_build_object('revision',x.id,'kind',x.kind,'name',x.party_ref) ORDER BY x.id)
      INTO candidates FROM (
       SELECT r.id,r.party_ref, CASE WHEN r.role='TAM' THEN 'TAM' ELSE 'account contact' END AS kind
       FROM engagement_assignment a JOIN relationship_revision r ON
         (r.workspace_id,r.customer_id,r.id)=(a.workspace_id,a.customer_id,a.contact_id)
       JOIN relationship p ON (p.workspace_id,p.customer_id,p.head_revision_id)=(auth.workspace,c,r.id)
       JOIN membership m ON (m.workspace_id,m.id)=(a.workspace_id,a.member_id)
       WHERE (a.workspace_id,a.customer_id,a.engagement_id,a.workload_id)=(auth.workspace,c,e,l)
         AND a.responsibility='Eligible contact' AND m.state='active' AND m.role IN ('Admin','User')
         AND r.role IN ('TAM','strategic-owner') AND r.valid_from<=clock_timestamp()
         AND (r.valid_to IS NULL OR r.valid_to>clock_timestamp())
         AND a.valid_from<=clock_timestamp() AND (a.valid_to IS NULL OR a.valid_to>clock_timestamp())
       FOR SHARE OF a,p,m
      ) x;
    RETURN jsonb_build_object('head',frame->'head','today',frame->'today','lead',auth.actor,
      'epoch',auth.access,'role',auth.role,'eligible',coalesce(candidates,'[]'::jsonb),
      'previous',(SELECT contact_id FROM engagement_assignment WHERE
        (workspace_id,customer_id,engagement_id,workload_id)=(auth.workspace,c,e,l)
        AND responsibility='Coverage' AND valid_to IS NULL),
      'prior',(SELECT jsonb_build_object('key',intent_key,'digest',command_hash,'effect',effect_id)
        FROM engagement_operation WHERE (workspace_id,customer_id,engagement_id,actor_id,intent_key)=
         (auth.workspace,c,e,auth.actor,k) AND action='coverage' AND epoch=auth.access));
END $$;
REVOKE ALL ON FUNCTION customer_data.coverage_basis FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_data.coverage_basis TO turas_service;

CREATE FUNCTION customer_data.change_coverage(c uuid,e uuid,l uuid,command jsonb,h customer_data.digest)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,customer_data,pg_temp AS $$
DECLARE auth record; basis jsonb; k uuid; effect uuid:=gen_random_uuid();
    prior uuid; contact uuid;
    worker uuid; changed timestamptz;
BEGIN
    IF jsonb_typeof(command) IS DISTINCT FROM 'object' OR h IS NULL THEN RETURN NULL; END IF;
    IF EXISTS (SELECT FROM unnest(ARRAY['key','expected','contact']) AS field
               WHERE jsonb_typeof(command->field) IS DISTINCT FROM 'string'
                 OR command->>field !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
       THEN RETURN NULL; END IF;
    k:=(command->>'key')::uuid;
    prior:=(command->>'expected')::uuid;
    contact:=(command->>'contact')::uuid;
    basis:=coverage_basis(c,e,l,k);
    IF basis IS NULL OR prior IS DISTINCT FROM (basis->>'head')::uuid
       OR basis->'prior' IS DISTINCT FROM 'null'::jsonb OR command->>'day' IS DISTINCT FROM basis->>'today'
       OR contact IS NOT DISTINCT FROM (basis->>'previous')::uuid
       OR NOT EXISTS (SELECT FROM jsonb_array_elements(basis->'eligible') x WHERE (x->>'revision')::uuid=contact)
       OR jsonb_typeof(command->'commitments') IS DISTINCT FROM 'array'
       THEN RETURN NULL; END IF;
    IF jsonb_array_length(command->'commitments') NOT BETWEEN 1 AND 20
       OR command - ARRAY['key','expected','contact','day','commitments'] <> '{}'::jsonb
       OR EXISTS (
        SELECT FROM jsonb_array_elements(command->'commitments') item
        WHERE CASE WHEN jsonb_typeof(item) <> 'object' THEN true ELSE
          item - ARRAY['day','action'] <> '{}'::jsonb
          OR jsonb_typeof(item->'action') IS DISTINCT FROM 'string'
          OR length(item->>'action') NOT BETWEEN 1 AND 750
          OR (item->>'action') !~ '[^[:space:]]'
          OR jsonb_typeof(item->'day') IS DISTINCT FROM 'string'
          OR (item->>'day') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
          OR NOT pg_input_is_valid(item->>'day','date')
          OR item->>'day' < basis->>'today' END
       ) THEN RETURN NULL; END IF;
    SELECT * INTO auth FROM account_bindings(ARRAY[c],NULL);
    IF NOT FOUND THEN RETURN NULL; END IF;
    changed:=clock_timestamp();
    SELECT member_id INTO STRICT worker FROM engagement_assignment WHERE
      (workspace_id,customer_id,engagement_id,workload_id,contact_id)=(auth.workspace,c,e,l,contact)
      AND responsibility='Eligible contact' AND valid_from<=changed AND (valid_to IS NULL OR valid_to>changed);
    UPDATE engagement_assignment SET valid_to=changed WHERE
      (workspace_id,customer_id,engagement_id,workload_id)=(auth.workspace,c,e,l)
      AND responsibility='Coverage' AND valid_to IS NULL;
    INSERT INTO engagement_assignment(workspace_id,customer_id,engagement_id,workload_id,id,member_id,
      responsibility,contact_id,valid_from,commitments)
      VALUES(auth.workspace,c,e,l,effect,worker,'Coverage',contact,changed,command->'commitments');
    UPDATE engagement_window SET owner_id=worker,generation=generation+1,lease_until=NULL
      WHERE (workspace_id,customer_id,engagement_id,workload_id)=(auth.workspace,c,e,l) AND NOT superseded;
    INSERT INTO engagement_operation(workspace_id,customer_id,engagement_id,actor_id,intent_key,command_hash,
        epoch,action,prior_head,next_head,effect_id)
      VALUES(auth.workspace,c,e,auth.actor,k,h,auth.access,'coverage',prior,effect,effect);
    UPDATE engagement SET head=effect WHERE (workspace_id,customer_id,id,head)=(auth.workspace,c,e,prior);
    IF NOT FOUND THEN RAISE EXCEPTION 'coverage changed'; END IF;
    RETURN effect;
END $$;
REVOKE ALL ON FUNCTION customer_data.change_coverage FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_data.change_coverage TO turas_service;

-- A shared recovery decision depends on all linked workloads. Lock the
-- assignments before returning even an empty schedule to a reviewer.
CREATE FUNCTION customer_data.reviews_scope(w uuid,c uuid,e uuid,member uuid)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,customer_data,pg_temp AS $$
  SELECT NOT EXISTS (
    SELECT FROM engagement_workload part
    WHERE (part.workspace_id,part.customer_id,part.engagement_id)=(w,c,e)
      AND NOT EXISTS (
        SELECT FROM engagement_assignment a
        WHERE (a.workspace_id,a.customer_id,a.engagement_id,a.workload_id,a.member_id)=(w,c,e,part.workload_id,member)
          AND a.responsibility='Reviewer' AND a.valid_from<=clock_timestamp()
          AND (a.valid_to IS NULL OR a.valid_to>clock_timestamp()) FOR SHARE OF a
      )
  )
$$;
REVOKE ALL ON FUNCTION customer_data.reviews_scope FROM PUBLIC;

-- A due receipt authorizes no reader. Resolve the current reviewer and
-- evidence separately, including when reconciling an earlier decision.
CREATE FUNCTION customer_data.window_basis(c uuid,l uuid,win uuid,k uuid,source_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,customer_data,pg_temp AS $$
DECLARE auth record; row_data record; prior jsonb; current_id uuid; reviewed jsonb;
BEGIN
    IF session_user<>'turas_service' OR current_database() NOT IN ('turas_a','turas_b')
       OR current_run() IS NULL OR NOT EXISTS (
         SELECT FROM probe WHERE run_id=current_run() AND kind='exercise'
       ) THEN RETURN NULL; END IF;
    SELECT * INTO auth FROM account_bindings(ARRAY[c],NULL);
    IF NOT FOUND OR auth.active IS NOT TRUE OR auth.customer IS DISTINCT FROM c
       OR auth.purpose IS DISTINCT FROM 'delivery' OR auth.destination<>'profile' OR auth.audience<>'internal'
       OR auth.role NOT IN ('Admin','User') THEN RETURN NULL; END IF;
    SELECT w.engagement_id AS engagement, e.title AS title, w.owner_id AS owner, w.due_event AS receipt,
      (w.due_at AT TIME ZONE e.zone)::date AS due, (clock_timestamp() AT TIME ZONE e.zone)::date AS today,
      (t.replaced_at AT TIME ZONE e.zone)::date AS replaced, b.id AS baseline, b.review_targets AS targets,
      (er.observed_at AT TIME ZONE e.zone)::date AS "observedDay",
      (er.verified_at AT TIME ZONE e.zone)::date AS "verifiedDay",
      er.id AS proof, er.excerpt AS observation INTO row_data
    FROM engagement_window w
    JOIN engagement e ON (e.workspace_id,e.customer_id,e.id)=(w.workspace_id,w.customer_id,w.engagement_id)
    JOIN engagement_transfer t ON (t.workspace_id,t.customer_id,t.engagement_id,t.workload_id,t.id)=
      (auth.workspace,c,e.id,l,w.transfer_id)
    JOIN engagement_baseline b ON (b.workspace_id,b.customer_id,b.engagement_id,b.id)=(auth.workspace,c,e.id,t.baseline_id)
    JOIN engagement_assignment a ON (a.workspace_id,a.customer_id,a.engagement_id,a.workload_id,a.member_id)=
      (auth.workspace,c,e.id,l,auth.actor)
    JOIN membership m ON (m.workspace_id,m.id)=(auth.workspace,w.owner_id)
    JOIN evidence_revision er ON (er.workspace_id,er.customer_id,er.id)=(auth.workspace,c,source_id)
    JOIN evidence ev ON (ev.workspace_id,ev.customer_id,ev.head_revision_id)=(auth.workspace,c,er.id)
    JOIN capability_scope cs ON (cs.workspace_id,cs.customer_id,cs.id,cs.head_revision_id)=
      (auth.workspace,c,er.scope_id,er.scope_revision_id)
    JOIN scope_member sm ON (sm.workspace_id,sm.customer_id,sm.scope_revision_id,sm.workload_id)=
      (auth.workspace,c,er.scope_revision_id,l)
    JOIN handoff_revision hr ON (hr.workspace_id,hr.customer_id,hr.id,hr.operator_id)=
      (auth.workspace,c,t.handoff_id,er.observer_id)
    JOIN handoff hp ON (hp.workspace_id,hp.customer_id,hp.head_revision_id)=(auth.workspace,c,hr.id)
    JOIN evidence_revision base ON (base.workspace_id,base.customer_id,base.id)=(auth.workspace,c,b.evidence_id)
    JOIN evidence parent ON (parent.workspace_id,parent.customer_id,parent.head_revision_id)=(auth.workspace,c,base.id)
    WHERE w.run_id=current_run() AND (w.workspace_id,w.customer_id,w.workload_id,w.id)=(auth.workspace,c,l,win)
      AND (base.expires_at IS NULL OR base.expires_at>clock_timestamp())
      AND NOT EXISTS (SELECT FROM evidence_tombstone x WHERE (x.workspace_id,x.customer_id,x.revision_id)=(auth.workspace,c,base.id))
      AND (SELECT s.state FROM evidence_state s WHERE (s.workspace_id,s.customer_id,s.revision_id)=(auth.workspace,c,base.id)
        ORDER BY s.generation DESC LIMIT 1)='admitted'
      AND a.responsibility='Reviewer' AND a.valid_from<=clock_timestamp()
      AND (a.valid_to IS NULL OR a.valid_to>clock_timestamp()) AND m.state='active'
      AND reviews_scope(auth.workspace,c,e.id,auth.actor)
      AND w.owner_id<>auth.actor AND coverage_live(auth.workspace,c,e.id,l,w.owner_id)
      AND w.due_event IS NOT NULL AND NOT w.superseded AND w.due_at<=clock_timestamp()
      AND b.review_targets IS NOT NULL AND b.superseded_at IS NULL
      AND verified_recovery(auth.workspace,c,e.id,l,b.id,exact_handoff=>t.handoff_id,cutoff=>t.transferred_at)
      AND er.observed_at>=w.due_at AND er.verified_at BETWEEN er.observed_at AND clock_timestamp()
      AND er.claim_kind IN ('confirmed-fact','observation') AND er.id<>b.evidence_id
      AND (er.expires_at IS NULL OR er.expires_at>clock_timestamp())
      AND NOT EXISTS (SELECT FROM evidence_tombstone x WHERE (x.workspace_id,x.customer_id,x.revision_id)=(auth.workspace,c,er.id))
      AND (SELECT s.state FROM evidence_state s WHERE (s.workspace_id,s.customer_id,s.revision_id)=(auth.workspace,c,er.id)
        ORDER BY s.generation DESC LIMIT 1)='admitted'
    FOR UPDATE OF w FOR SHARE OF e,t,b,a,m,ev,cs,hp,parent;
    IF NOT FOUND OR row_data.observation IS NULL THEN RETURN NULL; END IF;
    IF NOT pg_input_is_valid(row_data.observation,'jsonb') THEN RETURN NULL; END IF;
    IF row_data.observation::jsonb->>'window' IS DISTINCT FROM win::text
      OR row_data.observation::jsonb->>'due' IS DISTINCT FROM row_data.due::text
      OR jsonb_typeof(row_data.observation::jsonb->'observed') IS DISTINCT FROM 'object' THEN RETURN NULL; END IF;
    SELECT d.id, CASE WHEN d.evidence_id=source_id THEN
        jsonb_build_object('decision',d.id,'evidence',d.evidence_id,'outcome',d.outcome) END
      INTO current_id,reviewed FROM engagement_decision d
      WHERE d.run_id=current_run() AND (d.workspace_id,d.customer_id,d.engagement_id,d.workload_id,d.window_id)=
        (auth.workspace,c,row_data.engagement,l,win) AND d.replaced_at IS NULL FOR UPDATE;
    SELECT jsonb_build_object('key',intent_key,'digest',command_hash,'effect',effect_id) INTO prior
      FROM engagement_operation WHERE run_id=current_run() AND (workspace_id,customer_id,engagement_id,actor_id,intent_key)=
       (auth.workspace,c,row_data.engagement,auth.actor,k) AND action='outcome' AND epoch=auth.access;
    RETURN (to_jsonb(row_data)-'receipt'-'observation') || jsonb_build_object('measured',row_data.observation::jsonb->'observed','head',coalesce(current_id,row_data.receipt),
      'window',win,'current',reviewed,'prior',prior,'reviewer',auth.actor,'role',auth.role,'epoch',auth.access);
END $$;
REVOKE ALL ON FUNCTION customer_data.window_basis FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_data.window_basis TO turas_service;

CREATE FUNCTION customer_data.record_outcome(c uuid,l uuid,win uuid,k uuid,expected uuid,proof uuid,
    baseline uuid,decision jsonb,h customer_data.digest)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,customer_data,pg_temp AS $$
DECLARE basis jsonb; auth record; e uuid; effect uuid; stats jsonb; targets jsonb; correction jsonb;
    independent boolean; metric text;
BEGIN
    IF session_user<>'turas_service' OR current_database() NOT IN ('turas_a','turas_b')
       OR current_run() IS NULL OR NOT EXISTS (
         SELECT FROM probe WHERE run_id=current_run() AND kind='exercise'
       ) THEN RETURN NULL; END IF;
    basis:=window_basis(c,l,win,k,proof);
    IF basis IS NULL OR (basis->>'proof')::uuid IS DISTINCT FROM proof
      OR (basis->>'baseline')::uuid IS DISTINCT FROM baseline THEN RETURN NULL; END IF;
    IF expected IS NULL OR k IS NULL OR h IS NULL OR jsonb_typeof(decision) IS DISTINCT FROM 'object'
      OR decision - ARRAY['outcome','observed','corrective'] <> '{}'::jsonb
      OR decision->'observed' IS DISTINCT FROM basis->'measured'
      OR (decision->'observed') - ARRAY['usage','quality','minutes','costCents','independent','fallback','assistance'] <> '{}'::jsonb
      THEN RETURN NULL; END IF;
    SELECT * INTO auth FROM account_bindings(ARRAY[c],NULL);
    IF NOT FOUND OR auth.actor IS DISTINCT FROM (basis->>'reviewer')::uuid
       OR auth.access IS DISTINCT FROM (basis->>'epoch')::integer THEN RETURN NULL; END IF;
    e:=(basis->>'engagement')::uuid;
    -- Validate every target before replay or comparison. A false conjunct
    -- must never turn incomplete measurements into a corrective decision.
    targets:=basis->'targets';
    IF jsonb_typeof(targets) IS DISTINCT FROM 'object' THEN RETURN NULL; END IF;
    FOREACH metric IN ARRAY ARRAY['usage','quality','minutes','costCents'] LOOP
      IF jsonb_typeof(targets->metric) IS DISTINCT FROM 'number' THEN RETURN NULL; END IF;
      IF (targets->>metric)!~'^[0-9]{1,16}$' OR (targets->>metric)::numeric>9007199254740991
        OR (metric='quality' AND (targets->>metric)::numeric>100) THEN RETURN NULL; END IF;
    END LOOP;
    IF basis->'prior'<>'null'::jsonb THEN
      -- The caller-supplied digest alone cannot identify a previous effect.
      RETURN (SELECT d.id FROM engagement_decision d JOIN engagement_operation op ON
        (op.workspace_id,op.customer_id,op.engagement_id,op.effect_id)=(d.workspace_id,d.customer_id,d.engagement_id,d.id)
        WHERE (d.workspace_id,d.customer_id,d.engagement_id,d.workload_id,d.window_id,d.id)=
          (auth.workspace,c,e,l,win,(basis#>>'{prior,effect}')::uuid)
          AND d.run_id=current_run() AND op.run_id=current_run() AND op.epoch=auth.access AND op.next_head=d.id
          AND d.evidence_id=proof AND d.observations=decision AND d.reviewer_id=(basis->>'reviewer')::uuid
          AND op.actor_id=d.reviewer_id AND op.intent_key=k AND op.action='outcome' AND op.prior_head=expected AND op.command_hash=h);
    END IF;
    IF (basis->>'head')::uuid IS DISTINCT FROM expected OR EXISTS (
      SELECT FROM engagement_operation WHERE (workspace_id,customer_id,actor_id,intent_key)=(auth.workspace,c,auth.actor,k)
    ) THEN RETURN NULL; END IF;
    stats:=decision->'observed';
    correction:=decision->'corrective';
    FOREACH metric IN ARRAY ARRAY['usage','quality','minutes','costCents','assistance'] LOOP
      IF jsonb_typeof(stats->metric) IS DISTINCT FROM 'number' OR (stats->>metric)!~'^[0-9]{1,16}$'
        OR (stats->>metric)::numeric>9007199254740991 THEN RETURN NULL; END IF;
    END LOOP;
    IF jsonb_typeof(stats->'independent') IS DISTINCT FROM 'boolean'
      OR jsonb_typeof(stats->'fallback') IS DISTINCT FROM 'boolean'
      OR (stats->>'quality')::numeric>100 THEN RETURN NULL; END IF;
    independent:=(stats->>'usage')::numeric>0 AND (stats->>'usage')::numeric>=(targets->>'usage')::numeric
      AND (stats->>'quality')::numeric>=(targets->>'quality')::numeric
      AND (stats->>'minutes')::numeric<=(targets->>'minutes')::numeric
      AND (stats->>'costCents')::numeric<=(targets->>'costCents')::numeric
      AND (stats->>'independent')::boolean AND NOT (stats->>'fallback')::boolean AND (stats->>'assistance')::numeric=0;
    IF independent IS NULL OR decision->>'outcome' IS DISTINCT FROM
        (CASE WHEN independent THEN 'independent' ELSE 'corrective' END)
      OR (independent AND correction IS DISTINCT FROM 'null'::jsonb) THEN RETURN NULL; END IF;
    IF NOT independent THEN
      IF jsonb_typeof(correction) IS DISTINCT FROM 'object' THEN RETURN NULL; END IF;
      IF correction - ARRAY['owner','day','action'] <> '{}'::jsonb
        OR jsonb_typeof(correction->'action') IS DISTINCT FROM 'string'
        OR jsonb_typeof(correction->'day') IS DISTINCT FROM 'string'
        OR jsonb_typeof(correction->'owner') IS DISTINCT FROM 'string'
        OR (correction->>'action') !~ '[^[:space:]]'
        OR length(correction->>'action') NOT BETWEEN 1 AND 750
        OR (correction->>'day') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
        OR NOT pg_input_is_valid(correction->>'day','date')
        OR correction->>'owner' IS DISTINCT FROM basis->>'owner' THEN RETURN NULL; END IF;
      IF (correction->>'day')::date<(basis->>'today')::date THEN RETURN NULL; END IF;
    END IF;
    -- The initial head is a dispatch receipt. A correction instead has to
    -- replace precisely the decision locked for this window and current run.
    IF NOT EXISTS (SELECT FROM engagement_window WHERE run_id=current_run()
       AND (workspace_id,customer_id,engagement_id,workload_id,id,due_event)=(auth.workspace,c,e,l,win,expected)) THEN
      UPDATE engagement_decision SET replaced_at=clock_timestamp()
        WHERE run_id=current_run() AND (workspace_id,customer_id,engagement_id,workload_id,window_id,id)=
          (auth.workspace,c,e,l,win,expected) AND replaced_at IS NULL;
      IF NOT FOUND THEN RETURN NULL; END IF;
    END IF;
    INSERT INTO engagement_decision(workspace_id,customer_id,engagement_id,workload_id,window_id,reviewer_id,
      evidence_id,outcome,observations,action_owner,action_due)
      VALUES(auth.workspace,c,e,l,win,auth.actor,proof,decision->>'outcome',decision,
        (correction->>'owner')::uuid,(correction->>'day')::date) RETURNING id INTO effect;
    INSERT INTO engagement_operation(workspace_id,customer_id,engagement_id,actor_id,intent_key,command_hash,
        epoch,action,prior_head,next_head,effect_id)
      VALUES(auth.workspace,c,e,auth.actor,k,h,auth.access,'outcome',expected,effect,effect);
    RETURN effect;
END $$;
REVOKE ALL ON FUNCTION customer_data.record_outcome FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_data.record_outcome TO turas_service;

-- Only the assigned reviewer sees this workload's calendar. Resolve the
-- current evidence separately so losing proof never deletes an obligation.
CREATE FUNCTION customer_data.review_schedule(c uuid,e uuid,l uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,customer_data,pg_temp AS $$
DECLARE auth record; tz text; subject text; item record; reviewed text; windows jsonb:='[]';
BEGIN
    SELECT * INTO auth FROM account_bindings(ARRAY[c],NULL);
    IF NOT FOUND OR auth.destination<>'profile' OR auth.audience<>'internal'
       OR auth.role NOT IN ('Admin','User') THEN RETURN NULL; END IF;
    SELECT engagement.zone,engagement.title INTO tz,subject FROM engagement JOIN engagement_assignment a
      ON (a.workspace_id,a.customer_id,a.engagement_id)=(engagement.workspace_id,engagement.customer_id,engagement.id)
      WHERE (a.workspace_id,a.customer_id,a.engagement_id,a.workload_id,a.member_id)=(auth.workspace,c,e,l,auth.actor)
      AND a.responsibility='Reviewer' AND a.valid_from<=clock_timestamp()
      AND (a.valid_to IS NULL OR a.valid_to>clock_timestamp()) FOR SHARE OF engagement,a;
    IF NOT FOUND OR NOT reviews_scope(auth.workspace,c,e,auth.actor) THEN RETURN NULL; END IF;
    FOR item IN
      SELECT w.id,w.days, (w.due_at AT TIME ZONE tz)::date AS due,
        (t.replaced_at AT TIME ZONE tz)::date AS replaced, d.evidence_id
      FROM engagement_window w JOIN engagement_transfer t ON
        (t.workspace_id,t.customer_id,t.engagement_id,t.workload_id,t.id)=(auth.workspace,c,e,l,w.transfer_id)
      LEFT JOIN engagement_decision d ON
        (d.workspace_id,d.customer_id,d.engagement_id,d.workload_id,d.window_id)=(auth.workspace,c,e,l,w.id)
        AND d.replaced_at IS NULL
      WHERE (w.workspace_id,w.customer_id,w.engagement_id,w.workload_id)=(auth.workspace,c,e,l)
        AND NOT w.superseded
      ORDER BY w.due_at,w.id LIMIT 101 FOR UPDATE OF w FOR SHARE OF t
    LOOP
      -- Withhold a too-large result instead of returning partial totals.
      IF jsonb_array_length(windows)>=100 THEN RETURN NULL; END IF;
      reviewed:=CASE WHEN item.evidence_id IS NOT NULL THEN
        window_basis(c,l,item.id,NULL,item.evidence_id)->'current'->>'outcome' END;
      windows:=windows||jsonb_build_array(jsonb_build_object('window',item.id,'days',item.days,'due',item.due,'replaced',item.replaced,
        'reviewed',reviewed IS NOT NULL,'outcome',reviewed));
    END LOOP;
    RETURN jsonb_build_object('title',subject,'today',(clock_timestamp() AT TIME ZONE tz)::date,'windows',windows);
END $$;
REVOKE ALL ON FUNCTION customer_data.review_schedule FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_data.review_schedule TO turas_service;

-- Annotate only already-visible readings. A withheld correction must never
-- cause the last visible historical value to become the current measurement.
ALTER FUNCTION customer_data.record_page(uuid,timestamptz,uuid) RENAME TO record_page_base;
REVOKE ALL ON FUNCTION customer_data.record_page_base FROM turas_service;
-- The base query is capped at 16. Avoid planning a cartesian product of
-- two set-returning functions for each page of the authorized history.
ALTER FUNCTION customer_data.record_page_base(uuid,timestamptz,uuid) ROWS 16;
CREATE FUNCTION customer_data.record_page(c uuid,after_time timestamptz,after_id uuid)
RETURNS TABLE(stamp text,id uuid,kind text,data jsonb)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,customer_data AS $$
    SELECT p.stamp,p.id,p.kind,
        CASE WHEN p.kind='measure' THEN p.data || jsonb_build_object('current_head',EXISTS (
            SELECT FROM measure m WHERE (m.workspace_id,m.customer_id,m.id,m.head_revision_id)=
                ((SELECT b.workspace FROM account_bindings(ARRAY[c],NULL) b),c,(p.data->>'parent_id')::uuid,p.id)
        )) ELSE p.data END
    FROM record_page_base(c,after_time,after_id) p
    ORDER BY p.stamp,p.id
$$;
REVOKE ALL ON FUNCTION customer_data.record_page FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_data.record_page TO turas_service;
