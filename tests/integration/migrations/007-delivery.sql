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
    head uuid NOT NULL DEFAULT gen_random_uuid(),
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
    valid_from customer_data.instant NOT NULL, valid_to customer_data.instant,
    CHECK(valid_to>valid_from),
    FOREIGN KEY(workspace_id,member_id) REFERENCES customer_data.membership(workspace_id,id)
);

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
    initial_value numeric NOT NULL, target_value numeric NOT NULL, unit customer_data.passage NOT NULL,
    period_start date NOT NULL, period_end date NOT NULL CHECK(period_end>=period_start),
    committed_minutes integer CHECK(committed_minutes>=0),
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
    CHECK((state='pending')=(reviewer_id IS NULL)), CHECK(author_id<>reviewer_id),
    facts jsonb NOT NULL CHECK(jsonb_typeof(facts)='object'),
    FOREIGN KEY(workspace_id,customer_id,engagement_id,baseline_id) REFERENCES customer_data.engagement_baseline,
    FOREIGN KEY(workspace_id,author_id) REFERENCES customer_data.membership(workspace_id,id),
    FOREIGN KEY(workspace_id,reviewer_id) REFERENCES customer_data.membership(workspace_id,id)
);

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

DO $security$
DECLARE rel text;
BEGIN
    FOREACH rel IN ARRAY ARRAY[
        'engagement',
        'engagement_workload',
        'engagement_assignment',
        'engagement_baseline',
        'engagement_objective',
        'engagement_report',
        'engagement_entry',
        'engagement_effort',
        'engagement_transfer',
        'engagement_window',
        'engagement_decision',
        'engagement_operation'
    ] LOOP
        EXECUTE format('ALTER TABLE customer_data.%I ENABLE ROW LEVEL SECURITY',rel);
        EXECUTE format('ALTER TABLE customer_data.%I FORCE ROW LEVEL SECURITY',rel);
        EXECUTE format('CREATE POLICY owned ON customer_data.%I TO turas_migrator
            USING (run_id=customer_data.current_run()) WITH CHECK (run_id=customer_data.current_run())',rel);
    END LOOP;
END
$security$;
