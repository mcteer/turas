-- Rehearsal-only domain revision 1. Keep fixture and service grants out of the
-- permanent Neon database until a verified application identity boundary exists.
-- The protected DATA runner admits only these disposable database names and role.
DO $rehearsal$
BEGIN
    IF current_database() NOT IN ('turas_a','turas_b','turas_rollback')
       OR current_user <> 'turas_migrator'
       OR current_setting('server_version_num')::integer / 10000 <> 18 THEN
        RAISE EXCEPTION 'rehearsal migration only' USING ERRCODE = '42501';
    END IF;
END
$rehearsal$;

-- The migrator inserts the opened buffer's digest before commit.
CREATE SCHEMA customer_data;
REVOKE ALL ON SCHEMA customer_data FROM PUBLIC;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES REVOKE USAGE ON TYPES FROM PUBLIC;
GRANT USAGE ON SCHEMA customer_data TO turas_fixture, turas_service, turas_consumer,
    turas_verifier, turas_cleanup;

CREATE TABLE customer_data.history (
    revision integer PRIMARY KEY CHECK (revision = 1),
    digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
    applied_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK (isfinite(applied_at))
);
GRANT SELECT ON customer_data.history TO turas_verifier, turas_cleanup, turas_fixture;

-- A retained control distinguishes successful run-scoped removal from a blanket delete.
CREATE TABLE customer_data.probe (
    run_id uuid PRIMARY KEY,
    kind text NOT NULL CHECK (kind IN ('control', 'exercise')),
    UNIQUE (kind)
);
INSERT INTO customer_data.probe VALUES ('00000000-0000-0000-0000-000000000000', 'control');
ALTER TABLE customer_data.probe ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_data.probe FORCE ROW LEVEL SECURITY;
CREATE POLICY inspect ON customer_data.probe FOR SELECT TO turas_verifier, turas_migrator USING (true);
CREATE POLICY inspect_cleanup ON customer_data.probe FOR SELECT TO turas_cleanup, turas_fixture
    USING (kind = 'control' OR run_id = nullif(current_setting('turas.run', true), '')::uuid);
CREATE POLICY exercise ON customer_data.probe FOR INSERT TO turas_fixture
    WITH CHECK (kind = 'exercise' AND run_id = nullif(current_setting('turas.run', true), '')::uuid);
CREATE POLICY retire ON customer_data.probe FOR DELETE TO turas_cleanup
    USING (kind = 'exercise' AND run_id = nullif(current_setting('turas.run', true), '')::uuid);
GRANT SELECT ON customer_data.probe TO turas_verifier, turas_cleanup, turas_fixture;
GRANT INSERT ON customer_data.probe TO turas_fixture;
GRANT DELETE ON customer_data.probe TO turas_cleanup;

-- Workspace rows use (workspace_id,id); customer references also carry customer_id.
-- A revision belongs to one parent, including both predecessor and head links.
-- The run is operator context, never an application-supplied workspace selector.
CREATE DOMAIN customer_data.instant AS timestamptz CHECK (isfinite(VALUE));
CREATE DOMAIN customer_data.counter AS integer CHECK (VALUE > 0);
-- Preserve original passages and reject URLs in opaque reference fields.
CREATE DOMAIN customer_data.passage AS text CHECK (VALUE ~ '[^[:space:]]');
CREATE DOMAIN customer_data.opaque_ref AS text CHECK (VALUE ~ '^[A-Za-z0-9_.-]+$');
CREATE DOMAIN customer_data.digest AS text CHECK (VALUE ~ '^[0-9a-f]{64}$');
CREATE FUNCTION customer_data.current_run() RETURNS uuid
    LANGUAGE sql STABLE RETURN nullif(current_setting('turas.run', true), '')::uuid;
GRANT EXECUTE ON FUNCTION customer_data.current_run() TO turas_fixture, turas_verifier,
    turas_cleanup, turas_service, turas_consumer;

-- No arguments or general write rights: test a member and a customer which exist
-- only in the other workspace. Unexpected success aborts the outer transaction.
CREATE FUNCTION customer_data.probe_keys() RETURNS integer LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, customer_data AS $$
DECLARE k record; violation text; rejected integer := 0;
BEGIN
    SELECT a.workspace_id, a.customer_id, a.membership_id, a.created_by,
           m.id AS foreign_actor, c.id AS foreign_customer INTO STRICT k
    FROM customer_assignment a
    JOIN membership m ON m.workspace_id <> a.workspace_id
    JOIN customer c ON c.workspace_id = m.workspace_id
    WHERE NOT EXISTS (SELECT FROM membership x WHERE (x.workspace_id,x.id)=(a.workspace_id,m.id))
      AND NOT EXISTS (SELECT FROM customer x WHERE (x.workspace_id,x.id)=(a.workspace_id,c.id))
    ORDER BY a.workspace_id,a.id,m.id,c.id LIMIT 1;
    BEGIN
        INSERT INTO customer_assignment(workspace_id,id,customer_id,membership_id,created_by)
        VALUES(k.workspace_id,gen_random_uuid(),k.customer_id,k.foreign_actor,k.created_by);
        RAISE EXCEPTION 'unscoped member';
    EXCEPTION WHEN foreign_key_violation THEN
        GET STACKED DIAGNOSTICS violation = CONSTRAINT_NAME;
        IF violation <> 'assignment_member' THEN RAISE; END IF;
        rejected := rejected + 1;
    END;
    BEGIN
        INSERT INTO customer_assignment(workspace_id,id,customer_id,membership_id,created_by)
        VALUES(k.workspace_id,gen_random_uuid(),k.foreign_customer,k.membership_id,k.created_by);
        RAISE EXCEPTION 'unscoped customer';
    EXCEPTION WHEN foreign_key_violation THEN
        GET STACKED DIAGNOSTICS violation = CONSTRAINT_NAME;
        IF violation <> 'assignment_customer' THEN RAISE; END IF;
        rejected := rejected + 1;
    END;
    RETURN rejected;
END $$;
GRANT EXECUTE ON FUNCTION customer_data.probe_keys() TO turas_verifier;

CREATE TABLE customer_data.workspace (
    id uuid PRIMARY KEY, created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    run_id uuid NOT NULL DEFAULT customer_data.current_run() REFERENCES customer_data.probe,
    name text NOT NULL CHECK (name ~ '[^[:space:]]'),
    policy_revision customer_data.counter NOT NULL DEFAULT 1,
    state text NOT NULL CHECK (state IN ('active','inactive')), UNIQUE (run_id,id)
);
CREATE TABLE customer_data.principal (
    id uuid PRIMARY KEY, created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    run_id uuid NOT NULL DEFAULT customer_data.current_run() REFERENCES customer_data.probe,
    issuer text NOT NULL CHECK (issuer = 'customer-v1'), subject text NOT NULL CHECK (subject ~ '[^[:space:]]'),
    UNIQUE (issuer,subject), UNIQUE (run_id,id)
);
CREATE TABLE customer_data.membership (
    workspace_id uuid NOT NULL, id uuid NOT NULL, PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(), principal_id uuid NOT NULL,
    role text NOT NULL CHECK (role IN ('Admin','User','Partner')),
    state text NOT NULL CHECK (state IN ('active','inactive')), partner_organization_ref uuid,
    access_version customer_data.counter NOT NULL DEFAULT 1,
    UNIQUE (workspace_id,principal_id),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (run_id,principal_id) REFERENCES customer_data.principal(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id)
);
CREATE TABLE customer_data.customer (
    workspace_id uuid NOT NULL, id uuid NOT NULL, PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    display_name text NOT NULL CHECK (display_name ~ '[^[:space:]]'),
    lifecycle text NOT NULL CHECK (lifecycle IN ('prospect','active','inactive')),
    generation customer_data.counter NOT NULL DEFAULT 1,
    delivery_marker text NOT NULL, internal_marker text NOT NULL,
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id)
);
CREATE FUNCTION customer_data.advance_access() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF (NEW.workspace_id,NEW.id,NEW.principal_id,NEW.created_by,NEW.created_at,NEW.run_id)
       IS DISTINCT FROM (OLD.workspace_id,OLD.id,OLD.principal_id,OLD.created_by,OLD.created_at,OLD.run_id)
    THEN RAISE EXCEPTION 'immutable identity'; END IF;
    NEW.access_version := OLD.access_version + 1;
    RETURN NEW;
END $$;
CREATE TRIGGER advance_access BEFORE UPDATE ON customer_data.membership
    FOR EACH ROW EXECUTE FUNCTION customer_data.advance_access();

CREATE TABLE customer_data.customer_assignment (
    workspace_id uuid NOT NULL, id uuid NOT NULL, PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(), customer_id uuid NOT NULL,
    membership_id uuid NOT NULL, head_revision_id uuid, generation customer_data.counter NOT NULL DEFAULT 1,
    UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    CONSTRAINT assignment_customer FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    CONSTRAINT assignment_member FOREIGN KEY (workspace_id,membership_id) REFERENCES customer_data.membership(workspace_id,id)
);
CREATE INDEX assignments_by_member ON customer_data.customer_assignment(workspace_id,membership_id,customer_id);
CREATE TABLE customer_data.customer_assignment_revision (
    workspace_id uuid NOT NULL, id uuid NOT NULL, PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(), customer_id uuid NOT NULL,
    parent_id uuid NOT NULL, number customer_data.counter NOT NULL, predecessor_id uuid,
    predecessor_number integer GENERATED ALWAYS AS (number-1) STORED,
    author_id uuid NOT NULL, recorded_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    content_digest customer_data.digest NOT NULL, grantor_id uuid NOT NULL,
    purpose text NOT NULL CHECK (purpose='delivery'), valid_from customer_data.instant NOT NULL,
    valid_to customer_data.instant, revoked_at customer_data.instant,
    CHECK (valid_to IS NULL OR valid_from < valid_to), CHECK ((number=1)=(predecessor_id IS NULL)),
    CHECK (author_id=grantor_id AND created_by=author_id),
    UNIQUE (workspace_id,customer_id,id), UNIQUE (workspace_id,customer_id,parent_id,id),
    UNIQUE (workspace_id,customer_id,parent_id,number), UNIQUE (workspace_id,customer_id,parent_id,id,number),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    FOREIGN KEY (workspace_id,author_id) REFERENCES customer_data.membership(workspace_id,id),
    FOREIGN KEY (workspace_id,customer_id,parent_id) REFERENCES customer_data.customer_assignment(workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id,parent_id,predecessor_id,predecessor_number)
        REFERENCES customer_data.customer_assignment_revision(workspace_id,customer_id,parent_id,id,number)
);
ALTER TABLE customer_data.customer_assignment ADD CONSTRAINT own_head
    FOREIGN KEY (workspace_id,customer_id,id,head_revision_id)
    REFERENCES customer_data.customer_assignment_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE;
CREATE INDEX assignment_windows ON customer_data.customer_assignment_revision(workspace_id,customer_id,parent_id,valid_from,valid_to);

-- Owner-only primitive. Volatile PL/pgSQL issues a fresh READ COMMITTED
-- statement after waiting, including for a missing parent.
CREATE FUNCTION customer_data.change_assignment(w uuid, actor uuid, member uuid, customer_key uuid,
    assignment_key uuid, expected uuid, starts timestamptz, ends timestamptz, revoke_now boolean)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,customer_data
SET timezone='UTC' AS $$
DECLARE prior customer_assignment_revision%ROWTYPE; next_id uuid := gen_random_uuid();
    stopped timestamptz; finish timestamptz;
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' OR revoke_now IS NULL
    THEN RAISE EXCEPTION 'invalid change'; END IF;
    PERFORM 1 FROM workspace WHERE id=w AND state='active' AND policy_revision=1 FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'unavailable'; END IF;
    PERFORM 1 FROM membership WHERE workspace_id=w AND id IN (member,actor) ORDER BY id FOR UPDATE;
    IF NOT EXISTS (SELECT FROM membership WHERE workspace_id=w AND id=actor AND state='active' AND role='Admin')
       OR NOT EXISTS (SELECT FROM membership WHERE workspace_id=w AND id=member AND role='Partner'
          AND (state='active' OR revoke_now)) THEN RAISE EXCEPTION 'unavailable'; END IF;
    IF expected IS NULL THEN
        IF revoke_now THEN RAISE EXCEPTION 'missing head'; END IF;
        INSERT INTO customer_assignment(workspace_id,id,customer_id,created_by,membership_id)
        VALUES(w,assignment_key,customer_key,actor,member);
    ELSE
        SELECT r.* INTO STRICT prior FROM customer_assignment a
        JOIN customer_assignment_revision r ON (r.workspace_id,r.customer_id,r.parent_id,r.id)=
            (a.workspace_id,a.customer_id,a.id,a.head_revision_id)
        WHERE (a.workspace_id,a.customer_id,a.id,a.membership_id,a.head_revision_id)=
            (w,customer_key,assignment_key,member,expected) AND r.revoked_at IS NULL FOR UPDATE OF a;
        IF revoke_now THEN
            starts := prior.valid_from; ends := prior.valid_to; stopped := clock_timestamp();
        ELSIF prior.valid_to <= clock_timestamp() THEN RAISE EXCEPTION 'expired grant'; END IF;
    END IF;
    finish := least(ends,stopped);
    IF (finish IS NULL OR starts < finish) AND EXISTS (
        SELECT FROM customer_assignment a JOIN customer_assignment_revision r
        ON (r.workspace_id,r.customer_id,r.parent_id,r.id)=(a.workspace_id,a.customer_id,a.id,a.head_revision_id)
        WHERE (a.workspace_id,a.customer_id,a.membership_id)=(w,customer_key,member) AND a.id<>assignment_key
          AND r.valid_from < coalesce(least(r.valid_to,r.revoked_at)::timestamptz,'infinity')
          AND starts < coalesce(least(r.valid_to,r.revoked_at)::timestamptz,'infinity')
          AND r.valid_from < coalesce(finish,'infinity'))
    THEN RAISE EXCEPTION 'overlap' USING ERRCODE='23P01'; END IF;
    INSERT INTO customer_assignment_revision(workspace_id,id,customer_id,created_by,parent_id,number,
        predecessor_id,author_id,grantor_id,purpose,valid_from,valid_to,revoked_at,content_digest)
    VALUES(w,next_id,customer_key,actor,assignment_key,coalesce(prior.number,0)+1,expected,actor,actor,
        'delivery',starts,ends,stopped,encode(sha256(convert_to(jsonb_build_array(w,customer_key,member,
        assignment_key,expected,actor,'delivery',starts,ends,stopped)::text,'UTF8')),'hex'));
    UPDATE customer_assignment SET head_revision_id=next_id,generation=coalesce(prior.number,0)+1
    WHERE (workspace_id,customer_id,id)=(w,customer_key,assignment_key) AND head_revision_id IS NOT DISTINCT FROM expected;
    IF NOT FOUND THEN RAISE EXCEPTION 'stale'; END IF;
    UPDATE membership SET access_version=access_version+1 WHERE workspace_id=w AND id=member;
    RETURN next_id;
END $$;
-- No non-owner login role can call this primitive directly. The checked
-- apply_assignment path and narrow fixture wrapper are its only callers.

-- DATA01 tests the primitive's lock and overlap behavior without creating
-- production-style receipts or outbox effects. Limit this fixture capability
-- to the fixed synthetic identities in the disposable rehearsal databases.
CREATE FUNCTION customer_data.fixture_change_assignment(w uuid, actor uuid, member uuid, customer_key uuid,
    assignment_key uuid, expected uuid, starts timestamptz, ends timestamptz, revoke_now boolean)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,customer_data AS $$
BEGIN
    IF session_user <> 'turas_fixture'
        OR current_database() NOT IN ('turas_a','turas_b')
        OR NOT EXISTS (SELECT FROM probe p JOIN workspace x ON x.run_id=p.run_id
            WHERE p.kind='exercise' AND p.run_id=current_run() AND x.id=w)
        OR NOT (
            (w='00000000-0000-4000-8000-000000000100' AND actor='00000000-0000-4000-8000-000000000101'
                AND ((member='00000000-0000-4000-8000-000000000105' AND customer_key='00000000-0000-4000-8000-000000000001')
                  OR (member='00000000-0000-4000-8000-000000000106' AND customer_key='00000000-0000-4000-8000-000000000120')))
            OR (w='00000000-0000-4000-8000-000000000200' AND actor='00000000-0000-4000-8000-000000000201'
                AND member='00000000-0000-4000-8000-000000000205' AND customer_key='00000000-0000-4000-8000-000000000001')
        )
    THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='42501'; END IF;
    RETURN change_assignment(w,actor,member,customer_key,assignment_key,expected,starts,ends,revoke_now);
END $$;
GRANT EXECUTE ON FUNCTION customer_data.fixture_change_assignment TO turas_fixture;

-- The admitted backend supplies transaction-local opaque identity metadata. Lock
-- before deriving any candidate choices. No grant or principal table is exposed.
CREATE FUNCTION customer_data.account_bindings(ids uuid[], label text)
RETURNS TABLE(workspace uuid, actor uuid, principal uuid, role text, active boolean,
    policy integer, access integer, customer uuid, generation integer, assignment uuid,
    revision uuid, "from" double precision, until double precision, purpose text, audience text, destination text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,customer_data AS $$
DECLARE w uuid := nullif(current_setting('turas.workspace',true),'')::uuid;
    who uuid := nullif(current_setting('turas.actor',true),'')::uuid;
    person uuid := nullif(current_setting('turas.principal',true),'')::uuid;
    aud text := current_setting('turas.audience',true); dest text := current_setting('turas.destination',true);
    m membership%ROWTYPE;
BEGIN
    -- The migration's opening guard protects installation; this guard also
    -- denies a copied function on any persistent application database.
    IF current_database() NOT IN ('turas_a','turas_b','turas_rollback') THEN RETURN; END IF;
    IF (ids IS NULL)=(label IS NULL) OR (ids IS NOT NULL AND coalesce(cardinality(ids),0) NOT BETWEEN 1 AND 20)
       OR current_setting('turas.ceiling',true) IS NULL OR current_setting('turas.ceiling',true) NOT IN ('delivery','internal')
       OR (aud='internal' AND current_setting('turas.ceiling',true)<>'internal')
       OR aud IS NULL OR aud NOT IN ('internal','delivery') OR dest IS NULL OR dest NOT IN ('profile','conversation','export')
       OR current_setting('turas.policy',true) IS DISTINCT FROM '1' THEN RETURN; END IF;
    PERFORM 1 FROM workspace x WHERE x.id=w AND x.state='active' AND x.policy_revision=1 FOR SHARE;
    IF NOT FOUND THEN RETURN; END IF;
    SELECT x.* INTO m FROM membership x WHERE x.workspace_id=w AND x.id=who AND x.principal_id=person
        AND x.state='active' AND x.access_version::text=current_setting('turas.access',true) FOR SHARE;
    IF NOT FOUND OR (m.role='Partner' AND aud<>'delivery') THEN RETURN; END IF;
    RETURN QUERY SELECT w,who,person,m.role,true,1,m.access_version::integer,c.id,c.generation::integer,
        g.parent_id,g.id,coalesce(extract(epoch FROM g.valid_from)*1000,0)::double precision,
        (extract(epoch FROM least(g.valid_to,g.revoked_at))*1000)::double precision,'delivery'::text,aud,dest
    FROM customer c LEFT JOIN LATERAL (
        SELECT r.parent_id,r.id,r.valid_from,r.valid_to,r.revoked_at FROM customer_assignment a
        JOIN customer_assignment_revision r ON (r.workspace_id,r.customer_id,r.parent_id,r.id)=
          (a.workspace_id,a.customer_id,a.id,a.head_revision_id)
        WHERE (a.workspace_id,a.customer_id,a.membership_id)=(w,c.id,who) AND m.role='Partner'
          AND r.purpose='delivery' AND r.valid_from<=clock_timestamp()
          AND clock_timestamp()<coalesce(least(r.valid_to,r.revoked_at)::timestamptz,'infinity')
    ) g ON true
    WHERE c.workspace_id=w AND c.id=ANY(nullif(current_setting('turas.customers',true),'')::uuid[]) AND c.lifecycle<>'inactive' AND (m.role IN ('Admin','User') OR g.id IS NOT NULL)
        AND (c.id=ANY(ids) OR c.display_name=label) ORDER BY c.id FOR SHARE OF c;
END $$;
GRANT EXECUTE ON FUNCTION customer_data.account_bindings TO turas_service;
CREATE POLICY authorized_account ON customer_data.customer FOR SELECT TO turas_service USING (
    run_id=customer_data.current_run() AND EXISTS (SELECT FROM customer_data.account_bindings(ARRAY[id],NULL) b
        WHERE b.workspace=workspace_id AND b.customer=id));
GRANT SELECT (workspace_id,id,display_name,delivery_marker) ON customer_data.customer TO turas_service;
CREATE FUNCTION customer_data.internal_account(key_id uuid) RETURNS text LANGUAGE sql VOLATILE
SECURITY DEFINER SET search_path=pg_catalog,customer_data AS $$
    SELECT c.internal_marker FROM account_bindings(ARRAY[key_id],NULL) b JOIN customer c
        ON (c.workspace_id,c.id)=(b.workspace,b.customer)
    WHERE b.role IN ('Admin','User') AND b.audience='internal'
$$;
GRANT EXECUTE ON FUNCTION customer_data.internal_account TO turas_service;

CREATE TABLE customer_data.operation (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    key uuid NOT NULL, actor_id uuid NOT NULL CHECK (actor_id=created_by),
    action text NOT NULL CHECK (action IN ('changeAssignment','writeRecord','ingestEvidence','proposeEvidence','editProposal','reproposeEvidence','decideEvidence','issueAssessment','reviewRequirement')), customer_id uuid,
    target_kind text NOT NULL CHECK (target_kind IN ('assignment','evidence','record','scope','assessment')), target_id uuid NOT NULL,
    assignment_parent uuid GENERATED ALWAYS AS (CASE WHEN target_kind='assignment' THEN target_id END) STORED,
    expected_revision_id uuid, input_digest customer_data.digest NOT NULL,
    policy_revision customer_data.counter NOT NULL, correlation_id uuid NOT NULL,
    status text NOT NULL CHECK (status IN ('claimed','committed','duplicate')),
    receipt_id uuid, existing_result_id uuid, committed_at customer_data.instant,
    CHECK (customer_id IS NOT NULL),
    CHECK ((action IN ('issueAssessment','reviewRequirement') AND target_kind='assessment') OR (action='changeAssignment' AND target_kind='assignment') OR (action='writeRecord' AND target_kind IN ('scope','record')) OR (action IN ('ingestEvidence','proposeEvidence','editProposal','reproposeEvidence','decideEvidence') AND target_kind='evidence')),
    CHECK ((status='claimed')=(committed_at IS NULL) AND (status='committed')=(receipt_id IS NOT NULL)
        AND (status='duplicate')=(existing_result_id IS NOT NULL)),
    UNIQUE (workspace_id,key), UNIQUE (workspace_id,customer_id,id),
    UNIQUE (workspace_id,customer_id,id,target_kind,target_id),
    UNIQUE (workspace_id,id,actor_id,action,correlation_id),
    FOREIGN KEY (workspace_id,actor_id) REFERENCES customer_data.membership(workspace_id,id),
    FOREIGN KEY (workspace_id,customer_id,assignment_parent) REFERENCES customer_data.customer_assignment(workspace_id,customer_id,id) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY (workspace_id,customer_id,assignment_parent,expected_revision_id)
        REFERENCES customer_data.customer_assignment_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY (workspace_id,customer_id,assignment_parent,existing_result_id)
        REFERENCES customer_data.customer_assignment_revision(workspace_id,customer_id,parent_id,id)
);

CREATE TABLE customer_data.receipt (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    operation_id uuid NOT NULL, customer_id uuid NOT NULL, effect_id uuid NOT NULL,
    result_kind text NOT NULL CHECK (result_kind IN ('assignment','evidence','record','scope','assessment')), result_revision_id uuid NOT NULL,
    assignment_parent uuid GENERATED ALWAYS AS (CASE WHEN result_kind='assignment' THEN effect_id END) STORED,
    decided_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (workspace_id,operation_id), UNIQUE (workspace_id,customer_id,operation_id,id),
    FOREIGN KEY (workspace_id,customer_id,operation_id,result_kind,effect_id)
        REFERENCES customer_data.operation(workspace_id,customer_id,id,target_kind,target_id),
    FOREIGN KEY (workspace_id,customer_id,assignment_parent,result_revision_id)
        REFERENCES customer_data.customer_assignment_revision(workspace_id,customer_id,parent_id,id)
);

CREATE TABLE customer_data.audit_event (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    actor_id uuid NOT NULL CHECK (actor_id=created_by), opaque_subject uuid NOT NULL,
    action text NOT NULL CHECK (action IN ('changeAssignment','readReceipt','writeRecord','ingestEvidence','proposeEvidence','editProposal','reproposeEvidence','decideEvidence','issueAssessment','reviewRequirement')), scope_revision_id uuid,
    policy_revision customer_data.counter NOT NULL, decision text NOT NULL CHECK (decision IN ('success','denied','reuse','security')),
    reason_code text NOT NULL CHECK (reason_code IN ('accepted','unavailable','stale','key_reuse','replayed')),
    -- An audit event occurs when it is recorded; two independent defaults
    -- allow a fabricated or inconsistent timeline for the same event.
    occurred_at customer_data.instant GENERATED ALWAYS AS (created_at) STORED, correlation_id uuid NOT NULL, operation_id uuid,
    CHECK (scope_revision_id IS NULL), CHECK ((decision='success')=(operation_id IS NOT NULL)),
    UNIQUE (workspace_id,operation_id),
    FOREIGN KEY (workspace_id,actor_id) REFERENCES customer_data.membership(workspace_id,id),
    FOREIGN KEY (workspace_id,operation_id,actor_id,action,correlation_id)
        REFERENCES customer_data.operation(workspace_id,id,actor_id,action,correlation_id)
);

ALTER TABLE customer_data.operation ADD CONSTRAINT own_receipt
    FOREIGN KEY (workspace_id,customer_id,id,receipt_id)
    REFERENCES customer_data.receipt(workspace_id,customer_id,operation_id,id) DEFERRABLE INITIALLY DEFERRED;
CREATE FUNCTION customer_data.terminal_operation() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,customer_data AS $$
BEGIN
    IF EXISTS (SELECT FROM operation o WHERE (o.workspace_id,o.id)=(NEW.workspace_id,NEW.id)
        AND (o.status='claimed' OR (o.status='committed' AND NOT EXISTS (
            SELECT FROM audit_event a WHERE (a.workspace_id,a.operation_id)=(o.workspace_id,o.id)))))
    THEN RAISE EXCEPTION 'incomplete operation'; END IF;
    RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER terminal_operation AFTER INSERT OR UPDATE ON customer_data.operation
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION customer_data.terminal_operation();
ALTER TABLE customer_data.customer_assignment ADD COLUMN stream_position integer NOT NULL DEFAULT 0 CHECK (stream_position>=0);
ALTER TABLE customer_data.membership ADD UNIQUE (workspace_id,id,principal_id);

CREATE TABLE customer_data.outbox (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    operation_id uuid NOT NULL, ordinal customer_data.counter NOT NULL CHECK (ordinal=1), customer_id uuid NOT NULL,
    subject_kind text NOT NULL CHECK (subject_kind IN ('assignment','evidence','record','scope','assessment')), aggregate_id uuid NOT NULL,
    assignment_parent uuid GENERATED ALWAYS AS (CASE WHEN subject_kind='assignment' THEN aggregate_id END) STORED,
    aggregate_revision customer_data.counter NOT NULL, position customer_data.counter NOT NULL,
    event_type text NOT NULL CHECK ((subject_kind='assignment' AND event_type='access.changed') OR
        (subject_kind='record' AND event_type='record.changed') OR (subject_kind='scope' AND event_type='scope.changed') OR
        (subject_kind='assessment' AND event_type IN ('assessment.issued','requirement.accepted','requirement.disputed')) OR
        (subject_kind='evidence' AND event_type IN ('evidence.proposed','evidence.admitted','evidence.conflicted','evidence.withdrawn','evidence.disputed','evidence.expired'))), occurred_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (workspace_id,operation_id,ordinal), UNIQUE (workspace_id,customer_id,id),
    UNIQUE (workspace_id,customer_id,subject_kind,aggregate_id,position),
    UNIQUE (workspace_id,customer_id,id,aggregate_id,aggregate_revision),
    FOREIGN KEY (workspace_id,customer_id,operation_id,subject_kind,aggregate_id)
        REFERENCES customer_data.operation(workspace_id,customer_id,id,target_kind,target_id),
    FOREIGN KEY (workspace_id,customer_id,assignment_parent,aggregate_revision)
        REFERENCES customer_data.customer_assignment_revision(workspace_id,customer_id,parent_id,number)
);

CREATE TABLE customer_data.delivery (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, event_id uuid NOT NULL,
    recipient text NOT NULL CHECK (recipient IN ('posture-refresh','draft-refresh')),
    state text NOT NULL DEFAULT 'ready' CHECK (state IN ('ready','leased','uncertain','done','suppressed','blocked')),
    attempt integer NOT NULL DEFAULT 0 CHECK (attempt BETWEEN 0 AND 3), due_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    lease_id uuid, lease_until customer_data.instant, last_reason text, destination_key uuid,
    dispatch_token uuid, dispatch_until customer_data.instant,
    CHECK ((destination_key IS NULL)=(dispatch_token IS NULL) AND (dispatch_token IS NULL)=(dispatch_until IS NULL)),
    CHECK ((state='leased')=(lease_id IS NOT NULL) AND (lease_id IS NULL)=(lease_until IS NULL)),
    CHECK (state<>'uncertain' OR destination_key IS NOT NULL),
    UNIQUE (workspace_id,event_id,recipient), UNIQUE (workspace_id,customer_id,event_id,recipient),
    UNIQUE (workspace_id,destination_key),
    FOREIGN KEY (workspace_id,customer_id,event_id) REFERENCES customer_data.outbox(workspace_id,customer_id,id)
);

CREATE TABLE customer_data.dispatch_binding (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, event_id uuid NOT NULL, recipient text NOT NULL,
    principal_id uuid NOT NULL, membership_id uuid NOT NULL, access_version customer_data.counter NOT NULL,
    policy_revision customer_data.counter NOT NULL, assignment_id uuid, revision_id uuid NOT NULL,
    generation customer_data.counter NOT NULL, content_digest customer_data.digest NOT NULL,
    purpose text NOT NULL CHECK (purpose='delivery'), action text NOT NULL CHECK (action IN ('changeAssignment','writeRecord','ingestEvidence','proposeEvidence','editProposal','reproposeEvidence','decideEvidence','issueAssessment','reviewRequirement')),
    projection text NOT NULL CHECK (projection='marker'), audience text NOT NULL CHECK (audience='internal'),
    destination text NOT NULL CHECK (destination=recipient), expires_at customer_data.instant NOT NULL,
    UNIQUE (workspace_id,event_id,recipient),
    FOREIGN KEY (workspace_id,customer_id,event_id,recipient) REFERENCES customer_data.delivery(workspace_id,customer_id,event_id,recipient),
    FOREIGN KEY (workspace_id,membership_id,principal_id) REFERENCES customer_data.membership(workspace_id,id,principal_id),
    CHECK ((action='changeAssignment')=(assignment_id IS NOT NULL)),
    FOREIGN KEY (workspace_id,customer_id,event_id,assignment_id,generation)
        REFERENCES customer_data.outbox(workspace_id,customer_id,id,aggregate_id,aggregate_revision),
    FOREIGN KEY (workspace_id,customer_id,assignment_id,revision_id,generation)
        REFERENCES customer_data.customer_assignment_revision(workspace_id,customer_id,parent_id,id,number)
);

CREATE TABLE customer_data.consumer_cursor (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid, recipient text NOT NULL CHECK (recipient IN ('posture-refresh','draft-refresh')),
    subject_kind text NOT NULL CHECK (subject_kind IN ('assignment','evidence','record','scope','assessment')), aggregate_id uuid NOT NULL,
    assignment_parent uuid GENERATED ALWAYS AS (CASE WHEN subject_kind='assignment' THEN aggregate_id END) STORED,
    last_position integer NOT NULL DEFAULT 0 CHECK (last_position>=0),
    CHECK (customer_id IS NOT NULL),
    UNIQUE NULLS NOT DISTINCT (workspace_id,recipient,customer_id,subject_kind,aggregate_id),
    FOREIGN KEY (workspace_id,customer_id,assignment_parent) REFERENCES customer_data.customer_assignment(workspace_id,customer_id,id)
);

CREATE TABLE customer_data.refresh_marker (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, event_id uuid NOT NULL, recipient text NOT NULL,
    UNIQUE (workspace_id,event_id,recipient), UNIQUE (workspace_id,customer_id,event_id,recipient,id),
    FOREIGN KEY (workspace_id,customer_id,event_id,recipient) REFERENCES customer_data.delivery(workspace_id,customer_id,event_id,recipient)
);

CREATE TABLE customer_data.consumer_receipt (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, event_id uuid NOT NULL, recipient text NOT NULL,
    outcome text NOT NULL CHECK (outcome IN ('applied','suppressed')), effect_ref uuid,
    completed_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    CHECK ((outcome='applied')=(effect_ref IS NOT NULL)), UNIQUE (workspace_id,event_id,recipient),
    FOREIGN KEY (workspace_id,customer_id,event_id,recipient) REFERENCES customer_data.delivery(workspace_id,customer_id,event_id,recipient),
    FOREIGN KEY (workspace_id,customer_id,event_id,recipient,effect_ref)
        REFERENCES customer_data.refresh_marker(workspace_id,customer_id,event_id,recipient,id)
);

CREATE INDEX delivery_due ON customer_data.delivery(state,due_at,id);

-- Private primitive: callable only inside the issuer's authorized transaction.
-- The second statement sees a winner that committed while INSERT was waiting.
CREATE FUNCTION customer_data.claim_assignment(w uuid, who uuid, k uuid, c uuid, target uuid,
    expected uuid, fingerprint text, trace uuid) RETURNS customer_data.operation
LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog,customer_data AS $$
DECLARE op operation%ROWTYPE;
BEGIN
    INSERT INTO operation(workspace_id,created_by,key,actor_id,action,customer_id,target_kind,target_id,
        expected_revision_id,input_digest,policy_revision,correlation_id,status)
    VALUES(w,who,k,who,'changeAssignment',c,'assignment',target,expected,fingerprint,1,trace,'claimed')
    ON CONFLICT (workspace_id,key) DO NOTHING RETURNING * INTO op;
    IF NOT FOUND THEN
        SELECT * INTO STRICT op FROM operation WHERE workspace_id=w AND key=k FOR SHARE;
        IF op.actor_id<>who OR op.customer_id<>c OR op.status<>'committed' THEN
            RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001';
        END IF;
        IF (op.action,op.target_id,op.expected_revision_id,op.input_digest) IS DISTINCT FROM
            ('changeAssignment'::text,target,expected,fingerprint)
        THEN RAISE EXCEPTION 'key reuse' USING ERRCODE='P1002'; END IF;
    END IF;
    RETURN op;
END $$;

-- The checked command entry repeats membership checks on the same locks;
-- callers cannot supply SQL. Only the isolated fixture role receives a grant.
CREATE FUNCTION customer_data.apply_assignment(w uuid, who uuid, person uuid, version_no integer,
    k uuid, c uuid, target uuid, member uuid, expected uuid, starts timestamptz, ends timestamptz,
    revoking boolean, fingerprint text, trace uuid, deadline timestamptz)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,customer_data AS $$
DECLARE op operation%ROWTYPE; old_head uuid; changed uuid; rid uuid; eid uuid;
    seq integer; rev customer_assignment_revision%ROWTYPE; dest text;
BEGIN
    IF current_setting('transaction_isolation')<>'read committed' OR deadline IS NULL OR NOT isfinite(deadline)
        OR deadline<=clock_timestamp() THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
    PERFORM 1 FROM workspace WHERE id=w AND state='active' AND policy_revision=1 FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
    PERFORM 1 FROM membership WHERE workspace_id=w AND id IN (who,member) ORDER BY id FOR UPDATE;
    IF NOT EXISTS (SELECT FROM membership WHERE (workspace_id,id,principal_id,access_version)=(w,who,person,version_no)
        AND role='Admin' AND state='active') OR NOT EXISTS (SELECT FROM membership WHERE workspace_id=w AND id=member
        AND role='Partner' AND (state='active' OR revoking)) OR NOT EXISTS (SELECT FROM customer WHERE workspace_id=w
        AND id=c AND lifecycle<>'inactive') THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
    PERFORM 1 FROM customer_assignment WHERE workspace_id=w AND membership_id=member AND customer_id=c ORDER BY id FOR UPDATE;
    SELECT * INTO STRICT op FROM claim_assignment(w,who,k,c,target,expected,fingerprint,trace);
    IF op.status='committed' THEN RETURN false; END IF;
    PERFORM 1 FROM customer WHERE workspace_id=w AND id=c AND lifecycle<>'inactive' FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
    SELECT head_revision_id INTO old_head FROM customer_assignment WHERE workspace_id=w AND customer_id=c
        AND id=target AND membership_id=member FOR UPDATE;
    IF NOT FOUND AND EXISTS (SELECT FROM customer_assignment WHERE workspace_id=w AND id=target)
    THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
    IF old_head IS DISTINCT FROM expected THEN RAISE EXCEPTION 'stale' USING ERRCODE='P1003'; END IF;
    changed := change_assignment(w,who,member,c,target,expected,starts,ends,revoking);
    SELECT * INTO STRICT rev FROM customer_assignment_revision WHERE (workspace_id,customer_id,parent_id,id)=(w,c,target,changed);
    UPDATE customer_assignment SET stream_position=stream_position+1
        WHERE (workspace_id,customer_id,id,head_revision_id)=(w,c,target,changed) RETURNING stream_position INTO STRICT seq;
    INSERT INTO receipt(workspace_id,created_by,operation_id,customer_id,effect_id,result_kind,result_revision_id)
        VALUES(w,who,op.id,c,target,'assignment',changed) RETURNING id INTO rid;
    -- Only the isolated fixture login may inject an invalid audit decision.
    INSERT INTO audit_event(workspace_id,created_by,actor_id,opaque_subject,action,policy_revision,decision,reason_code,correlation_id,operation_id)
        VALUES(w,who,who,target,op.action,1,CASE WHEN session_user='turas_fixture' AND current_setting('turas.fail_audit',true)='on' THEN 'fault' ELSE 'success' END,
            'accepted',trace,op.id);
    INSERT INTO outbox(workspace_id,created_by,operation_id,ordinal,customer_id,subject_kind,aggregate_id,aggregate_revision,position,event_type)
        VALUES(w,who,op.id,1,c,'assignment',target,rev.number,seq,'access.changed') RETURNING id INTO eid;
    FOREACH dest IN ARRAY ARRAY['posture-refresh','draft-refresh'] LOOP
        INSERT INTO delivery(workspace_id,created_by,customer_id,event_id,recipient) VALUES(w,who,c,eid,dest);
        INSERT INTO dispatch_binding(workspace_id,created_by,customer_id,event_id,recipient,principal_id,membership_id,access_version,
            policy_revision,assignment_id,revision_id,generation,content_digest,purpose,action,projection,audience,destination,expires_at)
        VALUES(w,who,c,eid,dest,person,who,version_no,1,target,changed,rev.number,rev.content_digest,
            'delivery',op.action,'marker','internal',dest,deadline);
    END LOOP;
    UPDATE operation SET status='committed',committed_at=clock_timestamp(),receipt_id=rid
        WHERE workspace_id=w AND id=op.id AND status='claimed' AND clock_timestamp()<deadline;
    IF NOT FOUND THEN RAISE EXCEPTION 'expired' USING ERRCODE='P1001'; END IF;
    RETURN true;
END $$;
GRANT EXECUTE ON FUNCTION customer_data.apply_assignment TO turas_fixture;

CREATE FUNCTION customer_data.record_denial(w uuid, who uuid, person uuid, subject uuid, verb text, reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,customer_data AS $$
BEGIN
    INSERT INTO audit_event(workspace_id,created_by,actor_id,opaque_subject,action,policy_revision,decision,reason_code,correlation_id)
    SELECT w,who,who,subject,verb,x.policy_revision,'denied',reason,gen_random_uuid()
    FROM membership m JOIN workspace x ON x.id=m.workspace_id
    WHERE m.workspace_id=w AND m.id=who AND m.principal_id=person AND reason IN ('unavailable','key_reuse','stale');
END $$;
GRANT EXECUTE ON FUNCTION customer_data.record_denial TO turas_fixture;

CREATE FUNCTION customer_data.authorized_receipt(w uuid,who uuid,person uuid,version_no integer,k uuid,customer_key uuid,target uuid)
RETURNS SETOF customer_data.receipt LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,customer_data AS $$
BEGIN
    PERFORM 1 FROM workspace WHERE id=w AND policy_revision=1 AND state='active' FOR SHARE;
    IF NOT FOUND THEN RETURN; END IF;
    PERFORM 1 FROM membership WHERE (workspace_id,id,principal_id,access_version)=(w,who,person,version_no)
        AND role='Admin' AND state='active' FOR SHARE;
    IF NOT FOUND THEN RETURN; END IF;
    PERFORM 1 FROM customer WHERE workspace_id=w AND id=customer_key AND lifecycle<>'inactive' FOR SHARE;
    IF NOT FOUND THEN RETURN; END IF;
    RETURN QUERY SELECT r.* FROM operation o JOIN receipt r ON
        (r.workspace_id,r.customer_id,r.operation_id,r.id)=(o.workspace_id,o.customer_id,o.id,o.receipt_id)
        WHERE (o.workspace_id,o.actor_id,o.key,o.customer_id,o.target_id)=(w,who,k,customer_key,target)
          AND o.action='changeAssignment' AND o.status='committed';
END $$;
GRANT EXECUTE ON FUNCTION customer_data.authorized_receipt TO turas_fixture;

CREATE FUNCTION customer_data.envelope(e customer_data.outbox) RETURNS jsonb LANGUAGE sql STABLE AS $$
    SELECT jsonb_build_object('version',1,'eventId',e.id,'workspaceId',e.workspace_id,'customerId',e.customer_id,
        'subjectKind',e.subject_kind,'aggregateId',e.aggregate_id,'aggregateRevision',e.aggregate_revision,
        'position',e.position,'type',e.event_type,'operationId',e.operation_id,
        'occurredAt',to_char(e.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
$$;
CREATE FUNCTION customer_data.lease_due(dest text,deadline timestamptz,batch integer)
RETURNS TABLE(event jsonb,recipient text,lease uuid,until double precision)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,customer_data AS $$
BEGIN
    IF dest IS NULL OR dest NOT IN ('posture-refresh','draft-refresh') OR batch IS NULL
        OR batch NOT BETWEEN 1 AND 10 OR deadline IS NULL OR deadline<=clock_timestamp()
        OR deadline>clock_timestamp()+interval '30 seconds' THEN RAISE EXCEPTION 'invalid lease'; END IF;
    WITH expired AS (SELECT x.workspace_id,x.id FROM delivery x WHERE x.run_id=current_run() AND x.recipient=dest AND x.attempt>=3
        AND x.state='leased' AND x.lease_until<=clock_timestamp() ORDER BY x.due_at,x.id LIMIT batch FOR UPDATE SKIP LOCKED)
    UPDATE delivery d SET state='blocked',lease_id=NULL,lease_until=NULL,last_reason='exhausted'
        FROM expired WHERE (d.workspace_id,d.id)=(expired.workspace_id,expired.id);
    RETURN QUERY WITH due AS (
        SELECT x.workspace_id,x.id FROM delivery x WHERE x.run_id=current_run() AND x.recipient=dest
            AND x.attempt<3 AND (x.destination_key IS NULL OR x.last_reason IN ('confirmed','revoked'))
            AND ((x.state='ready' AND x.due_at<=clock_timestamp()) OR (x.state='leased' AND x.lease_until<=clock_timestamp()))
        ORDER BY x.due_at,x.id LIMIT batch FOR UPDATE SKIP LOCKED
    ), leased AS (
        UPDATE delivery d SET state='leased',lease_id=gen_random_uuid(),lease_until=deadline,attempt=d.attempt+1
        FROM due WHERE (d.workspace_id,d.id)=(due.workspace_id,due.id) RETURNING d.*
    ) SELECT envelope(e),l.recipient,l.lease_id,(extract(epoch FROM l.lease_until)*1000)::double precision
        FROM leased l JOIN outbox e ON (e.workspace_id,e.customer_id,e.id)=(l.workspace_id,l.customer_id,l.event_id)
        ORDER BY e.position;
END $$;
GRANT EXECUTE ON FUNCTION customer_data.lease_due TO turas_consumer;

-- Reclaim only an expired dispatch, including a lost third acknowledgement.
-- Discovery discloses neither the original token nor the destination key. The
-- replacement fence cannot send until destination() observes confirmed absence.
CREATE FUNCTION customer_data.recover_uncertain(dest text,deadline timestamptz,batch integer)
RETURNS TABLE(event jsonb,recipient text,lease uuid,until double precision)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,customer_data AS $$
BEGIN
    IF dest IS NULL OR dest NOT IN ('posture-refresh','draft-refresh') OR batch IS NULL OR batch NOT BETWEEN 1 AND 10
        OR deadline IS NULL OR deadline<=clock_timestamp() OR deadline>clock_timestamp()+interval '30 seconds'
        THEN RAISE EXCEPTION 'invalid lease'; END IF;
    RETURN QUERY WITH expired AS (
        SELECT x.workspace_id,x.id FROM delivery x WHERE x.run_id=current_run() AND x.recipient=dest
            AND x.state='uncertain' AND x.dispatch_until<=clock_timestamp()
        ORDER BY x.dispatch_until,x.id LIMIT batch FOR UPDATE SKIP LOCKED
    ), claimed AS (
        UPDATE delivery d SET dispatch_token=gen_random_uuid(),dispatch_until=deadline,last_reason='reconciling'
        FROM expired WHERE (d.workspace_id,d.id)=(expired.workspace_id,expired.id) AND deadline>clock_timestamp()
        RETURNING d.*
    ) SELECT envelope(e),c.recipient,c.dispatch_token,(extract(epoch FROM c.dispatch_until)*1000)::double precision
      FROM claimed c JOIN outbox e ON (e.workspace_id,e.customer_id,e.id)=(c.workspace_id,c.customer_id,c.event_id)
      ORDER BY e.position;
END $$;
GRANT EXECUTE ON FUNCTION customer_data.recover_uncertain TO turas_consumer;

-- The order here is shared with the command writer. Never lock the cursor and
-- then try to acquire authority locks, even when repairing a missing position.
CREATE FUNCTION customer_data.apply_delivery(w uuid,eid uuid,dest text,token uuid,payload jsonb)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,customer_data AS $$
DECLARE e outbox%ROWTYPE; b dispatch_binding%ROWTYPE; d delivery%ROWTYPE; m membership%ROWTYPE;
    x workspace%ROWTYPE; a customer_assignment%ROWTYPE; pos integer; eligible boolean; marker uuid; outcome_code text;
BEGIN
    SELECT * INTO e FROM outbox WHERE workspace_id=w AND id=eid;
    IF NOT FOUND OR envelope(e) IS DISTINCT FROM payload THEN RETURN 'refused'; END IF;
    SELECT * INTO b FROM dispatch_binding WHERE workspace_id=w AND event_id=eid AND recipient=dest;
    IF NOT FOUND THEN RETURN 'pause'; END IF;
    SELECT * INTO x FROM workspace WHERE id=w FOR SHARE;
    IF NOT FOUND OR x.policy_revision<>1 THEN RETURN 'pause'; END IF;
    SELECT * INTO m FROM membership WHERE workspace_id=w AND id=b.membership_id FOR SHARE;
    IF NOT FOUND THEN RETURN 'pause'; END IF;
    IF e.subject_kind='assignment' THEN
    SELECT * INTO a FROM customer_assignment WHERE (workspace_id,customer_id,id)=(w,e.customer_id,e.aggregate_id) FOR SHARE;
    IF NOT FOUND THEN RETURN 'pause'; END IF;
    PERFORM 1 FROM customer WHERE workspace_id=w AND id=e.customer_id AND lifecycle<>'inactive' FOR SHARE;
    eligible := FOUND AND x.state='active' AND x.policy_revision=b.policy_revision AND m.state='active' AND m.role='Admin'
        AND m.principal_id=b.principal_id AND m.access_version=b.access_version AND a.head_revision_id=b.revision_id
        AND a.generation=b.generation AND EXISTS (SELECT FROM customer_assignment_revision r
            WHERE (r.workspace_id,r.customer_id,r.parent_id,r.id,r.content_digest)=(w,e.customer_id,a.id,b.revision_id,b.content_digest)
              AND r.revoked_at IS NULL AND (r.valid_to IS NULL OR r.valid_to>clock_timestamp()));
    ELSE
        IF b.action='reviewRequirement' THEN
            PERFORM FROM review_decision rd JOIN review_grant g ON (g.workspace_id,g.customer_id,g.id)=(w,e.customer_id,rd.review_grant_id)
                WHERE (rd.workspace_id,rd.customer_id,rd.operation_id)=(w,e.customer_id,e.operation_id) FOR SHARE OF g;
            IF NOT FOUND THEN RETURN 'pause'; END IF;
        END IF;
        PERFORM 1 FROM customer WHERE workspace_id=w AND id=e.customer_id AND lifecycle<>'inactive' FOR SHARE;
        eligible:=FOUND AND x.state='active' AND x.policy_revision=b.policy_revision AND m.state='active' AND (m.role='Admin' OR (e.subject_kind='assessment' AND m.role='User'))
            AND m.principal_id=b.principal_id AND m.access_version=b.access_version AND record_current(e,b);
    END IF;
    INSERT INTO consumer_cursor(workspace_id,created_by,customer_id,recipient,subject_kind,aggregate_id)
        VALUES(w,b.membership_id,e.customer_id,dest,e.subject_kind,e.aggregate_id)
        ON CONFLICT (workspace_id,recipient,customer_id,subject_kind,aggregate_id) DO NOTHING;
    SELECT last_position INTO STRICT pos FROM consumer_cursor WHERE (workspace_id,recipient,customer_id,subject_kind,aggregate_id)=
        (w,dest,e.customer_id,e.subject_kind,e.aggregate_id) FOR UPDATE;
    IF e.position<=pos THEN RETURN 'duplicate'; END IF;
    SELECT * INTO STRICT d FROM delivery WHERE (workspace_id,customer_id,event_id,recipient)=(w,e.customer_id,eid,dest) FOR UPDATE;
    IF d.state<>'leased' OR d.lease_id IS DISTINCT FROM token OR d.lease_until<=clock_timestamp() THEN RETURN 'fenced'; END IF;
    IF e.position<>pos+1 THEN
        IF NOT EXISTS (SELECT FROM outbox WHERE (workspace_id,customer_id,subject_kind,aggregate_id,position)=
            (w,e.customer_id,e.subject_kind,e.aggregate_id,pos+1)) THEN RETURN 'pause'; END IF;
        RETURN 'repair';
    END IF;
    IF eligible AND b.expires_at>clock_timestamp() AND ((e.subject_kind<>'assignment' AND record_current(e,b)) OR EXISTS (
        SELECT FROM customer_assignment_revision r WHERE (r.workspace_id,r.customer_id,r.parent_id,r.id)=
          (w,e.customer_id,a.id,b.revision_id) AND r.valid_from<=clock_timestamp()
          AND clock_timestamp()<coalesce(least(r.valid_to,r.revoked_at)::timestamptz,'infinity'))) THEN
        INSERT INTO refresh_marker(workspace_id,created_by,customer_id,event_id,recipient)
            VALUES(w,b.membership_id,e.customer_id,eid,dest) RETURNING id INTO marker;
        outcome_code := 'applied';
    ELSE outcome_code := 'suppressed'; END IF;
    INSERT INTO consumer_receipt(workspace_id,created_by,customer_id,event_id,recipient,outcome,effect_ref)
        VALUES(w,b.membership_id,e.customer_id,eid,dest,outcome_code,marker);
    UPDATE consumer_cursor SET last_position=e.position WHERE (workspace_id,recipient,customer_id,subject_kind,aggregate_id,last_position)=
        (w,dest,e.customer_id,e.subject_kind,e.aggregate_id,pos);
    IF NOT FOUND THEN RAISE EXCEPTION 'lost position'; END IF;
    UPDATE delivery SET state=CASE WHEN marker IS NULL THEN 'suppressed' ELSE 'done' END,lease_id=NULL,lease_until=NULL
        WHERE workspace_id=w AND id=d.id AND lease_id=token AND lease_until>clock_timestamp()
          AND (marker IS NULL OR b.expires_at>clock_timestamp());
    IF NOT FOUND THEN RAISE EXCEPTION 'lost lease'; END IF;
    RETURN outcome_code;
END $$;
GRANT EXECUTE ON FUNCTION customer_data.apply_delivery TO turas_consumer;
ALTER TABLE customer_data.delivery ADD UNIQUE(workspace_id,customer_id,event_id,recipient,destination_key);

CREATE TABLE customer_data.sink_receipt (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, event_id uuid NOT NULL, recipient text NOT NULL, destination_key uuid NOT NULL,
    UNIQUE (workspace_id,destination_key), UNIQUE (workspace_id,event_id,recipient),
    FOREIGN KEY (workspace_id,customer_id,event_id,recipient,destination_key)
        REFERENCES customer_data.delivery(workspace_id,customer_id,event_id,recipient,destination_key)
);

-- A destination is simulated by a separate durable receipt transaction. The
-- persisted key is never cleared, even when the lease is lost or renewed.
CREATE FUNCTION customer_data.destination(w uuid,eid uuid,dest text,token uuid,step text,payload jsonb)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,customer_data AS $$
DECLARE e outbox%ROWTYPE; b dispatch_binding%ROWTYPE; d delivery%ROWTYPE; allowed boolean; prior integer;
BEGIN
    SELECT * INTO STRICT e FROM outbox WHERE workspace_id=w AND id=eid;
    IF envelope(e) IS DISTINCT FROM payload THEN RETURN 'refused'; END IF;
    SELECT * INTO STRICT b FROM dispatch_binding WHERE workspace_id=w AND event_id=eid AND recipient=dest;
    PERFORM 1 FROM workspace WHERE id=w AND policy_revision=1 FOR SHARE;
    IF NOT FOUND THEN RETURN 'pause'; END IF;
    PERFORM 1 FROM membership WHERE workspace_id=w AND id=b.membership_id FOR SHARE;
    IF b.action='reviewRequirement' THEN
        PERFORM FROM review_decision rd JOIN review_grant g ON (g.workspace_id,g.customer_id,g.id)=(w,e.customer_id,rd.review_grant_id)
            WHERE (rd.workspace_id,rd.customer_id,rd.operation_id)=(w,e.customer_id,e.operation_id) FOR SHARE OF g;
        IF NOT FOUND THEN RETURN 'pause'; END IF;
    ELSE
        PERFORM 1 FROM customer_assignment WHERE (workspace_id,customer_id,id)=(w,e.customer_id,e.aggregate_id) FOR SHARE;
    END IF;
    PERFORM 1 FROM customer WHERE workspace_id=w AND id=e.customer_id FOR SHARE;
    SELECT last_position INTO prior FROM consumer_cursor WHERE (workspace_id,customer_id,subject_kind,aggregate_id,recipient)=
        (w,e.customer_id,e.subject_kind,e.aggregate_id,dest) FOR UPDATE;
    SELECT * INTO STRICT d FROM delivery WHERE workspace_id=w AND event_id=eid AND recipient=dest FOR UPDATE;
    IF d.state='uncertain' AND (token IS NULL OR d.dispatch_token IS DISTINCT FROM token
        OR d.dispatch_until IS NULL OR d.dispatch_until<=clock_timestamp()) THEN RETURN 'fenced'; END IF;
    IF coalesce(prior,0)+1<>e.position THEN RETURN 'pause'; END IF;
    IF d.state='uncertain' AND step='reconcile' AND EXISTS (SELECT FROM sink_receipt s WHERE s.workspace_id=w AND s.destination_key=d.destination_key) THEN
        -- Confirmed effects must still settle after authority loss. This local
        -- lease never extends dispatch authority; apply_delivery rechecks it.
        UPDATE delivery SET state='leased',lease_id=token,lease_until=least(d.dispatch_until,clock_timestamp()+interval '10 seconds'),last_reason='confirmed'
        WHERE workspace_id=w AND id=d.id AND dispatch_until>clock_timestamp();
        IF NOT FOUND THEN RETURN 'fenced'; END IF;
        RETURN 'settle';
    END IF;
    SELECT EXISTS (SELECT FROM workspace x JOIN membership m ON m.workspace_id=x.id
        JOIN customer c ON c.workspace_id=x.id JOIN customer_assignment a ON (a.workspace_id,a.customer_id)=(x.id,c.id)
        JOIN customer_assignment_revision r ON (r.workspace_id,r.customer_id,r.parent_id,r.id)=(w,c.id,a.id,a.head_revision_id)
        WHERE x.id=w AND x.state='active' AND x.policy_revision=b.policy_revision AND m.id=b.membership_id AND m.principal_id=b.principal_id
          AND m.state='active' AND m.role='Admin' AND m.access_version=b.access_version AND c.id=b.customer_id AND c.lifecycle<>'inactive'
          AND a.id=b.assignment_id AND a.generation=b.generation AND r.id=b.revision_id AND r.content_digest=b.content_digest
          AND r.valid_from<=clock_timestamp() AND clock_timestamp()<coalesce(least(r.valid_to,r.revoked_at)::timestamptz,'infinity')
          AND b.expires_at>clock_timestamp()) INTO allowed;
    IF b.action='reviewRequirement' THEN
        allowed:=b.expires_at>clock_timestamp() AND record_current(e,b) AND EXISTS(
            SELECT FROM workspace x JOIN membership m ON m.workspace_id=x.id JOIN customer c ON c.workspace_id=x.id
            WHERE (x.id,x.state,x.policy_revision,m.id,m.principal_id,m.access_version,m.state,c.id)=
                (w,'active',b.policy_revision,b.membership_id,b.principal_id,b.access_version,'active',e.customer_id)
                AND m.role IN ('Admin','User') AND c.lifecycle<>'inactive');
    END IF;
    IF step='prepare' AND d.state='leased' AND d.lease_id=token AND d.lease_until>clock_timestamp() AND d.destination_key IS NULL THEN
        IF NOT allowed THEN RETURN 'suppress'; END IF;
        UPDATE delivery SET state='uncertain',destination_key=gen_random_uuid(),dispatch_token=token,dispatch_until=least(d.lease_until,b.expires_at),lease_id=NULL,lease_until=NULL,
            last_reason='prepared' WHERE workspace_id=w AND id=d.id AND least(d.lease_until,b.expires_at)>clock_timestamp();
        IF NOT FOUND THEN RETURN 'fenced'; END IF;
        RETURN 'prepared';
    END IF;
    IF d.state<>'uncertain' THEN RETURN 'pause'; END IF;
    IF step='reconcile' THEN
        IF NOT allowed THEN
            UPDATE delivery SET state='leased',lease_id=token,lease_until=least(d.dispatch_until,clock_timestamp()+interval '10 seconds'),last_reason='revoked'
            WHERE workspace_id=w AND id=d.id AND dispatch_until>clock_timestamp();
            IF NOT FOUND THEN RETURN 'fenced'; END IF;
            RETURN 'suppress';
        END IF;
        IF d.attempt>=3 THEN
            UPDATE delivery SET state='blocked',last_reason='exhausted' WHERE workspace_id=w AND id=d.id AND dispatch_until>clock_timestamp();
            IF NOT FOUND THEN RETURN 'fenced'; END IF;
            RETURN 'blocked';
        END IF;
        UPDATE delivery SET attempt=attempt+1,dispatch_until=least(d.dispatch_until,b.expires_at,clock_timestamp()+interval '10 seconds'),last_reason='prepared'
        WHERE workspace_id=w AND id=d.id AND least(d.dispatch_until,b.expires_at)>clock_timestamp();
        IF NOT FOUND THEN RETURN 'fenced'; END IF;
        RETURN 'retry';
    END IF;
    IF step='send' AND allowed AND d.dispatch_until>clock_timestamp() AND d.last_reason='prepared' THEN
        INSERT INTO sink_receipt(workspace_id,created_by,customer_id,event_id,recipient,destination_key)
            SELECT w,b.membership_id,e.customer_id,eid,dest,d.destination_key
            WHERE least(d.dispatch_until,b.expires_at)>clock_timestamp()
            ON CONFLICT (workspace_id,destination_key) DO NOTHING;
        IF NOT FOUND THEN RETURN 'pause'; END IF;
        UPDATE delivery SET last_reason='sent' WHERE workspace_id=w AND id=d.id;
        RETURN 'sent';
    END IF;
    RETURN 'pause';
END $$;
GRANT EXECUTE ON FUNCTION customer_data.destination TO turas_consumer;

-- Synthetic issuer control for the inactivation/regrant barrier. No application
-- login can change identity, grant itself a role or reset an access version.
CREATE FUNCTION customer_data.issuer_state(w uuid,who uuid,enabled boolean) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,customer_data AS $$
DECLARE v integer;
BEGIN
    PERFORM 1 FROM workspace WHERE id=w FOR UPDATE;
    UPDATE membership SET state=CASE WHEN enabled THEN 'active' ELSE 'inactive' END
        WHERE workspace_id=w AND id=who AND (state='active')<>enabled
        RETURNING access_version INTO STRICT v;
    RETURN v;
END $$;
GRANT EXECUTE ON FUNCTION customer_data.issuer_state TO turas_fixture;

CREATE FUNCTION customer_data.current_issuer(w uuid,who uuid,person uuid,version_no integer,c uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,customer_data AS $$
BEGIN
    PERFORM 1 FROM workspace WHERE id=w AND policy_revision=1 AND state='active' FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;
    PERFORM 1 FROM membership WHERE (workspace_id,id,principal_id,access_version)=(w,who,person,version_no)
        AND role='Admin' AND state='active' FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;
    PERFORM 1 FROM customer WHERE workspace_id=w AND id=c AND lifecycle<>'inactive' FOR SHARE;
    RETURN FOUND;
END $$;
GRANT EXECUTE ON FUNCTION customer_data.current_issuer TO turas_fixture;

CREATE TABLE customer_data.relationship (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    head_revision_id uuid, generation customer_data.counter NOT NULL DEFAULT 1,
    stream_position integer NOT NULL DEFAULT 0 CHECK(stream_position>=0)
);

CREATE TABLE customer_data.relationship_revision (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    parent_id uuid NOT NULL, number customer_data.counter NOT NULL, predecessor_id uuid,
    predecessor_number integer GENERATED ALWAYS AS (number-1) STORED,
    author_id uuid NOT NULL, recorded_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    content_digest customer_data.digest NOT NULL, CHECK (author_id=created_by),
    CHECK ((number=1)=(predecessor_id IS NULL)),
    UNIQUE (workspace_id,customer_id,parent_id,id), UNIQUE (workspace_id,customer_id,parent_id,number), UNIQUE (workspace_id,customer_id,parent_id,id,number),
    FOREIGN KEY (workspace_id,author_id) REFERENCES customer_data.membership(workspace_id,id),
    FOREIGN KEY (workspace_id,customer_id,parent_id) REFERENCES customer_data.relationship(workspace_id,customer_id,id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,parent_id,predecessor_id,predecessor_number) REFERENCES customer_data.relationship_revision(workspace_id,customer_id,parent_id,id,number) DEFERRABLE,
    party_ref customer_data.opaque_ref NOT NULL,
    role text NOT NULL CHECK(role IN ('sponsor','technical-owner','strategic-owner','TAM','partner','delivery-lead','operator','support','approver')),
    team_id uuid, responsibility customer_data.passage NOT NULL, valid_from customer_data.instant NOT NULL,
    valid_to customer_data.instant, designation_evidence_id uuid, CHECK(valid_from<valid_to)
);

ALTER TABLE customer_data.relationship ADD FOREIGN KEY (workspace_id,customer_id,id,head_revision_id) REFERENCES customer_data.relationship_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE;
CREATE INDEX relationship_timeline ON customer_data.relationship_revision(workspace_id,customer_id,parent_id,recorded_at,id);
ALTER TABLE customer_data.customer ADD COLUMN head_revision_id uuid, ADD COLUMN stream_position integer NOT NULL DEFAULT 0 CHECK(stream_position>=0);

CREATE TABLE customer_data.customer_profile_revision (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    parent_id uuid NOT NULL, number customer_data.counter NOT NULL, predecessor_id uuid,
    predecessor_number integer GENERATED ALWAYS AS (number-1) STORED,
    author_id uuid NOT NULL, recorded_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    content_digest customer_data.digest NOT NULL, CHECK (author_id=created_by),
    CHECK ((number=1)=(predecessor_id IS NULL)),
    UNIQUE (workspace_id,customer_id,parent_id,id), UNIQUE (workspace_id,customer_id,parent_id,number), UNIQUE (workspace_id,customer_id,parent_id,id,number),
    FOREIGN KEY (workspace_id,author_id) REFERENCES customer_data.membership(workspace_id,id),
    CHECK (parent_id=customer_id),
    FOREIGN KEY (workspace_id,customer_id,parent_id,predecessor_id,predecessor_number) REFERENCES customer_data.customer_profile_revision(workspace_id,customer_id,parent_id,id,number) DEFERRABLE,
    display_name customer_data.passage NOT NULL, lifecycle text NOT NULL CHECK(lifecycle IN ('prospect','active','inactive')),
    effective_from customer_data.instant NOT NULL, footprint text NOT NULL CHECK(footprint IN ('greenfield','web','agent-gateway','mixed')),
    entry_motion text NOT NULL CHECK(entry_motion IN ('agent-first','citizen-first','gateway-first','web-first','ADLC-first')),
    existing_capabilities customer_data.passage NOT NULL, business_sponsor_id uuid, technical_owner_id uuid, strategic_owner_id uuid,
    FOREIGN KEY (workspace_id,customer_id,business_sponsor_id) REFERENCES customer_data.relationship_revision(workspace_id,customer_id,id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,technical_owner_id) REFERENCES customer_data.relationship_revision(workspace_id,customer_id,id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,strategic_owner_id) REFERENCES customer_data.relationship_revision(workspace_id,customer_id,id) DEFERRABLE
);

ALTER TABLE customer_data.customer ADD FOREIGN KEY (workspace_id,id,head_revision_id) REFERENCES customer_data.customer_profile_revision(workspace_id,customer_id,id) DEFERRABLE;
CREATE INDEX customer_profile_timeline ON customer_data.customer_profile_revision(workspace_id,customer_id,parent_id,recorded_at,id);

CREATE TABLE customer_data.business_function (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    name customer_data.passage NOT NULL
);

CREATE TABLE customer_data.business_unit (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    name customer_data.passage NOT NULL
);

CREATE TABLE customer_data.team (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    head_revision_id uuid, generation customer_data.counter NOT NULL DEFAULT 1,
    stream_position integer NOT NULL DEFAULT 0 CHECK(stream_position>=0)
);

CREATE TABLE customer_data.team_revision (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    parent_id uuid NOT NULL, number customer_data.counter NOT NULL, predecessor_id uuid,
    predecessor_number integer GENERATED ALWAYS AS (number-1) STORED,
    author_id uuid NOT NULL, recorded_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    content_digest customer_data.digest NOT NULL, CHECK (author_id=created_by),
    CHECK ((number=1)=(predecessor_id IS NULL)),
    UNIQUE (workspace_id,customer_id,parent_id,id), UNIQUE (workspace_id,customer_id,parent_id,number), UNIQUE (workspace_id,customer_id,parent_id,id,number),
    FOREIGN KEY (workspace_id,author_id) REFERENCES customer_data.membership(workspace_id,id),
    FOREIGN KEY (workspace_id,customer_id,parent_id) REFERENCES customer_data.team(workspace_id,customer_id,id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,parent_id,predecessor_id,predecessor_number) REFERENCES customer_data.team_revision(workspace_id,customer_id,parent_id,id,number) DEFERRABLE,
    name customer_data.passage NOT NULL, function_id uuid NOT NULL, unit_id uuid NOT NULL, accountable_owner_id uuid NOT NULL,
    FOREIGN KEY (workspace_id,customer_id,function_id) REFERENCES customer_data.business_function(workspace_id,customer_id,id) DEFERRABLE, FOREIGN KEY (workspace_id,customer_id,unit_id) REFERENCES customer_data.business_unit(workspace_id,customer_id,id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,accountable_owner_id) REFERENCES customer_data.relationship_revision(workspace_id,customer_id,id) DEFERRABLE
);

ALTER TABLE customer_data.team ADD FOREIGN KEY (workspace_id,customer_id,id,head_revision_id) REFERENCES customer_data.team_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE;
CREATE INDEX team_timeline ON customer_data.team_revision(workspace_id,customer_id,parent_id,recorded_at,id);
ALTER TABLE customer_data.relationship_revision ADD FOREIGN KEY (workspace_id,customer_id,team_id) REFERENCES customer_data.team(workspace_id,customer_id,id) DEFERRABLE;

CREATE TABLE customer_data.workload (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    head_revision_id uuid, generation customer_data.counter NOT NULL DEFAULT 1,
    stream_position integer NOT NULL DEFAULT 0 CHECK(stream_position>=0)
);

CREATE TABLE customer_data.workload_revision (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    parent_id uuid NOT NULL, number customer_data.counter NOT NULL, predecessor_id uuid,
    predecessor_number integer GENERATED ALWAYS AS (number-1) STORED,
    author_id uuid NOT NULL, recorded_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    content_digest customer_data.digest NOT NULL, CHECK (author_id=created_by),
    CHECK ((number=1)=(predecessor_id IS NULL)),
    UNIQUE (workspace_id,customer_id,parent_id,id), UNIQUE (workspace_id,customer_id,parent_id,number), UNIQUE (workspace_id,customer_id,parent_id,id,number),
    FOREIGN KEY (workspace_id,author_id) REFERENCES customer_data.membership(workspace_id,id),
    FOREIGN KEY (workspace_id,customer_id,parent_id) REFERENCES customer_data.workload(workspace_id,customer_id,id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,parent_id,predecessor_id,predecessor_number) REFERENCES customer_data.workload_revision(workspace_id,customer_id,parent_id,id,number) DEFERRABLE,
    name customer_data.passage NOT NULL, purpose customer_data.passage NOT NULL, environment customer_data.passage NOT NULL,
    operating_owner_id uuid NOT NULL, architecture_revision uuid NOT NULL, uses_model boolean NOT NULL,
    risk text NOT NULL CHECK(risk IN ('low','medium','high','unknown')), FOREIGN KEY (workspace_id,customer_id,operating_owner_id) REFERENCES customer_data.relationship_revision(workspace_id,customer_id,id) DEFERRABLE
);

ALTER TABLE customer_data.workload ADD FOREIGN KEY (workspace_id,customer_id,id,head_revision_id) REFERENCES customer_data.workload_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE;
CREATE INDEX workload_timeline ON customer_data.workload_revision(workspace_id,customer_id,parent_id,recorded_at,id);

CREATE TABLE customer_data.capability_scope (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    head_revision_id uuid, generation customer_data.counter NOT NULL DEFAULT 1,
    stream_position integer NOT NULL DEFAULT 0 CHECK(stream_position>=0)
);

CREATE TABLE customer_data.capability_scope_revision (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    parent_id uuid NOT NULL, number customer_data.counter NOT NULL, predecessor_id uuid,
    predecessor_number integer GENERATED ALWAYS AS (number-1) STORED,
    author_id uuid NOT NULL, recorded_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    content_digest customer_data.digest NOT NULL, CHECK (author_id=created_by),
    CHECK ((number=1)=(predecessor_id IS NULL)),
    UNIQUE (workspace_id,customer_id,parent_id,id), UNIQUE (workspace_id,customer_id,parent_id,number), UNIQUE (workspace_id,customer_id,parent_id,id,number),
    FOREIGN KEY (workspace_id,author_id) REFERENCES customer_data.membership(workspace_id,id),
    FOREIGN KEY (workspace_id,customer_id,parent_id) REFERENCES customer_data.capability_scope(workspace_id,customer_id,id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,parent_id,predecessor_id,predecessor_number) REFERENCES customer_data.capability_scope_revision(workspace_id,customer_id,parent_id,id,number) DEFERRABLE,
    kind text NOT NULL CHECK(kind IN ('pair','group','portfolio')), risk text NOT NULL CHECK(risk IN ('low','medium','high','unknown')),
    effective_from customer_data.instant NOT NULL, member_count integer NOT NULL CHECK(member_count BETWEEN 1 AND 100 AND (kind<>'pair' OR member_count=1))
);

ALTER TABLE customer_data.capability_scope ADD FOREIGN KEY (workspace_id,customer_id,id,head_revision_id) REFERENCES customer_data.capability_scope_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE;
CREATE INDEX capability_scope_timeline ON customer_data.capability_scope_revision(workspace_id,customer_id,parent_id,recorded_at,id);

CREATE TABLE customer_data.scope_member (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    scope_revision_id uuid NOT NULL, team_id uuid NOT NULL, team_revision_id uuid NOT NULL,
    workload_id uuid NOT NULL, workload_revision_id uuid NOT NULL,
    UNIQUE (workspace_id,customer_id,scope_revision_id,team_id,workload_id),
    FOREIGN KEY (workspace_id,customer_id,scope_revision_id) REFERENCES customer_data.capability_scope_revision(workspace_id,customer_id,id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,team_id,team_revision_id) REFERENCES customer_data.team_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,workload_id,workload_revision_id) REFERENCES customer_data.workload_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE
);

-- Validate after the revision and its complete frozen set have both been inserted.
CREATE FUNCTION customer_data.check_members() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,customer_data AS $$
DECLARE revision uuid;
BEGIN
    IF TG_TABLE_NAME='scope_member' THEN revision:=NEW.scope_revision_id; ELSE revision:=NEW.id; END IF;
    IF NOT EXISTS (SELECT FROM capability_scope_revision r WHERE (r.workspace_id,r.customer_id,r.id)=(NEW.workspace_id,NEW.customer_id,revision)
      AND r.member_count=(SELECT count(*) FROM scope_member m WHERE (m.workspace_id,m.customer_id,m.scope_revision_id)=(r.workspace_id,r.customer_id,r.id)))
    THEN RAISE EXCEPTION 'incomplete scope'; END IF;
    RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER complete_scope AFTER INSERT ON customer_data.capability_scope_revision
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION customer_data.check_members();
CREATE CONSTRAINT TRIGGER frozen_set AFTER INSERT ON customer_data.scope_member
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION customer_data.check_members();

CREATE TABLE customer_data.customer_observation (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    head_revision_id uuid, generation customer_data.counter NOT NULL DEFAULT 1,
    stream_position integer NOT NULL DEFAULT 0 CHECK(stream_position>=0)
);

CREATE TABLE customer_data.customer_observation_revision (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    parent_id uuid NOT NULL, number customer_data.counter NOT NULL, predecessor_id uuid,
    predecessor_number integer GENERATED ALWAYS AS (number-1) STORED,
    author_id uuid NOT NULL, recorded_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    content_digest customer_data.digest NOT NULL, CHECK (author_id=created_by),
    CHECK ((number=1)=(predecessor_id IS NULL)),
    UNIQUE (workspace_id,customer_id,parent_id,id), UNIQUE (workspace_id,customer_id,parent_id,number), UNIQUE (workspace_id,customer_id,parent_id,id,number),
    FOREIGN KEY (workspace_id,author_id) REFERENCES customer_data.membership(workspace_id,id),
    FOREIGN KEY (workspace_id,customer_id,parent_id) REFERENCES customer_data.customer_observation(workspace_id,customer_id,id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,parent_id,predecessor_id,predecessor_number) REFERENCES customer_data.customer_observation_revision(workspace_id,customer_id,parent_id,id,number) DEFERRABLE,
    scope_revision_id uuid NOT NULL, kind text NOT NULL CHECK(kind IN ('health','sentiment','decision','commitment','progress','legacy-label')),
    text customer_data.passage NOT NULL, observed_at customer_data.instant NOT NULL, owner_id uuid, due_at customer_data.instant,
    status customer_data.passage, original_rule customer_data.passage, customer_impact customer_data.passage, proof_needed customer_data.passage,
    recovery_evidence_id uuid, recovery_locator customer_data.passage, exercised_at customer_data.instant, recovery_result text,
    CHECK(kind<>'legacy-label' OR original_rule IS NOT NULL),
    CHECK(status NOT IN ('planned','active','complete') OR kind='progress'),
    CHECK(status NOT IN ('recovery-open','recovery-closed') OR
        (kind='commitment' AND owner_id IS NOT NULL AND customer_impact IS NOT NULL AND proof_needed IS NOT NULL)),
    CHECK(CASE WHEN status='recovery-closed' THEN num_nonnulls(recovery_evidence_id,recovery_locator,exercised_at,recovery_result)=4
        AND recovery_result='passed' AND exercised_at<=observed_at ELSE num_nonnulls(recovery_evidence_id,recovery_locator,exercised_at,recovery_result)=0 END),
    FOREIGN KEY (workspace_id,customer_id,scope_revision_id) REFERENCES customer_data.capability_scope_revision(workspace_id,customer_id,id) DEFERRABLE, FOREIGN KEY (workspace_id,customer_id,owner_id) REFERENCES customer_data.relationship_revision(workspace_id,customer_id,id) DEFERRABLE
);

ALTER TABLE customer_data.customer_observation ADD FOREIGN KEY (workspace_id,customer_id,id,head_revision_id) REFERENCES customer_data.customer_observation_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE;
CREATE INDEX customer_observation_timeline ON customer_data.customer_observation_revision(workspace_id,customer_id,parent_id,recorded_at,id);

CREATE TABLE customer_data.handoff (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    head_revision_id uuid, generation customer_data.counter NOT NULL DEFAULT 1,
    stream_position integer NOT NULL DEFAULT 0 CHECK(stream_position>=0)
);

CREATE TABLE customer_data.handoff_revision (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    parent_id uuid NOT NULL, number customer_data.counter NOT NULL, predecessor_id uuid,
    predecessor_number integer GENERATED ALWAYS AS (number-1) STORED,
    author_id uuid NOT NULL, recorded_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    content_digest customer_data.digest NOT NULL, CHECK (author_id=created_by),
    CHECK ((number=1)=(predecessor_id IS NULL)),
    UNIQUE (workspace_id,customer_id,parent_id,id), UNIQUE (workspace_id,customer_id,parent_id,number), UNIQUE (workspace_id,customer_id,parent_id,id,number),
    FOREIGN KEY (workspace_id,author_id) REFERENCES customer_data.membership(workspace_id,id),
    FOREIGN KEY (workspace_id,customer_id,parent_id) REFERENCES customer_data.handoff(workspace_id,customer_id,id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,parent_id,predecessor_id,predecessor_number) REFERENCES customer_data.handoff_revision(workspace_id,customer_id,parent_id,id,number) DEFERRABLE,
    scope_revision_id uuid NOT NULL, delivery_mode text NOT NULL CHECK(delivery_mode IN ('customer-led','partner-assisted','co-built')),
    delivery_lead_id uuid NOT NULL, operator_id uuid NOT NULL, acceptance_test customer_data.passage NOT NULL,
    delivery_state text NOT NULL CHECK(delivery_state IN ('planned','active','complete')), accepted_at customer_data.instant, accepted_by uuid,
    exercise_kind text CHECK(exercise_kind IN ('release','change','recovery')), performer_id uuid, exercised_at customer_data.instant,
    result text CHECK(result IN ('passed','failed')), fde_intervention boolean, risk_notes customer_data.passage, next_review_at customer_data.instant,
    evidence_revision_id uuid, locator customer_data.passage, CHECK((accepted_at IS NULL)=(accepted_by IS NULL)),
    CHECK(num_nonnulls(exercise_kind,performer_id,exercised_at,result,fde_intervention,evidence_revision_id,locator) IN (0,7)),
    FOREIGN KEY (workspace_id,customer_id,scope_revision_id) REFERENCES customer_data.capability_scope_revision(workspace_id,customer_id,id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,operator_id) REFERENCES customer_data.relationship_revision(workspace_id,customer_id,id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,delivery_lead_id) REFERENCES customer_data.relationship_revision(workspace_id,customer_id,id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,accepted_by) REFERENCES customer_data.relationship_revision(workspace_id,customer_id,id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,performer_id) REFERENCES customer_data.relationship_revision(workspace_id,customer_id,id) DEFERRABLE
);

ALTER TABLE customer_data.handoff ADD FOREIGN KEY (workspace_id,customer_id,id,head_revision_id) REFERENCES customer_data.handoff_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE;
CREATE INDEX handoff_timeline ON customer_data.handoff_revision(workspace_id,customer_id,parent_id,recorded_at,id);

CREATE TABLE customer_data.product (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    vendor customer_data.passage NOT NULL, product_key customer_data.opaque_ref NOT NULL, UNIQUE (workspace_id,vendor,product_key)
);

CREATE TABLE customer_data.workload_product (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    head_revision_id uuid, generation customer_data.counter NOT NULL DEFAULT 1,
    stream_position integer NOT NULL DEFAULT 0 CHECK(stream_position>=0)
);

CREATE TABLE customer_data.workload_product_revision (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    parent_id uuid NOT NULL, number customer_data.counter NOT NULL, predecessor_id uuid,
    predecessor_number integer GENERATED ALWAYS AS (number-1) STORED,
    author_id uuid NOT NULL, recorded_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    content_digest customer_data.digest NOT NULL, CHECK (author_id=created_by),
    CHECK ((number=1)=(predecessor_id IS NULL)),
    UNIQUE (workspace_id,customer_id,parent_id,id), UNIQUE (workspace_id,customer_id,parent_id,number), UNIQUE (workspace_id,customer_id,parent_id,id,number),
    FOREIGN KEY (workspace_id,author_id) REFERENCES customer_data.membership(workspace_id,id),
    FOREIGN KEY (workspace_id,customer_id,parent_id) REFERENCES customer_data.workload_product(workspace_id,customer_id,id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,parent_id,predecessor_id,predecessor_number) REFERENCES customer_data.workload_product_revision(workspace_id,customer_id,parent_id,id,number) DEFERRABLE,
    workload_revision_id uuid NOT NULL, reported_name customer_data.passage NOT NULL, vendor customer_data.passage,
    product_id uuid, feature customer_data.passage, reported_version customer_data.passage, environment customer_data.passage,
    kind text NOT NULL CHECK(kind IN ('interest','entitlement','proposal','observed-use')), entitlement_state customer_data.passage,
    observed_from customer_data.instant NOT NULL, observed_to customer_data.instant,
    CHECK(kind='entitlement' OR entitlement_state IS NULL), CHECK(observed_from<observed_to),
    FOREIGN KEY (workspace_id,product_id) REFERENCES customer_data.product(workspace_id,id),
    FOREIGN KEY (workspace_id,customer_id,workload_revision_id) REFERENCES customer_data.workload_revision(workspace_id,customer_id,id) DEFERRABLE
);

ALTER TABLE customer_data.workload_product ADD FOREIGN KEY (workspace_id,customer_id,id,head_revision_id) REFERENCES customer_data.workload_product_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE;
CREATE INDEX workload_product_timeline ON customer_data.workload_product_revision(workspace_id,customer_id,parent_id,recorded_at,id);

CREATE TABLE customer_data.measure (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    head_revision_id uuid, generation customer_data.counter NOT NULL DEFAULT 1,
    stream_position integer NOT NULL DEFAULT 0 CHECK(stream_position>=0)
);

CREATE TABLE customer_data.measure_revision (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    parent_id uuid NOT NULL, number customer_data.counter NOT NULL, predecessor_id uuid,
    predecessor_number integer GENERATED ALWAYS AS (number-1) STORED,
    author_id uuid NOT NULL, recorded_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    content_digest customer_data.digest NOT NULL, CHECK (author_id=created_by),
    CHECK ((number=1)=(predecessor_id IS NULL)),
    UNIQUE (workspace_id,customer_id,parent_id,id), UNIQUE (workspace_id,customer_id,parent_id,number), UNIQUE (workspace_id,customer_id,parent_id,id,number),
    FOREIGN KEY (workspace_id,author_id) REFERENCES customer_data.membership(workspace_id,id),
    FOREIGN KEY (workspace_id,customer_id,parent_id) REFERENCES customer_data.measure(workspace_id,customer_id,id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,parent_id,predecessor_id,predecessor_number) REFERENCES customer_data.measure_revision(workspace_id,customer_id,parent_id,id,number) DEFERRABLE,
    scope_revision_id uuid NOT NULL, outcome customer_data.passage NOT NULL, definition customer_data.passage NOT NULL,
    population customer_data.passage NOT NULL, unit customer_data.passage NOT NULL, aggregation customer_data.passage NOT NULL,
    direction text NOT NULL CHECK(direction IN ('lower','higher')), window_rule customer_data.passage NOT NULL,
    UNIQUE (workspace_id,customer_id,id,unit), FOREIGN KEY (workspace_id,customer_id,scope_revision_id) REFERENCES customer_data.capability_scope_revision(workspace_id,customer_id,id) DEFERRABLE
);

ALTER TABLE customer_data.measure ADD FOREIGN KEY (workspace_id,customer_id,id,head_revision_id) REFERENCES customer_data.measure_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE;
CREATE INDEX measure_timeline ON customer_data.measure_revision(workspace_id,customer_id,parent_id,recorded_at,id);

CREATE TABLE customer_data.measure_point (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    measure_revision_id uuid NOT NULL, kind text NOT NULL CHECK(kind IN ('baseline','target','observed')),
    period_from customer_data.instant NOT NULL, period_to customer_data.instant NOT NULL, unit customer_data.passage NOT NULL,
    value numeric, missing_reason customer_data.passage, evidence_revision_id uuid, locator customer_data.passage,
    CHECK(period_from<period_to), CHECK(num_nonnulls(value,missing_reason)=1),
    CHECK(value IS NULL OR (value NOT IN ('NaN','Infinity','-Infinity') AND evidence_revision_id IS NOT NULL)),
    CHECK((evidence_revision_id IS NULL)=(locator IS NULL)), CHECK(unit<>'minutes' OR value=trunc(value)),
    UNIQUE (workspace_id,customer_id,measure_revision_id,kind,period_from,period_to), FOREIGN KEY (workspace_id,customer_id,measure_revision_id,unit) REFERENCES customer_data.measure_revision(workspace_id,customer_id,id,unit) DEFERRABLE
);

CREATE TABLE customer_data.readiness_answer (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    head_revision_id uuid, generation customer_data.counter NOT NULL DEFAULT 1,
    stream_position integer NOT NULL DEFAULT 0 CHECK(stream_position>=0)
);

CREATE TABLE customer_data.readiness_answer_revision (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    parent_id uuid NOT NULL, number customer_data.counter NOT NULL, predecessor_id uuid,
    predecessor_number integer GENERATED ALWAYS AS (number-1) STORED,
    author_id uuid NOT NULL, recorded_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    content_digest customer_data.digest NOT NULL, CHECK (author_id=created_by),
    CHECK ((number=1)=(predecessor_id IS NULL)),
    UNIQUE (workspace_id,customer_id,parent_id,id), UNIQUE (workspace_id,customer_id,parent_id,number), UNIQUE (workspace_id,customer_id,parent_id,id,number),
    FOREIGN KEY (workspace_id,author_id) REFERENCES customer_data.membership(workspace_id,id),
    FOREIGN KEY (workspace_id,customer_id,parent_id) REFERENCES customer_data.readiness_answer(workspace_id,customer_id,id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,parent_id,predecessor_id,predecessor_number) REFERENCES customer_data.readiness_answer_revision(workspace_id,customer_id,parent_id,id,number) DEFERRABLE,
    scope_revision_id uuid NOT NULL, question_key customer_data.opaque_ref NOT NULL, question_version customer_data.counter NOT NULL,
    original_question customer_data.passage NOT NULL, original_answer customer_data.passage, answered_at customer_data.instant,
    interpretation customer_data.passage, evidence_revision_id uuid, locator customer_data.passage,
    CHECK((original_answer IS NULL)=(answered_at IS NULL)), CHECK(original_answer IS NOT NULL OR (interpretation IS NULL AND evidence_revision_id IS NULL)),
    CHECK((evidence_revision_id IS NULL)=(locator IS NULL)), FOREIGN KEY (workspace_id,customer_id,scope_revision_id) REFERENCES customer_data.capability_scope_revision(workspace_id,customer_id,id) DEFERRABLE
);

ALTER TABLE customer_data.readiness_answer ADD FOREIGN KEY (workspace_id,customer_id,id,head_revision_id) REFERENCES customer_data.readiness_answer_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE;
CREATE INDEX readiness_answer_timeline ON customer_data.readiness_answer_revision(workspace_id,customer_id,parent_id,recorded_at,id);

CREATE TABLE customer_data.evidence (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    head_revision_id uuid, generation customer_data.counter NOT NULL DEFAULT 1,
    stream_position integer NOT NULL DEFAULT 0 CHECK(stream_position>=0),
    draft_tip_id uuid, origin customer_data.opaque_ref NOT NULL, record_type customer_data.opaque_ref NOT NULL,
    external_key customer_data.opaque_ref NOT NULL, scope_id uuid NOT NULL,
    UNIQUE (workspace_id,origin,record_type,external_key), UNIQUE (workspace_id,customer_id,id,scope_id), FOREIGN KEY (workspace_id,customer_id,scope_id) REFERENCES customer_data.capability_scope(workspace_id,customer_id,id) DEFERRABLE
);

CREATE TABLE customer_data.evidence_revision (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    parent_id uuid NOT NULL, number customer_data.counter NOT NULL, predecessor_id uuid,
    predecessor_number integer GENERATED ALWAYS AS (number-1) STORED,
    author_id uuid NOT NULL, recorded_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    content_digest customer_data.digest NOT NULL, CHECK (author_id=created_by),
    CHECK ((number=1)=(predecessor_id IS NULL)),
    UNIQUE (workspace_id,customer_id,parent_id,id), UNIQUE (workspace_id,customer_id,parent_id,number), UNIQUE (workspace_id,customer_id,parent_id,id,number),
    FOREIGN KEY (workspace_id,author_id) REFERENCES customer_data.membership(workspace_id,id),
    FOREIGN KEY (workspace_id,customer_id,parent_id) REFERENCES customer_data.evidence(workspace_id,customer_id,id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,parent_id,predecessor_id,predecessor_number) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,parent_id,id,number) DEFERRABLE,
    external_revision customer_data.opaque_ref NOT NULL, scope_id uuid NOT NULL, scope_revision_id uuid NOT NULL,
    source_type customer_data.passage NOT NULL, claim_kind text NOT NULL CHECK(claim_kind IN ('confirmed-fact','observation','public-report','estimate','question')),
    observer_id uuid NOT NULL, observed_at customer_data.instant NOT NULL, captured_at customer_data.instant NOT NULL,
    verification_method customer_data.passage, verified_at customer_data.instant,
    confidence text NOT NULL CHECK(confidence IN ('low','medium','high','unknown')), risk text NOT NULL CHECK(risk IN ('low','medium','high','unknown')),
    audience text NOT NULL CHECK(audience IN ('delivery','internal')), classification text NOT NULL CHECK(classification IN ('customer','restricted','public')),
    expires_at customer_data.instant, locator customer_data.passage, excerpt customer_data.passage,
    protected_ref customer_data.opaque_ref, protected_digest customer_data.digest,
    -- Immutable APGVCBL attestation and exact creation-cycle report, covered by the original digest.
    dimension_levels text[], creation_evidence_id uuid,
    CHECK(dimension_levels IS NULL OR (array_ndims(dimension_levels)=1 AND array_lower(dimension_levels,1)=1 AND cardinality(dimension_levels)=7
        AND array_position(dimension_levels,NULL) IS NULL AND dimension_levels <@ ARRAY['unknown','absent','once','repeated','independent','improving','inapplicable']
        AND NOT ('inapplicable'=ANY(dimension_levels[1:4]||dimension_levels[6:7])))),
    CHECK((dimension_levels IS NULL AND creation_evidence_id IS NULL) OR (locator IS NOT NULL AND verified_at IS NOT NULL AND claim_kind IN ('observation','confirmed-fact'))),
    FOREIGN KEY (workspace_id,customer_id,creation_evidence_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,id) DEFERRABLE,
    exercise_kind text CHECK(exercise_kind IN ('release','change','recovery')), exercise_performer_id uuid,
    exercise_test customer_data.passage, exercise_result text CHECK(exercise_result IN ('passed','failed')),
    FOREIGN KEY (workspace_id,customer_id,exercise_performer_id) REFERENCES customer_data.relationship_revision(workspace_id,customer_id,id) DEFERRABLE,
    CHECK(num_nonnulls(exercise_kind,exercise_performer_id,exercise_test,exercise_result) IN (0,4)),
    CHECK(exercise_kind IS NULL OR (locator IS NOT NULL AND verified_at IS NOT NULL AND claim_kind IN ('observation','confirmed-fact'))),
    CHECK(observed_at<=captured_at), CHECK((verification_method IS NULL)=(verified_at IS NULL)),
    CHECK(observed_at<=verified_at), CHECK(observed_at<expires_at), CHECK(num_nonnulls(excerpt,protected_ref)=1),
    CHECK((protected_ref IS NULL)=(protected_digest IS NULL)), UNIQUE (workspace_id,customer_id,parent_id,external_revision),
    UNIQUE (workspace_id,customer_id,scope_revision_id,id), FOREIGN KEY (workspace_id,customer_id,parent_id,scope_id) REFERENCES customer_data.evidence(workspace_id,customer_id,id,scope_id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,scope_id,scope_revision_id) REFERENCES customer_data.capability_scope_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE, FOREIGN KEY (workspace_id,customer_id,observer_id) REFERENCES customer_data.relationship_revision(workspace_id,customer_id,id) DEFERRABLE
);

ALTER TABLE customer_data.evidence ADD FOREIGN KEY (workspace_id,customer_id,id,head_revision_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE;
CREATE INDEX evidence_timeline ON customer_data.evidence_revision(workspace_id,customer_id,parent_id,recorded_at,id);
ALTER TABLE customer_data.evidence ADD FOREIGN KEY (workspace_id,customer_id,id,draft_tip_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE;
ALTER TABLE customer_data.relationship_revision ADD FOREIGN KEY (workspace_id,customer_id,designation_evidence_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,id) DEFERRABLE;
ALTER TABLE customer_data.customer_observation_revision ADD FOREIGN KEY (workspace_id,customer_id,scope_revision_id,recovery_evidence_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,scope_revision_id,id) DEFERRABLE;
ALTER TABLE customer_data.handoff_revision ADD FOREIGN KEY (workspace_id,customer_id,scope_revision_id,evidence_revision_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,scope_revision_id,id) DEFERRABLE;
ALTER TABLE customer_data.readiness_answer_revision ADD FOREIGN KEY (workspace_id,customer_id,scope_revision_id,evidence_revision_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,scope_revision_id,id) DEFERRABLE;
ALTER TABLE customer_data.measure_point ADD FOREIGN KEY (workspace_id,customer_id,evidence_revision_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,id) DEFERRABLE;

CREATE TABLE customer_data.source_conflict (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    evidence_id uuid NOT NULL, original_revision_id uuid NOT NULL, competing_digest customer_data.digest NOT NULL,
    candidate_ref uuid NOT NULL, received_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    state text NOT NULL DEFAULT 'open' CHECK(state IN ('open','resolved')), disposition customer_data.passage,
    replacement_revision_id uuid, resolved_by uuid, resolved_at customer_data.instant,
    CHECK (replacement_revision_id<>original_revision_id), CHECK (resolved_at>=received_at),
    CHECK (num_nonnulls(disposition,replacement_revision_id,resolved_by,resolved_at)=CASE WHEN state='open' THEN 0 ELSE 4 END),
    UNIQUE (workspace_id,customer_id,original_revision_id,competing_digest),
    FOREIGN KEY (workspace_id,customer_id,evidence_id,original_revision_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,evidence_id,replacement_revision_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE,
    FOREIGN KEY (workspace_id,resolved_by) REFERENCES customer_data.membership(workspace_id,id)
);

-- The caller has locked the issuer, claimed the operation and locked the customer and scope.
-- An absent origin has no row to lock. Serialize its creation before the fresh identity lookup.
CREATE FUNCTION customer_data.report_identity(w uuid,c uuid,scope_key uuid,target uuid,origin_key text,record_key text,external text,version_key text)
RETURNS customer_data.evidence_revision LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog,customer_data AS $$
DECLARE source evidence%ROWTYPE; original evidence_revision%ROWTYPE;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array(w,origin_key,record_key,external)::text,0));
    SELECT * INTO source FROM evidence WHERE (workspace_id,origin,record_type,external_key)=(w,origin_key,record_key,external) FOR UPDATE;
    IF FOUND THEN
        IF (source.customer_id,source.scope_id,source.id) IS DISTINCT FROM (c,scope_key,target)
        THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
        SELECT * INTO original FROM evidence_revision WHERE (workspace_id,customer_id,parent_id,external_revision)=(w,c,target,version_key);
    END IF;
    RETURN original;
END $$;
CREATE FUNCTION customer_data.conflict_generation() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,customer_data AS $$
BEGIN
    UPDATE evidence SET generation=generation+1 WHERE (workspace_id,customer_id,id)=(NEW.workspace_id,NEW.customer_id,NEW.evidence_id);
    IF NOT FOUND THEN RAISE EXCEPTION 'missing source'; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER conflict_generation AFTER INSERT OR UPDATE OF state ON customer_data.source_conflict
    FOR EACH ROW EXECUTE FUNCTION customer_data.conflict_generation();

CREATE TABLE customer_data.record_effect (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    operation_id uuid NOT NULL, subject_kind text NOT NULL, parent_id uuid NOT NULL, revision_id uuid NOT NULL,
    generation customer_data.counter NOT NULL, record_type text NOT NULL, conflict_id uuid,
    CHECK ((subject_kind='assessment' AND record_type='assessment') OR (subject_kind='scope' AND record_type='capability_scope') OR (subject_kind='evidence' AND record_type='evidence') OR
           (subject_kind='record' AND record_type IN ('relationship','team','workload','customer_profile','customer_observation','handoff','workload_product','measure','readiness_answer'))),
    -- Re-proposing unchanged proof consumes an operation, never another evidence generation.
    reproposal_operation uuid CHECK(reproposal_operation IS NULL OR (reproposal_operation=operation_id AND subject_kind='evidence')),
    UNIQUE (workspace_id,customer_id,operation_id),
    UNIQUE NULLS NOT DISTINCT (workspace_id,customer_id,subject_kind,parent_id,generation,reproposal_operation),
    UNIQUE (workspace_id,customer_id,operation_id,parent_id,revision_id,generation),
    FOREIGN KEY (workspace_id,customer_id,operation_id,subject_kind,parent_id) REFERENCES customer_data.operation(workspace_id,customer_id,id,target_kind,target_id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,conflict_id) REFERENCES customer_data.source_conflict(workspace_id,customer_id,id) DEFERRABLE,
    relationship_id uuid GENERATED ALWAYS AS (CASE WHEN record_type='relationship' THEN revision_id END) STORED,
    FOREIGN KEY (workspace_id,customer_id,parent_id,relationship_id) REFERENCES customer_data.relationship_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE,
    team_id uuid GENERATED ALWAYS AS (CASE WHEN record_type='team' THEN revision_id END) STORED,
    FOREIGN KEY (workspace_id,customer_id,parent_id,team_id) REFERENCES customer_data.team_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE,
    workload_id uuid GENERATED ALWAYS AS (CASE WHEN record_type='workload' THEN revision_id END) STORED,
    FOREIGN KEY (workspace_id,customer_id,parent_id,workload_id) REFERENCES customer_data.workload_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE,
    customer_profile_id uuid GENERATED ALWAYS AS (CASE WHEN record_type='customer_profile' THEN revision_id END) STORED,
    FOREIGN KEY (workspace_id,customer_id,parent_id,customer_profile_id) REFERENCES customer_data.customer_profile_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE,
    capability_scope_id uuid GENERATED ALWAYS AS (CASE WHEN record_type='capability_scope' THEN revision_id END) STORED,
    FOREIGN KEY (workspace_id,customer_id,parent_id,capability_scope_id) REFERENCES customer_data.capability_scope_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE,
    customer_observation_id uuid GENERATED ALWAYS AS (CASE WHEN record_type='customer_observation' THEN revision_id END) STORED,
    FOREIGN KEY (workspace_id,customer_id,parent_id,customer_observation_id) REFERENCES customer_data.customer_observation_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE,
    handoff_id uuid GENERATED ALWAYS AS (CASE WHEN record_type='handoff' THEN revision_id END) STORED,
    FOREIGN KEY (workspace_id,customer_id,parent_id,handoff_id) REFERENCES customer_data.handoff_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE,
    workload_product_id uuid GENERATED ALWAYS AS (CASE WHEN record_type='workload_product' THEN revision_id END) STORED,
    FOREIGN KEY (workspace_id,customer_id,parent_id,workload_product_id) REFERENCES customer_data.workload_product_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE,
    measure_id uuid GENERATED ALWAYS AS (CASE WHEN record_type='measure' THEN revision_id END) STORED,
    FOREIGN KEY (workspace_id,customer_id,parent_id,measure_id) REFERENCES customer_data.measure_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE,
    readiness_answer_id uuid GENERATED ALWAYS AS (CASE WHEN record_type='readiness_answer' THEN revision_id END) STORED,
    FOREIGN KEY (workspace_id,customer_id,parent_id,readiness_answer_id) REFERENCES customer_data.readiness_answer_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE,
    evidence_id uuid GENERATED ALWAYS AS (CASE WHEN record_type='evidence' THEN revision_id END) STORED,
    FOREIGN KEY (workspace_id,customer_id,parent_id,evidence_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE
);

-- The target-specific foreign keys above bind every non-assignment decision to an immutable revision.
ALTER TABLE customer_data.operation ADD COLUMN duplicate_evidence uuid GENERATED ALWAYS AS
    (CASE WHEN target_kind='evidence' THEN existing_result_id END) STORED,
    ADD CHECK(status<>'duplicate' OR target_kind='evidence'),
    ADD FOREIGN KEY (workspace_id,customer_id,target_id,duplicate_evidence) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE;
CREATE FUNCTION customer_data.complete_record() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,customer_data AS $$
BEGIN
    IF NEW.target_kind<>'assignment' AND NEW.status='committed' AND NOT EXISTS (
        SELECT FROM record_effect f JOIN receipt r ON (r.workspace_id,r.customer_id,r.operation_id,r.effect_id,r.result_revision_id)=
            (f.workspace_id,f.customer_id,f.operation_id,f.parent_id,f.revision_id)
        JOIN outbox e ON (e.workspace_id,e.customer_id,e.operation_id,e.aggregate_id,e.aggregate_revision)=
            (f.workspace_id,f.customer_id,f.operation_id,f.parent_id,f.generation)
        WHERE (f.workspace_id,f.customer_id,f.operation_id)=(NEW.workspace_id,NEW.customer_id,NEW.id)
          AND 2=(SELECT count(*) FROM dispatch_binding b WHERE (b.workspace_id,b.customer_id,b.event_id,b.revision_id,b.generation,b.action)=
            (e.workspace_id,e.customer_id,e.id,f.revision_id,f.generation,NEW.action)))
    THEN RAISE EXCEPTION 'incomplete record'; END IF;
    RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER complete_record AFTER INSERT OR UPDATE ON customer_data.operation
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION customer_data.complete_record();

-- Shared record commands run inside the issuer transaction. Nothing here grants
-- direct DML or lets callers choose a SQL identifier.
CREATE FUNCTION customer_data.claim_record(w uuid,who uuid,person uuid,v integer,k uuid,c uuid,target uuid,
    expected uuid,verb text,kind text,fingerprint text,deadline timestamptz) RETURNS customer_data.operation
LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog,customer_data AS $$
DECLARE op operation%ROWTYPE;
BEGIN
    IF current_setting('transaction_isolation')<>'read committed' OR deadline IS NULL OR NOT isfinite(deadline)
        OR deadline<=clock_timestamp() THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
    PERFORM 1 FROM workspace WHERE id=w AND policy_revision=1 AND state='active' FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
    PERFORM 1 FROM membership WHERE (workspace_id,id,principal_id,access_version)=(w,who,person,v)
        AND state='active' AND (role='Admin' OR (verb IN ('issueAssessment','ingestEvidence','proposeEvidence','editProposal','reproposeEvidence','reviewRequirement') AND role='User')) FOR SHARE;
    IF NOT FOUND OR NOT EXISTS (SELECT FROM customer WHERE workspace_id=w AND id=c AND lifecycle<>'inactive')
        THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
    INSERT INTO operation(workspace_id,created_by,key,actor_id,action,customer_id,target_kind,target_id,
        expected_revision_id,input_digest,policy_revision,correlation_id,status)
    VALUES(w,who,k,who,verb,c,kind,target,expected,fingerprint,1,gen_random_uuid(),'claimed')
    ON CONFLICT (workspace_id,key) DO NOTHING RETURNING * INTO op;
    IF NOT FOUND THEN
        SELECT * INTO STRICT op FROM operation WHERE workspace_id=w AND key=k FOR SHARE;
        IF op.actor_id<>who OR op.customer_id<>c OR op.status='claimed' THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
        IF verb='proposeEvidence' AND op.action=verb THEN target:=op.target_id; END IF;
        IF (op.action,op.target_kind,op.target_id,op.expected_revision_id,op.input_digest) IS DISTINCT FROM (verb,kind,target,expected,fingerprint)
            THEN RAISE EXCEPTION 'key reuse' USING ERRCODE='P1002'; END IF;
    END IF;
    PERFORM 1 FROM customer WHERE workspace_id=w AND id=c AND lifecycle<>'inactive' FOR UPDATE;
    IF NOT FOUND OR clock_timestamp()>=deadline THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
    RETURN op;
END $$;

CREATE FUNCTION customer_data.finish_record(op customer_data.operation,person uuid,v integer,deadline timestamptz,
    category text,revision uuid,gen integer,seq integer,notification text,conflict_key uuid DEFAULT NULL,dispatch_until timestamptz DEFAULT NULL)
RETURNS uuid LANGUAGE plpgsql SET search_path=pg_catalog,customer_data AS $$
DECLARE rid uuid; eid uuid; dest text; w uuid:=op.workspace_id; c uuid:=op.customer_id; who uuid:=op.actor_id;
BEGIN
    -- Invalidate buffered pages even when a change does not advance a profile head.
    IF category<>'customer_profile' THEN
        UPDATE customer SET generation=generation+1 WHERE workspace_id=w AND id=c;
    END IF;
    INSERT INTO record_effect(workspace_id,customer_id,created_by,operation_id,subject_kind,parent_id,revision_id,generation,record_type,conflict_id,reproposal_operation)
        VALUES(w,c,who,op.id,op.target_kind,op.target_id,revision,gen,category,conflict_key,CASE WHEN op.action='reproposeEvidence' THEN op.id END);
    INSERT INTO receipt(workspace_id,created_by,operation_id,customer_id,effect_id,result_kind,result_revision_id)
        VALUES(w,who,op.id,c,op.target_id,op.target_kind,revision) RETURNING id INTO rid;
    INSERT INTO audit_event(workspace_id,created_by,actor_id,opaque_subject,action,policy_revision,decision,reason_code,correlation_id,operation_id)
        VALUES(w,who,who,op.target_id,op.action,op.policy_revision,CASE WHEN session_user='turas_fixture' AND current_setting('turas.fail_audit',true)='on' THEN 'fault' ELSE 'success' END,
          'accepted',op.correlation_id,op.id);
    INSERT INTO outbox(workspace_id,created_by,operation_id,ordinal,customer_id,subject_kind,aggregate_id,aggregate_revision,position,event_type)
        VALUES(w,who,op.id,1,c,op.target_kind,op.target_id,gen,seq,notification) RETURNING id INTO eid;
    FOREACH dest IN ARRAY ARRAY['posture-refresh','draft-refresh'] LOOP
        INSERT INTO delivery(workspace_id,created_by,customer_id,event_id,recipient) VALUES(w,who,c,eid,dest);
        INSERT INTO dispatch_binding(workspace_id,created_by,customer_id,event_id,recipient,principal_id,membership_id,access_version,
            policy_revision,revision_id,generation,content_digest,purpose,action,projection,audience,destination,expires_at)
        VALUES(w,who,c,eid,dest,person,who,v,op.policy_revision,revision,gen,op.input_digest,'delivery',op.action,'marker','internal',dest,coalesce(dispatch_until,deadline));
    END LOOP;
    UPDATE operation SET status='committed',committed_at=clock_timestamp(),receipt_id=rid
        WHERE workspace_id=w AND id=op.id AND status='claimed' AND clock_timestamp()<deadline;
    IF NOT FOUND THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
    RETURN rid;
END $$;

CREATE TABLE customer_data.evidence_state (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    evidence_id uuid NOT NULL, revision_id uuid NOT NULL, generation customer_data.counter NOT NULL,
    state text NOT NULL CHECK(state IN ('pending','admitted','disputed','superseded','withdrawn')),
    actor_id uuid NOT NULL CHECK(actor_id=created_by), reason customer_data.passage NOT NULL,
    effective_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), intake_basis text CHECK(intake_basis IN ('admin-origin','reviewed')),
    approved_audience text CHECK(approved_audience IN ('delivery','internal')),
    CHECK((state='admitted')=(intake_basis IS NOT NULL) AND (state='admitted')=(approved_audience IS NOT NULL)),
    UNIQUE (workspace_id,customer_id,revision_id,generation), UNIQUE (workspace_id,customer_id,revision_id,generation,id),
    FOREIGN KEY (workspace_id,customer_id,evidence_id,revision_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE, FOREIGN KEY(workspace_id,actor_id) REFERENCES customer_data.membership(workspace_id,id)
);

CREATE TABLE customer_data.evidence_tombstone (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    revision_id uuid NOT NULL, content_digest customer_data.digest NOT NULL,
    UNIQUE (workspace_id,customer_id,revision_id), FOREIGN KEY (workspace_id,customer_id,revision_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,id) DEFERRABLE
);

CREATE FUNCTION customer_data.check_intake() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,customer_data AS $$
DECLARE prior text; src evidence_revision%ROWTYPE;
BEGIN
    SELECT * INTO STRICT src FROM evidence_revision WHERE (workspace_id,customer_id,id)=(NEW.workspace_id,NEW.customer_id,NEW.revision_id);
    PERFORM 1 FROM evidence WHERE (workspace_id,customer_id,id,generation)=(NEW.workspace_id,NEW.customer_id,NEW.evidence_id,NEW.generation) FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'stale generation'; END IF;
    SELECT state INTO prior FROM evidence_state WHERE (workspace_id,customer_id,revision_id)=(NEW.workspace_id,NEW.customer_id,NEW.revision_id)
        ORDER BY generation DESC LIMIT 1;
    IF (prior IS NULL AND NEW.state<>'pending') OR (prior IS NOT NULL AND NEW.state='pending') OR prior='withdrawn'
       OR (prior IN ('disputed','superseded') AND NEW.state<>'withdrawn') THEN RAISE EXCEPTION 'terminal state'; END IF;
    IF NEW.state='admitted' AND (prior IS DISTINCT FROM 'pending' OR NEW.approved_audience<>src.audience
       OR (NEW.intake_basis='admin-origin' AND NEW.actor_id<>src.author_id)
       OR NOT EXISTS (SELECT FROM membership WHERE (workspace_id,id)=(NEW.workspace_id,NEW.actor_id) AND role='Admin' AND state='active')
       OR EXISTS (SELECT FROM source_conflict WHERE (workspace_id,customer_id,original_revision_id)=(NEW.workspace_id,NEW.customer_id,NEW.revision_id))
       OR src.expires_at<=clock_timestamp()) THEN RAISE EXCEPTION 'invalid admission'; END IF;
    IF NEW.state='withdrawn' THEN
        INSERT INTO evidence_tombstone(workspace_id,customer_id,created_by,revision_id,content_digest)
            VALUES(NEW.workspace_id,NEW.customer_id,NEW.actor_id,NEW.revision_id,src.content_digest);
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER intake_transition BEFORE INSERT ON customer_data.evidence_state FOR EACH ROW EXECUTE FUNCTION customer_data.check_intake();

CREATE FUNCTION customer_data.store_report(w uuid,who uuid,person uuid,v integer,k uuid,c uuid,target uuid,
    expected uuid,fingerprint text,deadline timestamptz,p jsonb,content_hash text,op customer_data.operation) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,customer_data AS $$
DECLARE original evidence_revision%ROWTYPE; source evidence%ROWTYPE;
    scope_key uuid:=(p->>'scopeId')::uuid; scope_rev uuid:=(p->>'scopeRevisionId')::uuid;
    revision uuid:=gen_random_uuid(); conflict_key uuid; candidate uuid; gen integer; seq integer; previous integer; predecessor uuid;
BEGIN
    IF op.status='duplicate' THEN RETURN 'duplicate'; END IF;
    IF op.status='committed' THEN RETURN 'replayed'; END IF;
    PERFORM 1 FROM capability_scope WHERE (workspace_id,customer_id,id)=(w,c,scope_key) FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
    -- The non-admin contributor can submit only a new pending source. No conflict or replacement authority.
    IF op.action='ingestEvidence' AND EXISTS(SELECT FROM membership WHERE workspace_id=w AND id=who AND role='User') AND
        (expected IS NOT NULL OR EXISTS(SELECT FROM evidence WHERE workspace_id=w AND (id=target OR
          (origin,record_type,external_key)=(p->>'origin',p->>'recordType',p->>'externalKey'))))
        THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
    original:=report_identity(w,c,scope_key,target,p->>'origin',p->>'recordType',p->>'externalKey',p->>'externalRevision');
    IF original.id IS NOT NULL THEN
        IF original.content_digest=content_hash OR EXISTS (SELECT FROM source_conflict WHERE
            (workspace_id,customer_id,original_revision_id,competing_digest)=(w,c,original.id,content_hash)) THEN
            UPDATE operation SET status='duplicate',committed_at=clock_timestamp(),existing_result_id=original.id
                WHERE workspace_id=w AND id=op.id AND status='claimed' AND clock_timestamp()<deadline;
            IF NOT FOUND THEN RAISE EXCEPTION 'expired' USING ERRCODE='P1001'; END IF;
            RETURN 'duplicate';
        END IF;
        INSERT INTO conflict_candidate(workspace_id,customer_id,created_by,content_digest,original_bytes)
            VALUES(w,c,who,content_hash,convert_to(p::text,'UTF8')) RETURNING id INTO candidate;
        INSERT INTO source_conflict(workspace_id,customer_id,created_by,evidence_id,original_revision_id,competing_digest,candidate_ref)
            VALUES(w,c,who,target,original.id,content_hash,candidate) RETURNING id INTO conflict_key;
        UPDATE evidence SET stream_position=stream_position+1 WHERE (workspace_id,customer_id,id)=(w,c,target)
            RETURNING generation,stream_position INTO STRICT gen,seq;
        PERFORM finish_record(op,person,v,deadline,'evidence',original.id,gen,seq,'evidence.conflicted',conflict_key);
        RETURN 'reconciliation_required';
    END IF;
    IF NOT EXISTS (SELECT FROM capability_scope WHERE (workspace_id,customer_id,id,head_revision_id)=(w,c,scope_key,scope_rev))
        THEN RAISE EXCEPTION 'stale' USING ERRCODE='P1003'; END IF;
    SELECT * INTO source FROM evidence WHERE (workspace_id,customer_id,id)=(w,c,target) FOR UPDATE;
    IF FOUND AND (source.origin,source.record_type,source.external_key,source.scope_id) IS DISTINCT FROM
       (p->>'origin',p->>'recordType',p->>'externalKey',scope_key) THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
    IF op.action='editProposal' AND source.draft_tip_id IS NOT NULL THEN
        UPDATE evidence SET draft_tip_id=NULL,generation=generation+1 WHERE (workspace_id,customer_id,id,draft_tip_id)=(w,c,target,source.draft_tip_id)
            RETURNING generation INTO STRICT source.generation;
        INSERT INTO evidence_state(workspace_id,customer_id,created_by,evidence_id,revision_id,generation,state,actor_id,reason)
            VALUES(w,c,who,target,source.draft_tip_id,source.generation,'superseded',who,'corrected draft');
        source.draft_tip_id:=NULL;
    END IF;
    IF source.head_revision_id IS DISTINCT FROM expected OR source.draft_tip_id IS NOT NULL THEN RAISE EXCEPTION 'stale' USING ERRCODE='P1003'; END IF;
    IF source.id IS NULL THEN
        INSERT INTO evidence(workspace_id,customer_id,id,created_by,origin,record_type,external_key,scope_id)
            VALUES(w,c,target,who,p->>'origin',p->>'recordType',p->>'externalKey',scope_key);
    END IF;
    -- A rejected draft remains part of lineage even when the accepted head did not advance.
    SELECT number,id INTO previous,predecessor FROM evidence_revision WHERE (workspace_id,customer_id,parent_id)=(w,c,target)
        ORDER BY number DESC LIMIT 1;
    INSERT INTO evidence_revision(workspace_id,customer_id,id,created_by,parent_id,number,predecessor_id,author_id,content_digest,
        external_revision,scope_id,scope_revision_id,source_type,claim_kind,observer_id,observed_at,captured_at,verification_method,
        verified_at,confidence,risk,audience,classification,expires_at,locator,excerpt,protected_ref,protected_digest,
        dimension_levels,creation_evidence_id,exercise_kind,exercise_performer_id,exercise_test,exercise_result)
    VALUES(w,c,revision,who,target,coalesce(previous,0)+1,predecessor,who,content_hash,p->>'externalRevision',scope_key,scope_rev,
        p->>'sourceType',p->>'claimKind',(p->>'observerId')::uuid,(p->>'observedAt')::timestamptz,(p->>'capturedAt')::timestamptz,
        p->>'verificationMethod',(p->>'verifiedAt')::timestamptz,p->>'confidence',p->>'risk',p->>'audience',p->>'classification',
        (p->>'expiresAt')::timestamptz,p->>'locator',p->>'excerpt',p#>>'{protectedRef,version}',p#>>'{protectedRef,digest}',
        CASE WHEN jsonb_typeof(p->'dimensionLevels')='array' THEN ARRAY(SELECT jsonb_array_elements_text(p->'dimensionLevels')) END,
        (p->>'creationEvidenceId')::uuid,p#>>'{exercise,kind}',(p#>>'{exercise,performerId}')::uuid,p#>>'{exercise,acceptanceTest}',p#>>'{exercise,result}');
    UPDATE evidence SET draft_tip_id=revision,generation=coalesce(source.generation,0)+1,stream_position=stream_position+1
        WHERE (workspace_id,customer_id,id)=(w,c,target) AND head_revision_id IS NOT DISTINCT FROM expected AND draft_tip_id IS NULL
        RETURNING generation,stream_position INTO STRICT gen,seq;
    INSERT INTO evidence_state(workspace_id,customer_id,created_by,evidence_id,revision_id,generation,state,actor_id,reason)
        VALUES(w,c,who,target,revision,gen,'pending',who,'submitted');
    PERFORM finish_record(op,person,v,deadline,'evidence',revision,gen,seq,'evidence.proposed');
    RETURN 'created';
END $$;
CREATE FUNCTION customer_data.ingest_report(w uuid,who uuid,person uuid,v integer,k uuid,c uuid,target uuid,
    expected uuid,fingerprint text,deadline timestamptz,p jsonb,content_hash text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,customer_data AS $$
DECLARE op operation%ROWTYPE;
BEGIN
    op:=claim_record(w,who,person,v,k,c,target,expected,'ingestEvidence','evidence',fingerprint,deadline);
    RETURN store_report(w,who,person,v,k,c,target,expected,fingerprint,deadline,p,content_hash,op);
END $$;
GRANT EXECUTE ON FUNCTION customer_data.ingest_report TO turas_fixture;


CREATE TABLE customer_data.evidence_link (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    record_revision_id uuid NOT NULL, evidence_revision_id uuid NOT NULL,
    relation text NOT NULL CHECK(relation IN ('supports','contradicts')), locator customer_data.passage NOT NULL,
    UNIQUE (workspace_id,customer_id,record_revision_id,evidence_revision_id,locator,relation),
    FOREIGN KEY (workspace_id,customer_id,record_revision_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,id) DEFERRABLE, FOREIGN KEY (workspace_id,customer_id,evidence_revision_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,id) DEFERRABLE
);

CREATE INDEX evidence_reverse_link ON customer_data.evidence_link(workspace_id,customer_id,evidence_revision_id,record_revision_id);

CREATE TABLE customer_data.relationship_link (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    record_revision_id uuid NOT NULL, evidence_revision_id uuid NOT NULL,
    relation text NOT NULL CHECK(relation IN ('supports','contradicts')), locator customer_data.passage NOT NULL,
    UNIQUE (workspace_id,customer_id,record_revision_id,evidence_revision_id,locator,relation),
    FOREIGN KEY (workspace_id,customer_id,record_revision_id) REFERENCES customer_data.relationship_revision(workspace_id,customer_id,id) DEFERRABLE, FOREIGN KEY (workspace_id,customer_id,evidence_revision_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,id) DEFERRABLE
);

CREATE INDEX relationship_reverse_link ON customer_data.relationship_link(workspace_id,customer_id,evidence_revision_id,record_revision_id);

CREATE TABLE customer_data.customer_profile_link (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    record_revision_id uuid NOT NULL, evidence_revision_id uuid NOT NULL,
    relation text NOT NULL CHECK(relation IN ('supports','contradicts')), locator customer_data.passage NOT NULL,
    UNIQUE (workspace_id,customer_id,record_revision_id,evidence_revision_id,locator,relation),
    FOREIGN KEY (workspace_id,customer_id,record_revision_id) REFERENCES customer_data.customer_profile_revision(workspace_id,customer_id,id) DEFERRABLE, FOREIGN KEY (workspace_id,customer_id,evidence_revision_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,id) DEFERRABLE
);

CREATE INDEX customer_profile_reverse_link ON customer_data.customer_profile_link(workspace_id,customer_id,evidence_revision_id,record_revision_id);

CREATE TABLE customer_data.team_link (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    record_revision_id uuid NOT NULL, evidence_revision_id uuid NOT NULL,
    relation text NOT NULL CHECK(relation IN ('supports','contradicts')), locator customer_data.passage NOT NULL,
    UNIQUE (workspace_id,customer_id,record_revision_id,evidence_revision_id,locator,relation),
    FOREIGN KEY (workspace_id,customer_id,record_revision_id) REFERENCES customer_data.team_revision(workspace_id,customer_id,id) DEFERRABLE, FOREIGN KEY (workspace_id,customer_id,evidence_revision_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,id) DEFERRABLE
);

CREATE INDEX team_reverse_link ON customer_data.team_link(workspace_id,customer_id,evidence_revision_id,record_revision_id);

CREATE TABLE customer_data.workload_link (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    record_revision_id uuid NOT NULL, evidence_revision_id uuid NOT NULL,
    relation text NOT NULL CHECK(relation IN ('supports','contradicts')), locator customer_data.passage NOT NULL,
    UNIQUE (workspace_id,customer_id,record_revision_id,evidence_revision_id,locator,relation),
    FOREIGN KEY (workspace_id,customer_id,record_revision_id) REFERENCES customer_data.workload_revision(workspace_id,customer_id,id) DEFERRABLE, FOREIGN KEY (workspace_id,customer_id,evidence_revision_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,id) DEFERRABLE
);

CREATE INDEX workload_reverse_link ON customer_data.workload_link(workspace_id,customer_id,evidence_revision_id,record_revision_id);

CREATE TABLE customer_data.capability_scope_link (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    record_revision_id uuid NOT NULL, evidence_revision_id uuid NOT NULL,
    relation text NOT NULL CHECK(relation IN ('supports','contradicts')), locator customer_data.passage NOT NULL,
    UNIQUE (workspace_id,customer_id,record_revision_id,evidence_revision_id,locator,relation),
    FOREIGN KEY (workspace_id,customer_id,record_revision_id) REFERENCES customer_data.capability_scope_revision(workspace_id,customer_id,id) DEFERRABLE, FOREIGN KEY (workspace_id,customer_id,evidence_revision_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,id) DEFERRABLE
);

CREATE INDEX capability_scope_reverse_link ON customer_data.capability_scope_link(workspace_id,customer_id,evidence_revision_id,record_revision_id);

CREATE TABLE customer_data.handoff_link (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    record_revision_id uuid NOT NULL, evidence_revision_id uuid NOT NULL,
    relation text NOT NULL CHECK(relation IN ('supports','contradicts')), locator customer_data.passage NOT NULL,
    UNIQUE (workspace_id,customer_id,record_revision_id,evidence_revision_id,locator,relation),
    FOREIGN KEY (workspace_id,customer_id,record_revision_id) REFERENCES customer_data.handoff_revision(workspace_id,customer_id,id) DEFERRABLE, FOREIGN KEY (workspace_id,customer_id,evidence_revision_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,id) DEFERRABLE
);

CREATE INDEX handoff_reverse_link ON customer_data.handoff_link(workspace_id,customer_id,evidence_revision_id,record_revision_id);

CREATE TABLE customer_data.customer_observation_link (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    record_revision_id uuid NOT NULL, evidence_revision_id uuid NOT NULL,
    relation text NOT NULL CHECK(relation IN ('supports','contradicts')), locator customer_data.passage NOT NULL,
    UNIQUE (workspace_id,customer_id,record_revision_id,evidence_revision_id,locator,relation),
    FOREIGN KEY (workspace_id,customer_id,record_revision_id) REFERENCES customer_data.customer_observation_revision(workspace_id,customer_id,id) DEFERRABLE, FOREIGN KEY (workspace_id,customer_id,evidence_revision_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,id) DEFERRABLE
);

CREATE INDEX customer_observation_reverse_link ON customer_data.customer_observation_link(workspace_id,customer_id,evidence_revision_id,record_revision_id);

CREATE TABLE customer_data.workload_product_link (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    record_revision_id uuid NOT NULL, evidence_revision_id uuid NOT NULL,
    relation text NOT NULL CHECK(relation IN ('supports','contradicts')), locator customer_data.passage NOT NULL,
    UNIQUE (workspace_id,customer_id,record_revision_id,evidence_revision_id,locator,relation),
    FOREIGN KEY (workspace_id,customer_id,record_revision_id) REFERENCES customer_data.workload_product_revision(workspace_id,customer_id,id) DEFERRABLE, FOREIGN KEY (workspace_id,customer_id,evidence_revision_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,id) DEFERRABLE
);

CREATE INDEX workload_product_reverse_link ON customer_data.workload_product_link(workspace_id,customer_id,evidence_revision_id,record_revision_id);

CREATE TABLE customer_data.measure_link (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    record_revision_id uuid NOT NULL, evidence_revision_id uuid NOT NULL,
    relation text NOT NULL CHECK(relation IN ('supports','contradicts')), locator customer_data.passage NOT NULL,
    UNIQUE (workspace_id,customer_id,record_revision_id,evidence_revision_id,locator,relation),
    FOREIGN KEY (workspace_id,customer_id,record_revision_id) REFERENCES customer_data.measure_revision(workspace_id,customer_id,id) DEFERRABLE, FOREIGN KEY (workspace_id,customer_id,evidence_revision_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,id) DEFERRABLE
);

CREATE INDEX measure_reverse_link ON customer_data.measure_link(workspace_id,customer_id,evidence_revision_id,record_revision_id);

CREATE TABLE customer_data.readiness_answer_link (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    record_revision_id uuid NOT NULL, evidence_revision_id uuid NOT NULL,
    relation text NOT NULL CHECK(relation IN ('supports','contradicts')), locator customer_data.passage NOT NULL,
    UNIQUE (workspace_id,customer_id,record_revision_id,evidence_revision_id,locator,relation),
    FOREIGN KEY (workspace_id,customer_id,record_revision_id) REFERENCES customer_data.readiness_answer_revision(workspace_id,customer_id,id) DEFERRABLE, FOREIGN KEY (workspace_id,customer_id,evidence_revision_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,id) DEFERRABLE
);

CREATE INDEX readiness_answer_reverse_link ON customer_data.readiness_answer_link(workspace_id,customer_id,evidence_revision_id,record_revision_id);

CREATE TABLE customer_data.draft_dependency (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    proposal_revision_id uuid NOT NULL, scope_revision_id uuid NOT NULL, scope_generation customer_data.counter NOT NULL,
    evidence_revision_id uuid NOT NULL, generation customer_data.counter NOT NULL, submitter_id uuid NOT NULL,
    content_digest customer_data.digest NOT NULL, audience text NOT NULL CHECK(audience IN ('delivery','internal')),
    assessment_revision_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,proposal_revision_id,evidence_revision_id),
    UNIQUE (workspace_id,customer_id,id,proposal_revision_id,evidence_revision_id,generation),
    FOREIGN KEY(workspace_id,submitter_id) REFERENCES customer_data.membership(workspace_id,id),
    FOREIGN KEY (workspace_id,customer_id,scope_revision_id,evidence_revision_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,scope_revision_id,id) DEFERRABLE
);

CREATE INDEX dependency_reverse ON customer_data.draft_dependency(workspace_id,customer_id,evidence_revision_id,proposal_revision_id);

CREATE TABLE customer_data.intake_successor (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    proposal_revision_id uuid NOT NULL, dependency_id uuid NOT NULL, evidence_revision_id uuid NOT NULL,
    prior_generation customer_data.counter NOT NULL, generation customer_data.counter NOT NULL CHECK(generation=prior_generation+1), intake_state_id uuid NOT NULL,
    UNIQUE (workspace_id,customer_id,proposal_revision_id,dependency_id),
    FOREIGN KEY (workspace_id,customer_id,dependency_id,proposal_revision_id,evidence_revision_id,prior_generation) REFERENCES customer_data.draft_dependency(workspace_id,customer_id,id,proposal_revision_id,evidence_revision_id,generation) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,evidence_revision_id,generation,intake_state_id) REFERENCES customer_data.evidence_state(workspace_id,customer_id,revision_id,generation,id) DEFERRABLE
);

CREATE FUNCTION customer_data.dated_party(w uuid,c uuid,revision uuid,at_time timestamptz,required_role text)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog,customer_data AS $$
    SELECT EXISTS (SELECT FROM relationship_revision WHERE (workspace_id,customer_id,id)=(w,c,revision)
        AND (required_role IS NULL OR role=required_role) AND valid_from<=at_time AND (valid_to IS NULL OR at_time<valid_to))
$$;
CREATE FUNCTION customer_data.usable_passage(w uuid,c uuid,scope_rev uuid,revision uuid,location text)
RETURNS boolean LANGUAGE sql VOLATILE SET search_path=pg_catalog,customer_data AS $$
    SELECT EXISTS (SELECT FROM evidence_revision r JOIN evidence e ON (e.workspace_id,e.customer_id,e.id,e.head_revision_id)=
      (r.workspace_id,r.customer_id,r.parent_id,r.id) WHERE (r.workspace_id,r.customer_id,r.scope_revision_id,r.id)=(w,c,scope_rev,revision)
      AND (r.locator IS NOT DISTINCT FROM location OR EXISTS (SELECT FROM evidence_link l WHERE
          (l.workspace_id,l.customer_id,l.record_revision_id,l.evidence_revision_id,l.relation,l.locator)=(w,c,r.id,r.id,'supports',location)))
      AND (r.expires_at IS NULL OR r.expires_at>clock_timestamp()) AND NOT EXISTS (SELECT FROM source_conflict x WHERE
          (x.workspace_id,x.customer_id,x.original_revision_id)=(w,c,r.id) OR ((x.workspace_id,x.customer_id,x.evidence_id)=(w,c,e.id) AND x.state='open'))
      AND 'admitted'=(SELECT state FROM evidence_state s WHERE (s.workspace_id,s.customer_id,s.revision_id)=(w,c,r.id) ORDER BY generation DESC LIMIT 1))
$$;
-- Admission binds the typed exercise to the immutable report digest, not to a caller's success flag.
CREATE FUNCTION customer_data.exercise_matches(w uuid,c uuid,scope_rev uuid,revision uuid,location text,
    kind text,performed timestamptz,outcome text,objective text,performer uuid)
RETURNS boolean LANGUAGE sql VOLATILE SET search_path=pg_catalog,customer_data AS $$
    SELECT usable_passage(w,c,scope_rev,revision,location) AND EXISTS (
        SELECT FROM evidence_revision r WHERE (r.workspace_id,r.customer_id,r.scope_revision_id,r.id,r.locator,
            r.exercise_kind,r.observed_at,r.exercise_result,r.exercise_test)=(w,c,scope_rev,revision,location,kind,performed,outcome,objective)
        AND (performer IS NULL OR r.exercise_performer_id=performer)
        AND dated_party(w,c,r.exercise_performer_id,performed,NULL))
$$;
CREATE FUNCTION customer_data.write_record(w uuid,who uuid,person uuid,v integer,k uuid,c uuid,target uuid,
    expected uuid,fingerprint text,deadline timestamptz,p jsonb) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,customer_data AS $$
DECLARE op operation%ROWTYPE; category text; subject text; head uuid; gen integer; seq integer; revision uuid:=gen_random_uuid();
    scope_rev uuid:=(p->>'scopeRevisionId')::uuid; proof_id uuid; at_time timestamptz; entry jsonb; old_objective customer_observation_revision%ROWTYPE;
BEGIN
    -- Only these fixed migration-owned table names ever reach format().
    category:=CASE p->>'type' WHEN 'profile' THEN 'customer_profile' WHEN 'relationship' THEN 'relationship'
        WHEN 'team' THEN 'team' WHEN 'workload' THEN 'workload' WHEN 'scope' THEN 'capability_scope'
        WHEN 'handoff' THEN 'handoff' WHEN 'observation' THEN 'customer_observation' WHEN 'product' THEN 'workload_product'
        WHEN 'measure' THEN 'measure' WHEN 'readiness' THEN 'readiness_answer' END;
    IF category IS NULL THEN RAISE EXCEPTION 'invalid record'; END IF;
    subject:=CASE WHEN category='capability_scope' THEN 'scope' ELSE 'record' END;
    op:=claim_record(w,who,person,v,k,c,target,expected,'writeRecord',subject,fingerprint,deadline);
    IF op.status='committed' THEN RETURN 'replayed'; END IF;
    IF scope_rev IS NOT NULL THEN
        PERFORM 1 FROM capability_scope WHERE (workspace_id,customer_id,head_revision_id)=(w,c,scope_rev) FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'stale' USING ERRCODE='P1003'; END IF;
    END IF;
    IF category='customer_profile' THEN
        IF target<>c THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
        SELECT head_revision_id,stream_position INTO STRICT head,seq FROM customer WHERE workspace_id=w AND id=c;
    ELSE
        EXECUTE format('SELECT head_revision_id,stream_position FROM %I WHERE (workspace_id,customer_id,id)=($1,$2,$3) FOR UPDATE',category)
            INTO head,seq USING w,c,target;
        IF seq IS NULL THEN
            EXECUTE format('INSERT INTO %I(workspace_id,customer_id,id,created_by) VALUES ($1,$2,$3,$4)',category) USING w,c,target,who;
            seq:=0;
        END IF;
    END IF;
    IF head IS DISTINCT FROM expected THEN RAISE EXCEPTION 'stale' USING ERRCODE='P1003'; END IF;
    gen:=seq+1;
    CASE category
    WHEN 'customer_profile' THEN
        at_time:=(p->>'effectiveFrom')::timestamptz;
        IF (p->>'businessSponsorId' IS NOT NULL AND NOT dated_party(w,c,(p->>'businessSponsorId')::uuid,at_time,'sponsor'))
            OR (p->>'technicalOwnerId' IS NOT NULL AND NOT dated_party(w,c,(p->>'technicalOwnerId')::uuid,at_time,'technical-owner'))
            OR (p->>'strategicOwnerId' IS NOT NULL AND NOT dated_party(w,c,(p->>'strategicOwnerId')::uuid,at_time,'strategic-owner'))
        THEN RAISE EXCEPTION 'invalid owner'; END IF;
        INSERT INTO customer_profile_revision(workspace_id,customer_id,id,created_by,parent_id,number,predecessor_id,author_id,content_digest,
            display_name,lifecycle,effective_from,footprint,entry_motion,existing_capabilities,business_sponsor_id,technical_owner_id,strategic_owner_id)
        VALUES(w,c,revision,who,target,gen,head,who,fingerprint,p->>'displayName',p->>'lifecycle',at_time,p->>'footprint',p->>'entryMotion',
            p->>'existingCapabilities',(p->>'businessSponsorId')::uuid,(p->>'technicalOwnerId')::uuid,(p->>'strategicOwnerId')::uuid);
    WHEN 'relationship' THEN
        revision:=(p->>'revisionId')::uuid;
        INSERT INTO relationship_revision(workspace_id,customer_id,id,created_by,parent_id,number,predecessor_id,author_id,content_digest,
            party_ref,role,team_id,responsibility,valid_from,valid_to,designation_evidence_id)
        VALUES(w,c,revision,who,target,gen,head,who,fingerprint,p->>'partyRef',p->>'role',(p->>'teamId')::uuid,p->>'responsibility',
            (p->>'validFrom')::timestamptz,(p->>'validTo')::timestamptz,(p->>'designationEvidenceId')::uuid);
    WHEN 'team' THEN
        INSERT INTO business_function(workspace_id,customer_id,id,created_by,name) VALUES(w,c,(p->>'functionId')::uuid,who,p->>'functionName') ON CONFLICT DO NOTHING;
        INSERT INTO business_unit(workspace_id,customer_id,id,created_by,name) VALUES(w,c,(p->>'unitId')::uuid,who,p->>'unitName') ON CONFLICT DO NOTHING;
        IF NOT EXISTS (SELECT FROM business_function WHERE (workspace_id,customer_id,id,name)=(w,c,(p->>'functionId')::uuid,p->>'functionName'))
            OR NOT EXISTS (SELECT FROM business_unit WHERE (workspace_id,customer_id,id,name)=(w,c,(p->>'unitId')::uuid,p->>'unitName'))
        THEN RAISE EXCEPTION 'changed identity'; END IF;
        INSERT INTO team_revision(workspace_id,customer_id,id,created_by,parent_id,number,predecessor_id,author_id,content_digest,
            name,function_id,unit_id,accountable_owner_id)
        VALUES(w,c,revision,who,target,gen,head,who,fingerprint,p->>'name',(p->>'functionId')::uuid,(p->>'unitId')::uuid,(p->>'accountableOwnerId')::uuid);
    WHEN 'workload' THEN
        INSERT INTO workload_revision(workspace_id,customer_id,id,created_by,parent_id,number,predecessor_id,author_id,content_digest,
            name,purpose,environment,operating_owner_id,architecture_revision,risk,uses_model)
        VALUES(w,c,revision,who,target,gen,head,who,fingerprint,p->>'name',p->>'purpose',p->>'environment',(p->>'operatingOwnerId')::uuid,
            (p->>'architectureRevision')::uuid,p->>'risk',(p->>'usesModel')::boolean);
    WHEN 'capability_scope' THEN
        at_time:=(p->>'effectiveFrom')::timestamptz;
        INSERT INTO capability_scope_revision(workspace_id,customer_id,id,created_by,parent_id,number,predecessor_id,author_id,content_digest,
            kind,risk,effective_from,member_count)
        VALUES(w,c,revision,who,target,gen,head,who,fingerprint,p->>'kind',p->>'risk',at_time,jsonb_array_length(p->'members'));
        FOR entry IN SELECT value FROM jsonb_array_elements(p->'members') LOOP
            IF NOT EXISTS (SELECT FROM team t JOIN team_revision r ON (r.workspace_id,r.customer_id,r.parent_id,r.id)=(t.workspace_id,t.customer_id,t.id,t.head_revision_id)
                WHERE (t.workspace_id,t.customer_id,t.id,t.head_revision_id)=(w,c,(entry->>'teamId')::uuid,(entry->>'teamRevisionId')::uuid)
                AND dated_party(w,c,r.accountable_owner_id,at_time,NULL)) OR NOT EXISTS (
                SELECT FROM workload l JOIN workload_revision r ON (r.workspace_id,r.customer_id,r.parent_id,r.id)=(l.workspace_id,l.customer_id,l.id,l.head_revision_id)
                WHERE (l.workspace_id,l.customer_id,l.id,l.head_revision_id)=(w,c,(entry->>'workloadId')::uuid,(entry->>'workloadRevisionId')::uuid)
                AND dated_party(w,c,r.operating_owner_id,at_time,'operator')) THEN RAISE EXCEPTION 'invalid member'; END IF;
            INSERT INTO scope_member(workspace_id,customer_id,created_by,scope_revision_id,team_id,team_revision_id,workload_id,workload_revision_id)
            VALUES(w,c,who,revision,(entry->>'teamId')::uuid,(entry->>'teamRevisionId')::uuid,(entry->>'workloadId')::uuid,(entry->>'workloadRevisionId')::uuid);
        END LOOP;
    WHEN 'customer_observation' THEN
        at_time:=(p->>'observedAt')::timestamptz;
        SELECT * INTO old_objective FROM customer_observation_revision WHERE (workspace_id,customer_id,parent_id,id)=(w,c,target,head);
        IF old_objective.status='recovery-open' AND (p->>'status' IS NULL OR p->>'status' NOT IN ('recovery-open','recovery-closed')
            OR (p->>'scopeRevisionId')::uuid<>old_objective.scope_revision_id OR at_time<old_objective.observed_at
            OR (p#>>'{recoveryProof,exercisedAt}')::timestamptz<old_objective.observed_at) THEN RAISE EXCEPTION 'open recovery'; END IF;
        proof_id:=(p#>>'{recoveryProof,evidenceRevisionId}')::uuid;
        IF (p->>'ownerId' IS NOT NULL AND NOT dated_party(w,c,(p->>'ownerId')::uuid,at_time,NULL))
            OR (proof_id IS NOT NULL AND (NOT exercise_matches(w,c,scope_rev,proof_id,p#>>'{recoveryProof,locator}',
                'recovery',(p#>>'{recoveryProof,exercisedAt}')::timestamptz,'passed',p->>'proofNeeded',NULL)
                OR (old_objective.status='recovery-open' AND old_objective.proof_needed IS DISTINCT FROM p->>'proofNeeded')))
            THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
        INSERT INTO customer_observation_revision(workspace_id,customer_id,id,created_by,parent_id,number,predecessor_id,author_id,content_digest,
            scope_revision_id,kind,text,observed_at,owner_id,due_at,status,original_rule,customer_impact,proof_needed,
            recovery_evidence_id,recovery_locator,exercised_at,recovery_result)
        VALUES(w,c,revision,who,target,gen,head,who,fingerprint,scope_rev,p->>'kind',p->>'text',at_time,(p->>'ownerId')::uuid,
            (p->>'dueAt')::timestamptz,p->>'status',p->>'originalRule',p->>'customerImpact',p->>'proofNeeded',proof_id,
            p#>>'{recoveryProof,locator}',(p#>>'{recoveryProof,exercisedAt}')::timestamptz,p#>>'{recoveryProof,result}');
    WHEN 'handoff' THEN
        SELECT coalesce((p->>'acceptedAt')::timestamptz,effective_from) INTO STRICT at_time FROM capability_scope_revision
            WHERE (workspace_id,customer_id,id)=(w,c,scope_rev);
        proof_id:=(p#>>'{proof,evidenceRevisionId}')::uuid;
        IF NOT dated_party(w,c,(p->>'operatorId')::uuid,at_time,'operator') OR NOT dated_party(w,c,(p->>'deliveryLeadId')::uuid,at_time,'delivery-lead')
            OR (p->>'acceptedBy' IS NOT NULL AND NOT dated_party(w,c,(p->>'acceptedBy')::uuid,at_time,NULL))
            OR (proof_id IS NOT NULL AND NOT exercise_matches(w,c,scope_rev,proof_id,p#>>'{proof,locator}',p->>'exerciseKind',
                (p->>'exercisedAt')::timestamptz,p->>'result',p->>'acceptanceTest',(p->>'performerId')::uuid))
        THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
        INSERT INTO handoff_revision(workspace_id,customer_id,id,created_by,parent_id,number,predecessor_id,author_id,content_digest,
            scope_revision_id,delivery_mode,delivery_lead_id,operator_id,acceptance_test,delivery_state,accepted_at,accepted_by,
            exercise_kind,performer_id,exercised_at,result,fde_intervention,risk_notes,next_review_at,evidence_revision_id,locator)
        VALUES(w,c,revision,who,target,gen,head,who,fingerprint,scope_rev,p->>'deliveryMode',(p->>'deliveryLeadId')::uuid,(p->>'operatorId')::uuid,
            p->>'acceptanceTest',p->>'deliveryState',(p->>'acceptedAt')::timestamptz,(p->>'acceptedBy')::uuid,p->>'exerciseKind',
            (p->>'performerId')::uuid,(p->>'exercisedAt')::timestamptz,p->>'result',(p->>'fdeIntervention')::boolean,p->>'riskNotes',
            (p->>'nextReviewAt')::timestamptz,proof_id,p#>>'{proof,locator}');
    WHEN 'measure' THEN
        INSERT INTO measure_revision(workspace_id,customer_id,id,created_by,parent_id,number,predecessor_id,author_id,content_digest,
            scope_revision_id,outcome,definition,population,unit,aggregation,direction,window_rule)
        VALUES(w,c,revision,who,target,gen,head,who,fingerprint,scope_rev,p->>'outcome',p->>'definition',p->>'population',p->>'unit',p->>'aggregation',p->>'direction',p->>'windowRule');
        FOR entry IN SELECT value FROM jsonb_array_elements(p->'points') LOOP
            proof_id:=(entry->>'evidenceRevisionId')::uuid;
            IF proof_id IS NOT NULL AND NOT usable_passage(w,c,scope_rev,proof_id,entry->>'locator') THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
            INSERT INTO measure_point(workspace_id,customer_id,created_by,measure_revision_id,kind,period_from,period_to,unit,value,missing_reason,evidence_revision_id,locator)
            VALUES(w,c,who,revision,entry->>'kind',(entry->>'periodFrom')::timestamptz,(entry->>'periodTo')::timestamptz,p->>'unit',
                (entry->>'value')::numeric,entry->>'missingReason',proof_id,entry->>'locator');
        END LOOP;
    WHEN 'readiness_answer' THEN
        proof_id:=(p->>'evidenceRevisionId')::uuid;
        IF proof_id IS NOT NULL AND NOT usable_passage(w,c,scope_rev,proof_id,p->>'locator') THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
        INSERT INTO readiness_answer_revision(workspace_id,customer_id,id,created_by,parent_id,number,predecessor_id,author_id,content_digest,
            scope_revision_id,question_key,question_version,original_question,original_answer,answered_at,interpretation,evidence_revision_id,locator)
        VALUES(w,c,revision,who,target,gen,head,who,fingerprint,scope_rev,p->>'questionKey',(p->>'questionVersion')::integer,
            p->>'originalQuestion',p->>'originalAnswer',(p->>'answeredAt')::timestamptz,p->>'interpretation',proof_id,p->>'locator');
    WHEN 'workload_product' THEN
        INSERT INTO workload_product_revision(workspace_id,customer_id,id,created_by,parent_id,number,predecessor_id,author_id,content_digest,
            workload_revision_id,reported_name,vendor,product_id,feature,reported_version,environment,kind,entitlement_state,observed_from,observed_to)
        VALUES(w,c,revision,who,target,gen,head,who,fingerprint,(p->>'workloadRevisionId')::uuid,p->>'reportedName',p->>'vendor',
            (p->>'productId')::uuid,p->>'feature',p->>'reportedVersion',p->>'environment',p->>'kind',p->>'entitlementState',
            (p->>'observedFrom')::timestamptz,(p->>'observedTo')::timestamptz);
    END CASE;
    IF category='customer_profile' THEN
        UPDATE customer SET head_revision_id=revision,generation=generation+1,stream_position=gen,
            display_name=p->>'displayName',lifecycle=p->>'lifecycle' WHERE workspace_id=w AND id=c AND head_revision_id IS NOT DISTINCT FROM expected;
        IF NOT FOUND THEN RAISE EXCEPTION 'stale' USING ERRCODE='P1003'; END IF;
    ELSE
        EXECUTE format('UPDATE %I SET head_revision_id=$4,generation=$5,stream_position=$5 WHERE (workspace_id,customer_id,id)=($1,$2,$3)
            AND head_revision_id IS NOT DISTINCT FROM $6 RETURNING stream_position',category)
            INTO STRICT seq USING w,c,target,revision,gen,expected;
    END IF;
    PERFORM finish_record(op,person,v,deadline,category,revision,gen,gen,subject||'.changed');
    RETURN 'created';
END $$;
GRANT EXECUTE ON FUNCTION customer_data.write_record TO turas_fixture;

CREATE TABLE customer_data.conflict_candidate (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    content_digest customer_data.digest NOT NULL, original_bytes bytea NOT NULL CHECK(octet_length(original_bytes)>0),
    UNIQUE (workspace_id,customer_id,id,content_digest)
);

ALTER TABLE customer_data.source_conflict ADD FOREIGN KEY (workspace_id,customer_id,candidate_ref,competing_digest) REFERENCES customer_data.conflict_candidate(workspace_id,customer_id,id,content_digest) DEFERRABLE;

CREATE FUNCTION customer_data.decide_evidence(w uuid,who uuid,person uuid,v integer,k uuid,c uuid,target uuid,
    expected uuid,fingerprint text,deadline timestamptz,p jsonb) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,customer_data AS $$
DECLARE op operation%ROWTYPE; source evidence%ROWTYPE; src evidence_revision%ROWTYPE; revision uuid:=(p->>'revisionId')::uuid;
    scope_rev uuid:=(p->>'scopeRevisionId')::uuid; verb text:=p->>'action'; next_state text; notification text; gen integer; seq integer;
    replacement uuid:=(p->>'replacementRevisionId')::uuid; conflict_key uuid:=(p->>'conflictId')::uuid;
BEGIN
    op:=claim_record(w,who,person,v,k,c,target,expected,'decideEvidence','evidence',fingerprint,deadline);
    IF op.status='committed' THEN RETURN 'replayed'; END IF;
    PERFORM 1 FROM capability_scope_revision WHERE (workspace_id,customer_id,id)=(w,c,scope_rev) FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
    SELECT * INTO source FROM evidence WHERE (workspace_id,customer_id,id)=(w,c,target) FOR UPDATE;
    SELECT * INTO src FROM evidence_revision WHERE (workspace_id,customer_id,parent_id,id,scope_revision_id,content_digest,audience)=
        (w,c,target,revision,scope_rev,p->>'contentDigest',p->>'audience');
    IF NOT FOUND THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
    IF source.head_revision_id IS DISTINCT FROM expected OR source.generation IS DISTINCT FROM (p->>'generation')::integer
        THEN RAISE EXCEPTION 'stale' USING ERRCODE='P1003'; END IF;
    IF verb='resolve' THEN
        IF replacement IS NULL OR replacement IS DISTINCT FROM source.head_revision_id OR NOT EXISTS (
            SELECT FROM evidence_state WHERE (workspace_id,customer_id,revision_id,state)=(w,c,replacement,'admitted'))
            THEN RAISE EXCEPTION 'invalid replacement'; END IF;
        UPDATE source_conflict SET disposition=p->>'reason',replacement_revision_id=replacement,resolved_by=who,resolved_at=clock_timestamp(),state='resolved'
            WHERE (workspace_id,customer_id,evidence_id,original_revision_id,id,state)=(w,c,target,revision,conflict_key,'open');
        IF NOT FOUND THEN RAISE EXCEPTION 'stale' USING ERRCODE='P1003'; END IF;
        notification:='evidence.conflicted';
    ELSE
        IF verb='admit' THEN
            IF source.draft_tip_id IS DISTINCT FROM revision OR NOT EXISTS (SELECT FROM capability_scope WHERE
                (workspace_id,customer_id,id,head_revision_id)=(w,c,source.scope_id,scope_rev)) THEN RAISE EXCEPTION 'stale' USING ERRCODE='P1003'; END IF;
            PERFORM bind_intake(w,c,who,revision,p,NULL);
            next_state:='admitted'; notification:='evidence.admitted';
            IF p->'contradicts'<>'null'::jsonb THEN
                IF NOT usable_passage(w,c,scope_rev,(p#>>'{contradicts,evidenceRevisionId}')::uuid,p#>>'{contradicts,locator}') OR NOT EXISTS (
                    SELECT FROM evidence_revision WHERE (workspace_id,customer_id,id,audience)=(w,c,(p#>>'{contradicts,evidenceRevisionId}')::uuid,src.audience))
                THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
                INSERT INTO evidence_link(workspace_id,customer_id,created_by,record_revision_id,evidence_revision_id,relation,locator)
                    VALUES(w,c,who,revision,(p#>>'{contradicts,evidenceRevisionId}')::uuid,'contradicts',p#>>'{contradicts,locator}');
            END IF;
        ELSIF verb='withdraw' THEN next_state:='withdrawn'; notification:='evidence.withdrawn';
        ELSIF verb='dispute' THEN next_state:='disputed'; notification:='evidence.disputed';
        ELSIF verb='expire' AND src.expires_at<=clock_timestamp() THEN next_state:='superseded'; notification:='evidence.expired';
        ELSE RAISE EXCEPTION 'invalid transition'; END IF;
        UPDATE evidence SET generation=generation+1,
            head_revision_id=CASE WHEN verb='admit' THEN revision WHEN head_revision_id=revision THEN NULL ELSE head_revision_id END,
            draft_tip_id=CASE WHEN draft_tip_id=revision THEN NULL ELSE draft_tip_id END
            WHERE (workspace_id,customer_id,id,generation)=(w,c,target,source.generation) RETURNING generation INTO STRICT gen;
        IF verb='admit' AND expected IS NOT NULL THEN
            INSERT INTO evidence_state(workspace_id,customer_id,created_by,evidence_id,revision_id,generation,state,actor_id,reason)
                VALUES(w,c,who,target,expected,gen,'superseded',who,'replacement admitted');
        END IF;
        INSERT INTO evidence_state(workspace_id,customer_id,created_by,evidence_id,revision_id,generation,state,actor_id,reason,intake_basis,approved_audience)
            VALUES(w,c,who,target,revision,gen,next_state,who,p->>'reason',p->>'basis',CASE WHEN verb='admit' THEN src.audience END);
        IF verb='admit' THEN PERFORM bind_intake(w,c,who,revision,p,gen); END IF;
    END IF;
    UPDATE evidence SET stream_position=stream_position+1 WHERE (workspace_id,customer_id,id,generation)=(w,c,target,source.generation+1)
        RETURNING generation,stream_position INTO STRICT gen,seq;
    PERFORM finish_record(op,person,v,deadline,'evidence',revision,gen,seq,notification,conflict_key);
    RETURN 'created';
END $$;
GRANT EXECUTE ON FUNCTION customer_data.decide_evidence TO turas_fixture;

-- The account lock serializes all record mutations; time-dependent evidence
-- contributes its earliest expiration to the buffered page fingerprint.
CREATE FUNCTION customer_data.record_expiry(c uuid) RETURNS double precision LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,customer_data AS $$
    SELECT extract(epoch FROM min(r.expires_at))*1000 FROM account_bindings(ARRAY[c],NULL) b
    JOIN evidence_revision r ON (r.workspace_id,r.customer_id)=(b.workspace,b.customer)
    WHERE r.expires_at>clock_timestamp() AND (b.audience='internal' OR (r.audience='delivery' AND r.classification<>'restricted'))
        AND usable_passage(b.workspace,c,r.scope_revision_id,r.id,r.locator)
$$;
GRANT EXECUTE ON FUNCTION customer_data.record_expiry TO turas_service;
-- A series can include explicitly missing observations, but every cited passage
-- must still be usable, including when reading an older measure revision.
CREATE FUNCTION customer_data.measure_supported(w uuid,c uuid,scope_rev uuid,rev uuid) RETURNS boolean
LANGUAGE sql VOLATILE SET search_path=pg_catalog,customer_data AS $$
    SELECT EXISTS (SELECT FROM measure_revision r WHERE (r.workspace_id,r.customer_id,r.scope_revision_id,r.id)=(w,c,scope_rev,rev))
      AND NOT EXISTS (SELECT FROM measure_point p WHERE (p.workspace_id,p.customer_id,p.measure_revision_id)=(w,c,rev)
          AND p.evidence_revision_id IS NOT NULL AND NOT usable_passage(w,c,scope_rev,p.evidence_revision_id,p.locator))
$$;
CREATE FUNCTION customer_data.record_page(c uuid,after_time timestamptz,after_id uuid)
RETURNS TABLE(stamp text,id uuid,kind text,data jsonb) LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,customer_data SET timezone='UTC' AS $$
DECLARE w uuid; internal_view boolean;
BEGIN
    SELECT b.workspace,b.audience='internal' AND b.role IN ('Admin','User') INTO w,internal_view FROM account_bindings(ARRAY[c],NULL) b;
    IF NOT FOUND OR (after_time IS NULL)<>(after_id IS NULL) THEN RETURN; END IF;
    RETURN QUERY SELECT to_char(page.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),page.id,page.category,page.payload
    FROM (
        SELECT r.recorded_at,r.id,'customer_profile'::text AS category,jsonb_build_object('parent_id',r.parent_id,'number',r.number,'display_name',r.display_name,'lifecycle',r.lifecycle,'footprint',r.footprint,'entry_motion',r.entry_motion,'effective_from',r.effective_from,'strategic_owner_id',r.strategic_owner_id) AS payload
        FROM customer_profile_revision r WHERE (r.workspace_id,r.customer_id)=(w,c) AND internal_view
        UNION ALL
        SELECT r.recorded_at,r.id,'relationship'::text AS category,jsonb_build_object('parent_id',r.parent_id,'number',r.number,'party_ref',r.party_ref,'role',r.role,'team_id',r.team_id,'responsibility',r.responsibility,'valid_from',r.valid_from,'valid_to',r.valid_to) AS payload
        FROM relationship_revision r WHERE (r.workspace_id,r.customer_id)=(w,c) AND internal_view
        UNION ALL
        SELECT r.recorded_at,r.id,'capability_scope'::text AS category,jsonb_build_object('parent_id',r.parent_id,'number',r.number,'kind',r.kind,'risk',r.risk,'effective_from',r.effective_from) AS payload
        FROM capability_scope_revision r WHERE (r.workspace_id,r.customer_id)=(w,c) AND internal_view
        UNION ALL
        SELECT r.recorded_at,r.id,'customer_observation'::text AS category,jsonb_build_object('parent_id',r.parent_id,'number',r.number,'scope_revision_id',r.scope_revision_id,'kind',r.kind,'text',r.text,'observed_at',r.observed_at,'owner_id',r.owner_id,'due_at',r.due_at,'status',r.status,'original_rule',r.original_rule,'customer_impact',r.customer_impact,'proof_needed',r.proof_needed,'recovery_evidence_id',r.recovery_evidence_id,'recovery_locator',r.recovery_locator) AS payload
        FROM customer_observation_revision r WHERE (r.workspace_id,r.customer_id)=(w,c) AND internal_view AND (r.recovery_evidence_id IS NULL OR exercise_matches(w,c,r.scope_revision_id,r.recovery_evidence_id,r.recovery_locator,'recovery',r.exercised_at,'passed',r.proof_needed,NULL))
        UNION ALL
        SELECT r.recorded_at,r.id,'handoff'::text AS category,jsonb_build_object('parent_id',r.parent_id,'number',r.number,'scope_revision_id',r.scope_revision_id,'delivery_mode',r.delivery_mode,'delivery_lead_id',r.delivery_lead_id,'operator_id',r.operator_id,'acceptance_test',r.acceptance_test,'delivery_state',r.delivery_state,'accepted_at',r.accepted_at,'accepted_by',r.accepted_by,'exercise_kind',r.exercise_kind,'performer_id',r.performer_id,'exercised_at',r.exercised_at,'result',r.result,'fde_intervention',r.fde_intervention,'risk_notes',r.risk_notes,'next_review_at',r.next_review_at,'evidence_revision_id',r.evidence_revision_id,'locator',r.locator) AS payload
        FROM handoff_revision r WHERE (r.workspace_id,r.customer_id)=(w,c) AND internal_view AND (r.evidence_revision_id IS NULL OR exercise_matches(w,c,r.scope_revision_id,r.evidence_revision_id,r.locator,r.exercise_kind,r.exercised_at,r.result,r.acceptance_test,r.performer_id))
        UNION ALL
        SELECT r.recorded_at,r.id,'workload_product'::text AS category,jsonb_build_object('parent_id',r.parent_id,'number',r.number,'workload_revision_id',r.workload_revision_id,'reported_name',r.reported_name,'vendor',r.vendor,'feature',r.feature,'reported_version',r.reported_version,'environment',r.environment,'kind',r.kind,'entitlement_state',r.entitlement_state,'observed_from',r.observed_from,'observed_to',r.observed_to) AS payload
        FROM workload_product_revision r WHERE (r.workspace_id,r.customer_id)=(w,c) AND internal_view
        UNION ALL
        SELECT r.recorded_at,r.id,'readiness_answer'::text AS category,jsonb_build_object('parent_id',r.parent_id,'number',r.number,'scope_revision_id',r.scope_revision_id,'question_key',r.question_key,'question_version',r.question_version,'original_question',r.original_question,'original_answer',r.original_answer,'answered_at',r.answered_at,'interpretation',r.interpretation,'evidence_revision_id',r.evidence_revision_id,'locator',r.locator) AS payload
        FROM readiness_answer_revision r WHERE (r.workspace_id,r.customer_id)=(w,c) AND internal_view AND (r.evidence_revision_id IS NULL OR usable_passage(w,c,r.scope_revision_id,r.evidence_revision_id,r.locator))
        UNION ALL
        SELECT r.recorded_at,r.id,'measure'::text AS category,jsonb_build_object('parent_id',r.parent_id,'number',r.number,'scope_revision_id',r.scope_revision_id,'outcome',r.outcome,'definition',r.definition,'population',r.population,'unit',r.unit,'aggregation',r.aggregation,'direction',r.direction,'window_rule',r.window_rule,'points',(SELECT jsonb_agg(jsonb_build_object('kind',m.kind,'period_from',m.period_from,'period_to',m.period_to,'value',m.value::text,'missing_reason',m.missing_reason,'evidence_revision_id',m.evidence_revision_id,'locator',m.locator) ORDER BY m.period_from,m.kind) FROM measure_point m WHERE (m.workspace_id,m.customer_id,m.measure_revision_id)=(w,c,r.id))) AS payload
        FROM measure_revision r WHERE (r.workspace_id,r.customer_id)=(w,c) AND internal_view AND measure_supported(w,c,r.scope_revision_id,r.id)
        UNION ALL
        SELECT r.recorded_at,r.id,'evidence'::text AS category,jsonb_build_object('parent_id',r.parent_id,'number',r.number,'scope_revision_id',r.scope_revision_id,'claim_kind',r.claim_kind,'observed_at',r.observed_at,'verified_at',r.verified_at,'confidence',r.confidence,'locator',r.locator,'excerpt',r.excerpt,'observer_id',r.observer_id) AS payload
        FROM evidence_revision r WHERE (r.workspace_id,r.customer_id)=(w,c) AND (internal_view OR (r.audience='delivery' AND r.classification<>'restricted')) AND usable_passage(w,c,r.scope_revision_id,r.id,r.locator)
    ) page WHERE after_time IS NULL OR (page.recorded_at,page.id)>(after_time,after_id)
    ORDER BY page.recorded_at,page.id LIMIT 16;
END $$;
GRANT EXECUTE ON FUNCTION customer_data.record_page TO turas_service;

-- Called only while holding the customer lock shared with every record change.
-- A marker never carries source material, including on invalidation.
CREATE FUNCTION customer_data.record_current(e customer_data.outbox,b customer_data.dispatch_binding)
RETURNS boolean LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog,customer_data AS $$
DECLARE f record_effect%ROWTYPE;
BEGIN
    SELECT * INTO f FROM record_effect WHERE (workspace_id,customer_id,operation_id,parent_id,revision_id,generation)=
        (e.workspace_id,e.customer_id,e.operation_id,e.aggregate_id,b.revision_id,b.generation);
    IF NOT FOUND OR NOT EXISTS (SELECT FROM operation o WHERE (o.workspace_id,o.customer_id,o.id,o.action,o.input_digest)=
        (e.workspace_id,e.customer_id,e.operation_id,b.action,b.content_digest)) THEN RETURN false; END IF;
    IF EXISTS (SELECT FROM record_effect newer WHERE (newer.workspace_id,newer.customer_id,newer.record_type,newer.parent_id)=
        (f.workspace_id,f.customer_id,f.record_type,f.parent_id) AND newer.generation>f.generation) THEN RETURN false; END IF;
    IF f.record_type='assessment' THEN RETURN assessment_current(e.workspace_id,e.customer_id,b.revision_id)
      AND NOT EXISTS (SELECT FROM finding z JOIN assessment_dependency dep ON (dep.workspace_id,dep.customer_id,dep.finding_id)=(z.workspace_id,z.customer_id,z.id)
        WHERE (z.workspace_id,z.customer_id,z.assessment_revision_id)=(e.workspace_id,e.customer_id,b.revision_id)
          AND NOT assessment_current(z.workspace_id,z.customer_id,dep.prerequisite_assessment_revision_id))
      AND CASE WHEN b.action='reviewRequirement' THEN EXISTS(
        SELECT FROM review_decision rd JOIN review_grant g ON (g.workspace_id,g.customer_id,g.id,g.version,g.membership_id)=
            (rd.workspace_id,rd.customer_id,rd.review_grant_id,rd.grant_version,b.membership_id)
        WHERE (rd.workspace_id,rd.customer_id,rd.operation_id,rd.resulting_assessment_revision_id)=
            (e.workspace_id,e.customer_id,e.operation_id,b.revision_id)
            AND g.valid_from<=clock_timestamp() AND least(g.valid_to,g.revoked_at)>clock_timestamp())
      ELSE NOT EXISTS (
        SELECT FROM finding z JOIN review_grant g ON (g.workspace_id,g.customer_id,g.id)=(z.workspace_id,z.customer_id,z.review_grant_id)
        WHERE (z.workspace_id,z.customer_id,z.assessment_revision_id)=(e.workspace_id,e.customer_id,b.revision_id) AND
          (g.revoked_at IS NOT NULL OR g.valid_from>clock_timestamp() OR g.valid_to<=clock_timestamp())) END; END IF;
    IF f.record_type='evidence' THEN RETURN EXISTS (SELECT FROM evidence_revision r WHERE
        (r.workspace_id,r.customer_id,r.id)=(e.workspace_id,e.customer_id,b.revision_id) AND usable_passage(r.workspace_id,r.customer_id,r.scope_revision_id,r.id,r.locator)); END IF;
    -- A source can become unusable without advancing the dependent record's generation.
    -- Match record_page at the recipient boundary, including every cited measure point.
    IF f.record_type='measure' THEN RETURN EXISTS (
        SELECT FROM measure_revision r JOIN measure h ON (h.workspace_id,h.customer_id,h.id,h.head_revision_id)=
            (r.workspace_id,r.customer_id,r.parent_id,r.id)
        JOIN capability_scope s ON (s.workspace_id,s.customer_id,s.head_revision_id)=(r.workspace_id,r.customer_id,r.scope_revision_id)
        WHERE (r.workspace_id,r.customer_id,r.parent_id,r.id)=(f.workspace_id,f.customer_id,f.parent_id,f.revision_id)
            AND measure_supported(r.workspace_id,r.customer_id,r.scope_revision_id,r.id)); END IF;
    IF f.record_type='readiness_answer' THEN RETURN EXISTS (
        SELECT FROM readiness_answer_revision r JOIN readiness_answer h ON (h.workspace_id,h.customer_id,h.id,h.head_revision_id)=
            (r.workspace_id,r.customer_id,r.parent_id,r.id)
        JOIN capability_scope s ON (s.workspace_id,s.customer_id,s.head_revision_id)=(r.workspace_id,r.customer_id,r.scope_revision_id)
        WHERE (r.workspace_id,r.customer_id,r.parent_id,r.id)=
            (f.workspace_id,f.customer_id,f.parent_id,f.revision_id) AND (r.evidence_revision_id IS NULL OR
            usable_passage(r.workspace_id,r.customer_id,r.scope_revision_id,r.evidence_revision_id,r.locator))); END IF;
    IF f.record_type='handoff' THEN RETURN EXISTS (
        SELECT FROM handoff_revision r JOIN handoff h ON (h.workspace_id,h.customer_id,h.id,h.head_revision_id)=
            (r.workspace_id,r.customer_id,r.parent_id,r.id)
        JOIN capability_scope s ON (s.workspace_id,s.customer_id,s.head_revision_id)=(r.workspace_id,r.customer_id,r.scope_revision_id)
        WHERE (r.workspace_id,r.customer_id,r.parent_id,r.id)=
            (f.workspace_id,f.customer_id,f.parent_id,f.revision_id) AND (r.evidence_revision_id IS NULL OR
            exercise_matches(r.workspace_id,r.customer_id,r.scope_revision_id,r.evidence_revision_id,r.locator,
                r.exercise_kind,r.exercised_at,r.result,r.acceptance_test,r.performer_id))); END IF;
    IF f.record_type='customer_observation' THEN RETURN EXISTS (
        SELECT FROM customer_observation_revision r JOIN customer_observation h ON (h.workspace_id,h.customer_id,h.id,h.head_revision_id)=
            (r.workspace_id,r.customer_id,r.parent_id,r.id)
        JOIN capability_scope s ON (s.workspace_id,s.customer_id,s.head_revision_id)=(r.workspace_id,r.customer_id,r.scope_revision_id)
        WHERE (r.workspace_id,r.customer_id,r.parent_id,r.id)=
            (f.workspace_id,f.customer_id,f.parent_id,f.revision_id) AND (r.recovery_evidence_id IS NULL OR
            exercise_matches(r.workspace_id,r.customer_id,r.scope_revision_id,r.recovery_evidence_id,r.recovery_locator,
                'recovery',r.exercised_at,'passed',r.proof_needed,NULL))); END IF;
    RETURN f.record_type IN ('relationship','team','workload','customer_profile','capability_scope','workload_product');
END $$;

CREATE TABLE customer_data.rubric (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    version customer_data.counter NOT NULL, source_digest customer_data.digest NOT NULL, rules_digest customer_data.digest NOT NULL,
    effective_from customer_data.instant NOT NULL, effective_to customer_data.instant,
    UNIQUE (workspace_id,version), CHECK(effective_from<effective_to),
    -- This migration admits only the reviewed open-ended version. A successor requires a reviewed migration.
    CHECK(version=1 AND effective_from='2026-12-17T00:00:00Z' AND effective_to IS NULL AND
        rules_digest='4b38797395878d397e066e1bd67a940ee766cd1494562fcc3aff760ba7578e66' AND
        source_digest='e586a8def1d6e52b5b9dd8dbcfe8928086977c09ecd81c05c1bad0cf7852e37e')
);

CREATE TABLE customer_data.requirement (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    rubric_id uuid NOT NULL, stable_code text NOT NULL, stage integer NOT NULL CHECK(stage BETWEEN 1 AND 7),
    ordinal customer_data.counter NOT NULL, dimension text NOT NULL CHECK(dimension IN ('A','P','G','V','C','B','L')),
    scope_rule text NOT NULL CHECK(scope_rule IN ('workload','pairs','creation','functions','portfolio')),
    track_rule text NOT NULL CHECK(track_rule IN ('either','engineering','business')),
    applicability text NOT NULL CHECK(applicability IN ('always','model')), mandatory boolean NOT NULL CHECK(mandatory),
    effective_from customer_data.instant NOT NULL, effective_to customer_data.instant,
    CHECK(effective_from='2026-12-17T00:00:00Z' AND effective_to IS NULL),
    CHECK(stable_code ~ ('^S'||stage||'[.][a-z]+$')), CHECK((applicability='model')=(stable_code='S2.evals')),
    UNIQUE (workspace_id,rubric_id,stable_code), UNIQUE (workspace_id,rubric_id,stage,ordinal),
    FOREIGN KEY (workspace_id,rubric_id) REFERENCES customer_data.rubric(workspace_id,id)
);

CREATE TABLE customer_data.requirement_edge (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    rubric_id uuid NOT NULL, stage integer NOT NULL, ordinal integer NOT NULL,
    prior_stage integer NOT NULL, prior_ordinal integer NOT NULL,
    -- Strictly decreasing positions make a cycle impossible, even across concurrent inserts.
    CHECK((prior_stage,prior_ordinal)<(stage,ordinal)),
    UNIQUE(workspace_id,rubric_id,stage,ordinal,prior_stage,prior_ordinal),
    FOREIGN KEY (workspace_id,rubric_id,stage,ordinal) REFERENCES customer_data.requirement(workspace_id,rubric_id,stage,ordinal),
    FOREIGN KEY (workspace_id,rubric_id,prior_stage,prior_ordinal) REFERENCES customer_data.requirement(workspace_id,rubric_id,stage,ordinal)
);

CREATE TABLE customer_data.review_grant (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    membership_id uuid NOT NULL, grantor_id uuid NOT NULL, scope_id uuid NOT NULL, rubric_id uuid NOT NULL,
    requirement_code text NOT NULL, valid_from customer_data.instant NOT NULL, valid_to customer_data.instant NOT NULL,
    revoked_at customer_data.instant, version customer_data.counter NOT NULL DEFAULT 1,
    CHECK(valid_from<valid_to AND grantor_id=created_by AND membership_id<>grantor_id),
    UNIQUE(workspace_id,customer_id,id,membership_id,scope_id,rubric_id,requirement_code),
    FOREIGN KEY (workspace_id,membership_id) REFERENCES customer_data.membership(workspace_id,id),
    FOREIGN KEY (workspace_id,grantor_id) REFERENCES customer_data.membership(workspace_id,id),
    FOREIGN KEY (workspace_id,rubric_id,requirement_code) REFERENCES customer_data.requirement(workspace_id,rubric_id,stable_code),
    FOREIGN KEY (workspace_id,customer_id,scope_id) REFERENCES customer_data.capability_scope(workspace_id,customer_id,id) DEFERRABLE
);

CREATE INDEX review_window ON customer_data.review_grant(workspace_id,customer_id,membership_id,scope_id,rubric_id,requirement_code,valid_from,valid_to);

CREATE TABLE customer_data.assessment (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    head_revision_id uuid, generation customer_data.counter NOT NULL DEFAULT 1,
    stream_position integer NOT NULL DEFAULT 0 CHECK(stream_position>=0),
    scope_id uuid NOT NULL, track text NOT NULL CHECK(track IN ('engineering','business')), rubric_id uuid NOT NULL,
    head_status text GENERATED ALWAYS AS ('approved'::text) STORED,
    UNIQUE(workspace_id,customer_id,scope_id,track,rubric_id), UNIQUE(workspace_id,customer_id,id,scope_id,track,rubric_id),
    FOREIGN KEY (workspace_id,rubric_id) REFERENCES customer_data.rubric(workspace_id,id), FOREIGN KEY (workspace_id,customer_id,scope_id) REFERENCES customer_data.capability_scope(workspace_id,customer_id,id) DEFERRABLE
);

CREATE TABLE customer_data.assessment_revision (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    parent_id uuid NOT NULL, number customer_data.counter NOT NULL, predecessor_id uuid,
    predecessor_number integer GENERATED ALWAYS AS (number-1) STORED,
    author_id uuid NOT NULL, recorded_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    content_digest customer_data.digest NOT NULL, CHECK (author_id=created_by),
    CHECK ((number=1)=(predecessor_id IS NULL)),
    UNIQUE (workspace_id,customer_id,parent_id,id), UNIQUE (workspace_id,customer_id,parent_id,number), UNIQUE (workspace_id,customer_id,parent_id,id,number),
    FOREIGN KEY (workspace_id,author_id) REFERENCES customer_data.membership(workspace_id,id),
    FOREIGN KEY (workspace_id,customer_id,parent_id) REFERENCES customer_data.assessment(workspace_id,customer_id,id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,parent_id,predecessor_id,predecessor_number) REFERENCES customer_data.assessment_revision(workspace_id,customer_id,parent_id,id,number) DEFERRABLE,
    scope_id uuid NOT NULL, scope_revision_id uuid NOT NULL, rubric_id uuid NOT NULL, track text NOT NULL,
    period_from customer_data.instant NOT NULL, period_to customer_data.instant NOT NULL, CHECK(period_from<period_to),
    status text NOT NULL CHECK(status IN ('draft','approved')), target_stage integer CHECK(target_stage BETWEEN 1 AND 7),
    verified_stage integer CHECK(verified_stage BETWEEN 1 AND 7), first_unmet_code text, reviewer_id uuid, decided_at customer_data.instant,
    CHECK((status='approved')=(reviewer_id IS NOT NULL) AND (reviewer_id IS NULL)=(decided_at IS NULL)),
    CHECK(status='approved' OR verified_stage IS NULL),
    CHECK(CASE WHEN track='engineering' THEN verified_stage<=5 ELSE verified_stage NOT IN (4,5) END),
    UNIQUE(workspace_id,customer_id,parent_id,id,status), UNIQUE(workspace_id,customer_id,id,rubric_id,scope_id,scope_revision_id),
    FOREIGN KEY (workspace_id,reviewer_id) REFERENCES customer_data.membership(workspace_id,id),
    FOREIGN KEY (workspace_id,rubric_id,first_unmet_code) REFERENCES customer_data.requirement(workspace_id,rubric_id,stable_code),
    FOREIGN KEY (workspace_id,customer_id,scope_id,scope_revision_id) REFERENCES customer_data.capability_scope_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,parent_id,scope_id,track,rubric_id) REFERENCES customer_data.assessment(workspace_id,customer_id,id,scope_id,track,rubric_id) DEFERRABLE
);

ALTER TABLE customer_data.assessment ADD FOREIGN KEY (workspace_id,customer_id,id,head_revision_id) REFERENCES customer_data.assessment_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE;
CREATE INDEX assessment_timeline ON customer_data.assessment_revision(workspace_id,customer_id,parent_id,recorded_at,id);
ALTER TABLE customer_data.assessment ADD FOREIGN KEY (workspace_id,customer_id,id,head_revision_id,head_status) REFERENCES customer_data.assessment_revision(workspace_id,customer_id,parent_id,id,status) DEFERRABLE;
ALTER TABLE customer_data.measure_revision ADD UNIQUE(workspace_id,customer_id,scope_revision_id,id);

CREATE TABLE customer_data.finding (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    assessment_revision_id uuid NOT NULL, rubric_id uuid NOT NULL, scope_id uuid NOT NULL, scope_revision_id uuid NOT NULL,
    requirement_code text NOT NULL, result text NOT NULL CHECK(result IN ('unknown','failed','passed','expired','disputed','withdrawn','inapplicable')),
    rationale customer_data.passage NOT NULL, accountable_owner_id uuid NOT NULL, risk text NOT NULL CHECK(risk IN ('low','medium','high','unknown')),
    next_action customer_data.passage NOT NULL, acceptance_test customer_data.passage NOT NULL, measure_revision_id uuid,
    measurement_gap customer_data.passage, review_trigger customer_data.passage NOT NULL,
    reviewer_id uuid, reviewed_at customer_data.instant, review_grant_id uuid,
    CHECK(num_nonnulls(measure_revision_id,measurement_gap)=1), CHECK(num_nonnulls(reviewer_id,reviewed_at,review_grant_id) IN (0,3)),
    CHECK(result<>'inapplicable' OR (requirement_code='S2.evals' AND reviewer_id IS NOT NULL)),
    UNIQUE(workspace_id,customer_id,assessment_revision_id,requirement_code), UNIQUE(workspace_id,customer_id,id,rubric_id,scope_revision_id),
    UNIQUE(workspace_id,customer_id,id,scope_revision_id),
    FOREIGN KEY (workspace_id,customer_id,assessment_revision_id,rubric_id,scope_id,scope_revision_id) REFERENCES customer_data.assessment_revision(workspace_id,customer_id,id,rubric_id,scope_id,scope_revision_id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,review_grant_id,reviewer_id,scope_id,rubric_id,requirement_code) REFERENCES customer_data.review_grant(workspace_id,customer_id,id,membership_id,scope_id,rubric_id,requirement_code) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,accountable_owner_id) REFERENCES customer_data.relationship_revision(workspace_id,customer_id,id) DEFERRABLE, FOREIGN KEY (workspace_id,customer_id,scope_revision_id,measure_revision_id) REFERENCES customer_data.measure_revision(workspace_id,customer_id,scope_revision_id,id) DEFERRABLE,
    FOREIGN KEY (workspace_id,rubric_id,requirement_code) REFERENCES customer_data.requirement(workspace_id,rubric_id,stable_code)
);

CREATE TABLE customer_data.finding_evidence (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    finding_id uuid NOT NULL, scope_revision_id uuid NOT NULL, evidence_revision_id uuid NOT NULL, generation customer_data.counter NOT NULL,
    relation text NOT NULL CHECK(relation IN ('supports','contradicts')), locator customer_data.passage NOT NULL,
    disposition text NOT NULL CHECK(disposition IN ('affirmed','resolved','unresolved')), explanation customer_data.passage NOT NULL,
    CHECK(disposition='unresolved' OR (relation='supports' AND disposition='affirmed') OR (relation='contradicts' AND disposition='resolved')),
    UNIQUE(workspace_id,customer_id,finding_id,evidence_revision_id,locator,relation),
    FOREIGN KEY (workspace_id,customer_id,finding_id,scope_revision_id) REFERENCES customer_data.finding(workspace_id,customer_id,id,scope_revision_id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,scope_revision_id,evidence_revision_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,scope_revision_id,id) DEFERRABLE
);

CREATE INDEX finding_reverse ON customer_data.finding_evidence(workspace_id,customer_id,evidence_revision_id,finding_id);

CREATE TABLE customer_data.assessment_dependency (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    finding_id uuid NOT NULL, rubric_id uuid NOT NULL, scope_revision_id uuid NOT NULL,
    prerequisite_assessment_revision_id uuid NOT NULL, prerequisite_scope_id uuid NOT NULL, prerequisite_scope_revision_id uuid NOT NULL,
    required_stage integer NOT NULL CHECK(required_stage BETWEEN 1 AND 7), generation customer_data.counter NOT NULL,
    UNIQUE(workspace_id,customer_id,finding_id,prerequisite_assessment_revision_id),
    UNIQUE(workspace_id,customer_id,id,scope_revision_id,prerequisite_scope_revision_id),
    FOREIGN KEY (workspace_id,customer_id,finding_id,rubric_id,scope_revision_id) REFERENCES customer_data.finding(workspace_id,customer_id,id,rubric_id,scope_revision_id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,prerequisite_assessment_revision_id,rubric_id,prerequisite_scope_id,prerequisite_scope_revision_id) REFERENCES customer_data.assessment_revision(workspace_id,customer_id,id,rubric_id,scope_id,scope_revision_id) DEFERRABLE
);

CREATE INDEX assessment_reverse ON customer_data.assessment_dependency(workspace_id,customer_id,prerequisite_assessment_revision_id,finding_id);

CREATE TABLE customer_data.dependency_member (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    dependency_id uuid NOT NULL, scope_revision_id uuid NOT NULL, prerequisite_scope_revision_id uuid NOT NULL,
    team_id uuid NOT NULL, workload_id uuid NOT NULL, UNIQUE(workspace_id,customer_id,dependency_id,team_id,workload_id),
    FOREIGN KEY (workspace_id,customer_id,dependency_id,scope_revision_id,prerequisite_scope_revision_id) REFERENCES customer_data.assessment_dependency(workspace_id,customer_id,id,scope_revision_id,prerequisite_scope_revision_id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,scope_revision_id,team_id,workload_id) REFERENCES customer_data.scope_member(workspace_id,customer_id,scope_revision_id,team_id,workload_id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,prerequisite_scope_revision_id,team_id,workload_id) REFERENCES customer_data.scope_member(workspace_id,customer_id,scope_revision_id,team_id,workload_id) DEFERRABLE
);

ALTER TABLE customer_data.assessment_revision ADD UNIQUE(workspace_id,customer_id,id,scope_revision_id);

CREATE TABLE customer_data.dimension_score (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    assessment_revision_id uuid NOT NULL, scope_revision_id uuid NOT NULL, dimension text NOT NULL CHECK(dimension IN ('A','P','G','V','C','B','L')),
    score integer, basis text NOT NULL CHECK(basis IN ('unknown','absent','once','repeated','independent','improving','inapplicable')),
    reason customer_data.passage NOT NULL, reviewer_id uuid, reviewed_at customer_data.instant,
    CHECK((reviewer_id IS NULL)=(reviewed_at IS NULL)),
    CHECK(score IS NOT DISTINCT FROM CASE basis WHEN 'unknown' THEN 0 WHEN 'absent' THEN 0 WHEN 'once' THEN 1 WHEN 'repeated' THEN 2 WHEN 'independent' THEN 3 WHEN 'improving' THEN 4 END),
    CHECK(basis<>'inapplicable' OR (dimension='C' AND reviewer_id IS NOT NULL)),
    UNIQUE(workspace_id,customer_id,assessment_revision_id,dimension), UNIQUE(workspace_id,customer_id,id,scope_revision_id),
    FOREIGN KEY (workspace_id,reviewer_id) REFERENCES customer_data.membership(workspace_id,id),
    FOREIGN KEY (workspace_id,customer_id,assessment_revision_id,scope_revision_id) REFERENCES customer_data.assessment_revision(workspace_id,customer_id,id,scope_revision_id) DEFERRABLE
);

CREATE TABLE customer_data.dimension_evidence (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    score_id uuid NOT NULL, scope_revision_id uuid NOT NULL, evidence_revision_id uuid NOT NULL,
    generation customer_data.counter NOT NULL, locator customer_data.passage NOT NULL,
    UNIQUE(workspace_id,customer_id,score_id,evidence_revision_id,locator),
    FOREIGN KEY (workspace_id,customer_id,score_id,scope_revision_id) REFERENCES customer_data.dimension_score(workspace_id,customer_id,id,scope_revision_id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,scope_revision_id,evidence_revision_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,scope_revision_id,id) DEFERRABLE
);

CREATE INDEX dimension_reverse ON customer_data.dimension_evidence(workspace_id,customer_id,evidence_revision_id,score_id);

ALTER TABLE customer_data.record_effect ADD COLUMN assessment_id uuid GENERATED ALWAYS AS
    (CASE WHEN record_type='assessment' THEN revision_id END) STORED,
    ADD FOREIGN KEY(workspace_id,customer_id,parent_id,assessment_id) REFERENCES customer_data.assessment_revision(workspace_id,customer_id,parent_id,id) DEFERRABLE;

-- Only the supervised seed authority can install a reviewed catalog or qualify a reviewer.
CREATE FUNCTION customer_data.install_rubric(w uuid,actor uuid,rid uuid,source text,rules text,catalog jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,customer_data AS $$
BEGIN
    PERFORM 1 FROM workspace WHERE id=w AND state='active' FOR UPDATE;
    IF NOT FOUND OR NOT EXISTS(SELECT FROM membership WHERE (workspace_id,id,role,state)=(w,actor,'Admin','active'))
        OR jsonb_array_length(catalog)<>32 THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
    INSERT INTO rubric(workspace_id,id,created_by,version,source_digest,rules_digest,effective_from)
        VALUES(w,rid,actor,1,source,rules,'2026-12-17T00:00:00Z');
    INSERT INTO requirement(workspace_id,created_by,rubric_id,stable_code,stage,ordinal,dimension,scope_rule,track_rule,applicability,mandatory,effective_from,components)
        SELECT w,actor,rid,r->>'code',(r->>'stage')::integer,(r->>'ordinal')::integer,r->>'dimension',r->>'scope',r->>'track',
               r->>'applicability',(r->>'mandatory')::boolean,'2026-12-17T00:00:00Z',ARRAY(SELECT jsonb_array_elements_text(r->'components')) FROM jsonb_array_elements(catalog) r;
    INSERT INTO requirement_edge(workspace_id,created_by,rubric_id,stage,ordinal,prior_stage,prior_ordinal)
        SELECT w,actor,rid,(r->>'stage')::integer,(r->>'ordinal')::integer,q.stage,q.ordinal
        FROM jsonb_array_elements(catalog) r CROSS JOIN LATERAL jsonb_array_elements_text(r->'prior') prior(value)
        JOIN requirement q ON (q.workspace_id,q.rubric_id,q.stage)=(w,rid,prior.value::integer);
END $$;
CREATE FUNCTION customer_data.qualify(w uuid,c uuid,actor uuid,member uuid,scope_key uuid,rid uuid,codes text[],withdraw boolean)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,customer_data AS $$
DECLARE n integer;
BEGIN
    PERFORM 1 FROM workspace WHERE id=w AND state='active' FOR SHARE;
    IF NOT FOUND OR withdraw IS NULL OR cardinality(codes) NOT BETWEEN 1 AND 32 THEN RAISE EXCEPTION 'invalid grant'; END IF;
    PERFORM 1 FROM membership WHERE workspace_id=w AND state='active' AND ((id=actor AND role='Admin') OR (id=member AND role IN ('Admin','User'))) ORDER BY id FOR UPDATE;
    GET DIAGNOSTICS n=ROW_COUNT;
    IF n<>2 THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
    IF withdraw THEN
        UPDATE review_grant SET revoked_at=clock_timestamp(),version=version+1 WHERE
            (workspace_id,customer_id,membership_id,scope_id,rubric_id)=(w,c,member,scope_key,rid) AND requirement_code=ANY(codes) AND revoked_at IS NULL;
    ELSE
        INSERT INTO review_grant(workspace_id,customer_id,created_by,membership_id,grantor_id,scope_id,rubric_id,requirement_code,valid_from,valid_to)
            SELECT w,c,actor,member,actor,scope_key,rid,code,clock_timestamp(),clock_timestamp()+interval '1 hour' FROM unnest(codes) code;
    END IF;
    GET DIAGNOSTICS n=ROW_COUNT;
    IF n IS DISTINCT FROM cardinality(codes) THEN RAISE EXCEPTION 'incomplete grants'; END IF;
    RETURN n;
END $$;
CREATE UNIQUE INDEX current_review_grant ON customer_data.review_grant(workspace_id,customer_id,membership_id,scope_id,rubric_id,requirement_code) WHERE revoked_at IS NULL;
GRANT EXECUTE ON FUNCTION customer_data.install_rubric, customer_data.qualify TO turas_fixture;
ALTER TABLE customer_data.requirement ADD COLUMN components text[] NOT NULL CHECK(cardinality(components)>0);
ALTER TABLE customer_data.finding_evidence ADD UNIQUE(workspace_id,customer_id,id,scope_revision_id);

CREATE TABLE customer_data.finding_component (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    passage_id uuid NOT NULL, scope_revision_id uuid NOT NULL, team_id uuid NOT NULL, workload_id uuid NOT NULL,
    component customer_data.passage NOT NULL, instance customer_data.passage NOT NULL,
    window_from customer_data.instant, window_to customer_data.instant,
    CHECK((window_from IS NULL)=(window_to IS NULL) AND (window_from IS NULL OR window_from<window_to)),
    UNIQUE(workspace_id,customer_id,passage_id,team_id,workload_id,component,instance),
    FOREIGN KEY (workspace_id,customer_id,passage_id,scope_revision_id) REFERENCES customer_data.finding_evidence(workspace_id,customer_id,id,scope_revision_id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,scope_revision_id,team_id,workload_id) REFERENCES customer_data.scope_member(workspace_id,customer_id,scope_revision_id,team_id,workload_id) DEFERRABLE
);

-- Resolve active authority before a payload read. A regrant never satisfies an old permit.
CREATE FUNCTION customer_data.reviewer_live(w uuid,c uuid,who uuid,person uuid,v integer,scope_key uuid,rid uuid,
    lane text,bindings jsonb) RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,customer_data AS $$
DECLARE required integer; matched integer;
BEGIN
    PERFORM FROM workspace WHERE id=w AND state='active' AND policy_revision=1 FOR SHARE;
    IF NOT FOUND OR lane IS NULL OR lane NOT IN ('business','engineering') THEN RETURN false; END IF;
    PERFORM FROM membership WHERE (workspace_id,id,principal_id,access_version)=(w,who,person,v) AND role IN ('Admin','User') AND state='active' FOR SHARE;
    IF NOT FOUND OR NOT EXISTS(SELECT FROM customer WHERE (workspace_id,id)=(w,c) AND lifecycle<>'inactive') THEN RETURN false; END IF;
    PERFORM FROM review_grant g WHERE (g.workspace_id,g.customer_id,g.membership_id,g.scope_id,g.rubric_id)=(w,c,who,scope_key,rid)
        ORDER BY g.id FOR SHARE;
    SELECT count(*) INTO required FROM requirement WHERE (workspace_id,rubric_id)=(w,rid) AND track_rule IN ('either',lane);
    SELECT count(*) INTO matched FROM review_grant g JOIN requirement q ON (q.workspace_id,q.rubric_id,q.stable_code)=(g.workspace_id,g.rubric_id,g.requirement_code)
        WHERE (g.workspace_id,g.customer_id,g.membership_id,g.scope_id,g.rubric_id)=(w,c,who,scope_key,rid) AND q.track_rule IN ('either',lane)
        AND g.revoked_at IS NULL AND g.valid_from<=clock_timestamp() AND g.valid_to>clock_timestamp()
        AND bindings->g.requirement_code=jsonb_build_array(g.id,g.version);
    RETURN required>0 AND required=matched AND (SELECT count(*) FROM jsonb_object_keys(bindings))=required;
END $$;
CREATE FUNCTION customer_data.lock_issue(w uuid,c uuid,who uuid,person uuid,v integer,scope_key uuid,rid uuid,lane text,
    bindings jsonb,k uuid,target uuid,fingerprint text,deadline timestamptz) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,customer_data AS $$
DECLARE op operation%ROWTYPE;
BEGIN
    IF reviewer_live(w,c,who,person,v,scope_key,rid,lane,bindings) IS NOT TRUE THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
    op:=claim_record(w,who,person,v,k,c,target,NULL,'issueAssessment','assessment',fingerprint,deadline);
    IF op.status='committed' THEN RETURN 'replayed'; END IF;
    IF EXISTS(SELECT FROM assessment WHERE (workspace_id,customer_id)=(w,c) AND (id=target OR (scope_id,rubric_id,track)=(scope_key,rid,lane))) THEN
        RAISE EXCEPTION 'stale' USING ERRCODE='P1003'; END IF;
    RETURN 'claimed';
END $$;
GRANT EXECUTE ON FUNCTION customer_data.reviewer_live, customer_data.lock_issue TO turas_fixture;

-- Only history may use a superseded series. Never fall back to older numbers
-- when the latest baseline or target explicitly reports a missing value.
CREATE FUNCTION customer_data.assessment_measure(w uuid,c uuid,scope_rev uuid,rev uuid,require_head boolean)
RETURNS TABLE(baseline text,target text) LANGUAGE sql VOLATILE STRICT SET search_path=pg_catalog,customer_data AS $$
    SELECT max(p.value) FILTER (WHERE p.kind='baseline')::text,max(p.value) FILTER (WHERE p.kind='target')::text
    FROM (SELECT DISTINCT ON (kind) kind,value FROM measure_point
          WHERE (workspace_id,customer_id,measure_revision_id)=(w,c,rev) AND kind IN ('baseline','target')
          ORDER BY kind,period_from DESC,period_to DESC) p
    HAVING count(p.value)=2 AND measure_supported(w,c,scope_rev,rev)
        AND (NOT require_head OR EXISTS (SELECT FROM measure WHERE (workspace_id,customer_id,head_revision_id)=(w,c,rev)))
$$;
CREATE FUNCTION customer_data.assessment_current(w uuid,c uuid,rev uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,customer_data AS $$
    SELECT EXISTS (SELECT FROM assessment_revision r JOIN assessment a ON (a.workspace_id,a.customer_id,a.id,a.head_revision_id)=
        (r.workspace_id,r.customer_id,r.parent_id,r.id)
        JOIN capability_scope s ON (s.workspace_id,s.customer_id,s.id,s.head_revision_id)=(w,c,r.scope_id,r.scope_revision_id)
        WHERE (r.workspace_id,r.customer_id,r.id)=(w,c,rev) AND NOT EXISTS (
            SELECT FROM scope_member m JOIN team t ON (t.workspace_id,t.customer_id,t.id)=(w,c,m.team_id)
            JOIN workload l ON (l.workspace_id,l.customer_id,l.id)=(w,c,m.workload_id)
            WHERE (m.workspace_id,m.customer_id,m.scope_revision_id)=(w,c,r.scope_revision_id)
            AND (t.head_revision_id,l.head_revision_id) IS DISTINCT FROM (m.team_revision_id,m.workload_revision_id)))
    AND NOT EXISTS (SELECT FROM finding f WHERE (f.workspace_id,f.customer_id,f.assessment_revision_id)=(w,c,rev)
        AND f.measure_revision_id IS NOT NULL AND NOT EXISTS (
            SELECT FROM assessment_measure(w,c,f.scope_revision_id,f.measure_revision_id,true)))
    AND NOT EXISTS (SELECT FROM (
        SELECT x.scope_revision_id,x.evidence_revision_id,x.locator,x.generation FROM finding f JOIN finding_evidence x
          ON (x.workspace_id,x.customer_id,x.finding_id)=(w,c,f.id) WHERE (f.workspace_id,f.customer_id,f.assessment_revision_id)=(w,c,rev)
        UNION ALL SELECT x.scope_revision_id,x.evidence_revision_id,x.locator,x.generation FROM dimension_score d JOIN dimension_evidence x
          ON (x.workspace_id,x.customer_id,x.score_id)=(w,c,d.id) WHERE (d.workspace_id,d.customer_id,d.assessment_revision_id)=(w,c,rev)
    ) z WHERE NOT usable_passage(w,c,z.scope_revision_id,z.evidence_revision_id,z.locator) OR NOT EXISTS (
        SELECT FROM evidence e WHERE (e.workspace_id,e.customer_id,e.head_revision_id,e.generation)=(w,c,z.evidence_revision_id,z.generation)))
$$;
GRANT EXECUTE ON FUNCTION customer_data.assessment_current TO turas_fixture;

CREATE FUNCTION customer_data.issue_assessment(w uuid,c uuid,who uuid,person uuid,v integer,scope_key uuid,rid uuid,lane text,
    bindings jsonb,k uuid,target uuid,fingerprint text,deadline timestamptz,p jsonb,decision jsonb,dispatch_until timestamptz) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,customer_data AS $$
DECLARE op operation%ROWTYPE; scope_rev uuid:=(p->>'scopeRevisionId')::uuid; rev uuid:=gen_random_uuid(); at_time timestamptz:=clock_timestamp();
    f jsonb; x jsonb; d jsonb; fid uuid; xid uuid; grant_key uuid; dependency uuid; linked assessment_revision%ROWTYPE;
BEGIN
    SELECT * INTO STRICT op FROM operation WHERE (workspace_id,customer_id,key,actor_id,target_id,input_digest,action,status)=
        (w,c,k,who,target,fingerprint,'issueAssessment','claimed') FOR UPDATE;
    IF NOT EXISTS (SELECT FROM rubric WHERE (workspace_id,id,source_digest,rules_digest)=(w,rid,p->>'source',p->>'rules') AND effective_from<=at_time)
        OR NOT EXISTS (SELECT FROM capability_scope WHERE (workspace_id,customer_id,id,head_revision_id)=(w,c,scope_key,scope_rev))
        OR NOT EXISTS (SELECT FROM scope_member WHERE (workspace_id,customer_id,scope_revision_id)=(w,c,scope_rev))
        OR jsonb_array_length(p->'dimensions')<>7 OR jsonb_array_length(p->'findings')<>(SELECT count(*) FROM requirement
            WHERE workspace_id=w AND rubric_id=rid AND track_rule IN ('either',lane)) THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
    INSERT INTO assessment(workspace_id,customer_id,id,created_by,scope_id,rubric_id,track) VALUES(w,c,target,who,scope_key,rid,lane);
    INSERT INTO assessment_revision(workspace_id,customer_id,id,created_by,parent_id,number,author_id,content_digest,
        scope_id,scope_revision_id,rubric_id,track,period_from,period_to,status,target_stage,verified_stage,first_unmet_code,reviewer_id,decided_at)
        VALUES(w,c,rev,who,target,1,who,fingerprint,scope_key,scope_rev,rid,lane,(p->>'periodFrom')::timestamptz,(p->>'periodTo')::timestamptz,
            'approved',(p->>'target')::integer,(decision->>'stage')::integer,decision->>'first',who,at_time);
    FOR f IN SELECT value FROM jsonb_array_elements(p->'findings') LOOP
        grant_key:=(decision->'grants'->>(f->>'code'))::uuid;
        IF grant_key IS NULL OR grant_key IS DISTINCT FROM (bindings->(f->>'code')->>0)::uuid
            OR NOT dated_party(w,c,(f->>'ownerId')::uuid,at_time,NULL)
            OR (f->>'measureId' IS NOT NULL AND NOT EXISTS (
                SELECT FROM assessment_measure(w,c,scope_rev,(f->>'measureId')::uuid,true)))
            THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
        INSERT INTO finding(workspace_id,customer_id,created_by,assessment_revision_id,rubric_id,scope_id,scope_revision_id,requirement_code,
            result,rationale,accountable_owner_id,risk,next_action,acceptance_test,measure_revision_id,measurement_gap,review_trigger,reviewer_id,reviewed_at,review_grant_id)
        VALUES(w,c,who,rev,rid,scope_key,scope_rev,f->>'code',f->>'result',f->>'rationale',(f->>'ownerId')::uuid,f->>'risk',f->>'action',f->>'acceptanceTest',
            (f->>'measureId')::uuid,f->>'measurementGap',f->>'reviewTrigger',who,at_time,grant_key) RETURNING id INTO fid;
        FOR x IN SELECT value FROM jsonb_array_elements(f->'passages') LOOP
            INSERT INTO finding_evidence(workspace_id,customer_id,created_by,finding_id,scope_revision_id,evidence_revision_id,generation,relation,locator,disposition,explanation)
            VALUES(w,c,who,fid,scope_rev,(x->>'revisionId')::uuid,(x->>'generation')::integer,x->>'relation',x->>'locator',x->>'disposition',x->>'explanation') RETURNING id INTO xid;
            INSERT INTO finding_component(workspace_id,customer_id,created_by,passage_id,scope_revision_id,team_id,workload_id,component,instance,window_from,window_to)
                SELECT w,c,who,xid,scope_rev,(b->>'teamId')::uuid,(b->>'workloadId')::uuid,part,b->>'instance',(b->>'windowFrom')::timestamptz,(b->>'windowTo')::timestamptz
                FROM jsonb_array_elements(x->'bindings') b CROSS JOIN LATERAL jsonb_array_elements_text(b->'components') part;
        END LOOP;
        IF f->>'code'='S6.improvement' AND p->'creation'<>'null'::jsonb THEN
            SELECT r.* INTO STRICT linked FROM assessment_revision r JOIN assessment a ON (a.workspace_id,a.customer_id,a.id,a.head_revision_id)=(w,c,r.parent_id,r.id)
                WHERE (r.workspace_id,r.customer_id,r.id,r.rubric_id,r.track,r.verified_stage,a.generation)=(w,c,(p#>>'{creation,revisionId}')::uuid,rid,'engineering',5,(p#>>'{creation,generation}')::integer);
            INSERT INTO assessment_dependency(workspace_id,customer_id,created_by,finding_id,rubric_id,scope_revision_id,prerequisite_assessment_revision_id,
                prerequisite_scope_id,prerequisite_scope_revision_id,required_stage,generation)
                VALUES(w,c,who,fid,rid,scope_rev,linked.id,linked.scope_id,linked.scope_revision_id,5,(p#>>'{creation,generation}')::integer) RETURNING id INTO dependency;
            INSERT INTO dependency_member(workspace_id,customer_id,created_by,dependency_id,scope_revision_id,prerequisite_scope_revision_id,team_id,workload_id)
                SELECT w,c,who,dependency,scope_rev,linked.scope_revision_id,m.team_id,m.workload_id FROM scope_member m
                WHERE (m.workspace_id,m.customer_id,m.scope_revision_id)=(w,c,linked.scope_revision_id);
        END IF;
    END LOOP;
    FOR d IN SELECT value FROM jsonb_array_elements(p->'dimensions') LOOP
        INSERT INTO dimension_score(workspace_id,customer_id,created_by,assessment_revision_id,scope_revision_id,dimension,score,basis,reason,reviewer_id,reviewed_at)
            VALUES(w,c,who,rev,scope_rev,d->>'dimension',(d->>'score')::integer,d->>'basis',d->>'reason',who,at_time) RETURNING id INTO xid;
        x:=d->'proof';
        IF x<>'null'::jsonb THEN
            INSERT INTO dimension_evidence(workspace_id,customer_id,created_by,score_id,scope_revision_id,evidence_revision_id,generation,locator)
                VALUES(w,c,who,xid,scope_rev,(x->>'revisionId')::uuid,(x->>'generation')::integer,x->>'locator');
        END IF;
    END LOOP;
    UPDATE assessment SET head_revision_id=rev,stream_position=1 WHERE (workspace_id,customer_id,id)=(w,c,target) AND head_revision_id IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'stale' USING ERRCODE='P1003'; END IF;
    IF reviewer_live(w,c,who,person,v,scope_key,rid,lane,bindings) IS NOT TRUE OR NOT assessment_current(w,c,rev)
       OR (dependency IS NOT NULL AND NOT assessment_current(w,c,linked.id)) THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
    -- A delayed marker is a separate attempt, never an extension of this transaction.
    -- Cap it at the original session and every locked grant, even for unknown findings.
    IF dispatch_until IS NULL OR NOT isfinite(dispatch_until) OR dispatch_until<deadline OR EXISTS (
        SELECT FROM finding z JOIN review_grant g ON (g.workspace_id,g.customer_id,g.id)=(w,c,z.review_grant_id)
        WHERE (z.workspace_id,z.customer_id,z.assessment_revision_id)=(w,c,rev)
          AND dispatch_until>least(g.valid_to,g.revoked_at)) THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
    PERFORM finish_record(op,person,v,deadline,'assessment',rev,1,1,'assessment.issued',NULL,dispatch_until);
END $$;
GRANT EXECUTE ON FUNCTION customer_data.issue_assessment TO turas_fixture;

ALTER TABLE customer_data.draft_dependency ADD FOREIGN KEY(workspace_id,customer_id,assessment_revision_id,scope_revision_id)
    REFERENCES customer_data.assessment_revision(workspace_id,customer_id,id,scope_revision_id) DEFERRABLE;

-- Read-only projection. Withhold withdrawn identifiers even when the historical grade remains visible.
CREATE FUNCTION customer_data.assessment_snapshot(c uuid,target uuid,as_of timestamptz)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,customer_data SET timezone='UTC' AS $$
DECLARE w uuid; r assessment_revision%ROWTYPE; catalog jsonb; findings jsonb; dimensions jsonb; members jsonb;
    scope_live boolean; link_live boolean; portfolio boolean; now_at timestamptz:=clock_timestamp();
BEGIN
    SELECT b.workspace INTO w FROM account_bindings(ARRAY[c],NULL) b WHERE b.role IN ('Admin','User') AND b.audience='internal';
    IF NOT FOUND OR as_of>now_at THEN RETURN NULL; END IF;
    SELECT z.* INTO r FROM assessment_revision z JOIN assessment a ON (a.workspace_id,a.customer_id,a.id)=(w,c,target)
        WHERE (z.workspace_id,z.customer_id,z.parent_id,z.status)=(w,c,target,'approved') AND
          CASE WHEN as_of IS NULL THEN z.id=a.head_revision_id ELSE z.recorded_at<=as_of AND z.decided_at<=as_of END
        ORDER BY z.number DESC LIMIT 1;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT jsonb_agg(jsonb_build_object('code',q.stable_code,'stage',q.stage,'ordinal',q.ordinal,'track',q.track_rule,'scope',q.scope_rule,
        'dimension',q.dimension,'applicability',q.applicability,'mandatory',q.mandatory,'components',q.components,'prior',
        ARRAY(SELECT e.prior_stage*100+e.prior_ordinal FROM requirement_edge e WHERE (e.workspace_id,e.rubric_id,e.stage,e.ordinal)=
            (w,r.rubric_id,q.stage,q.ordinal) ORDER BY e.prior_stage,e.prior_ordinal)) ORDER BY q.stage,q.ordinal) INTO catalog
        FROM requirement q WHERE (q.workspace_id,q.rubric_id)=(w,r.rubric_id);
    SELECT bool_and(s.head_revision_id=m.scope_revision_id AND t.head_revision_id=m.team_revision_id AND l.head_revision_id=m.workload_revision_id),
        bool_and(sr.kind='portfolio'),jsonb_agg(jsonb_build_object('team',m.team_id,'workload',m.workload_id,'functionId',tr.function_id,
            'unit',tr.unit_id,'usesModel',lr.uses_model,'operatorId',lr.operating_owner_id,
            'teamRevisionId',m.team_revision_id,'workloadRevisionId',m.workload_revision_id) ORDER BY m.team_id,m.workload_id) INTO scope_live,portfolio,members
    FROM scope_member m JOIN capability_scope s ON (s.workspace_id,s.customer_id,s.id)=(w,c,r.scope_id)
    JOIN capability_scope_revision sr ON (sr.workspace_id,sr.customer_id,sr.id)=(w,c,m.scope_revision_id)
    JOIN team t ON (t.workspace_id,t.customer_id,t.id)=(w,c,m.team_id)
    JOIN workload l ON (l.workspace_id,l.customer_id,l.id)=(w,c,m.workload_id)
    JOIN team_revision tr ON (tr.workspace_id,tr.customer_id,tr.id)=(w,c,m.team_revision_id)
    JOIN workload_revision lr ON (lr.workspace_id,lr.customer_id,lr.id)=(w,c,m.workload_revision_id)
    WHERE (m.workspace_id,m.customer_id,m.scope_revision_id)=(w,c,r.scope_revision_id);
    IF members IS NULL THEN RETURN NULL; END IF;
    SELECT EXISTS(SELECT FROM finding f JOIN assessment_dependency dep ON (dep.workspace_id,dep.customer_id,dep.finding_id)=(w,c,f.id)
        JOIN assessment a ON (a.workspace_id,a.customer_id,a.head_revision_id,a.generation,a.rubric_id)=(w,c,dep.prerequisite_assessment_revision_id,dep.generation,r.rubric_id)
        WHERE (f.workspace_id,f.customer_id,f.assessment_revision_id)=(w,c,r.id) AND assessment_current(w,c,a.head_revision_id)) INTO link_live;
    WITH passages AS (
        SELECT x.*,e.parent_id,e.observed_at,e.verified_at,e.confidence,
        CASE WHEN EXISTS(SELECT FROM evidence_tombstone t WHERE (t.workspace_id,t.customer_id,t.revision_id)=(w,c,e.id)) THEN 'withdrawn'
          WHEN e.expires_at<=clock_timestamp() THEN 'expired'
          WHEN EXISTS(SELECT FROM source_conflict k WHERE (k.workspace_id,k.customer_id,k.original_revision_id)=(w,c,e.id))
            OR EXISTS(SELECT FROM evidence_state z WHERE (z.workspace_id,z.customer_id,z.revision_id,z.state)=(w,c,e.id,'disputed')) THEN 'disputed'
          WHEN h.generation<>x.generation OR NOT usable_passage(w,c,r.scope_revision_id,e.id,x.locator) THEN 'unknown' END AS obstacle
        FROM finding f JOIN finding_evidence x ON (x.workspace_id,x.customer_id,x.finding_id)=(w,c,f.id)
        JOIN evidence_revision e ON (e.workspace_id,e.customer_id,e.id)=(w,c,x.evidence_revision_id)
        JOIN evidence h ON (h.workspace_id,h.customer_id,h.id)=(w,c,e.parent_id)
        WHERE (f.workspace_id,f.customer_id,f.assessment_revision_id)=(w,c,r.id)
    ) SELECT jsonb_agg(jsonb_build_object('code',f.requirement_code,'result',f.result,'ownerId',f.accountable_owner_id,'risk',f.risk,
        'action',f.next_action,'acceptanceTest',f.acceptance_test,'reviewTrigger',f.review_trigger,
        'measurementGap',CASE WHEN f.measure_revision_id IS NOT NULL AND m.baseline IS NULL THEN 'Fresh proof required' ELSE f.measurement_gap END,
        'baseline',m.baseline,'target',m.target,
        'obstacle',coalesce((SELECT min(x.obstacle) FROM passages x WHERE x.finding_id=f.id),
            CASE WHEN f.measure_revision_id IS NOT NULL AND m.baseline IS NULL THEN 'unknown' END),
        'citations',coalesce((SELECT jsonb_agg(jsonb_build_object('revisionId',x.evidence_revision_id,'generation',x.generation,'locator',x.locator,'observedAt',x.observed_at,'verifiedAt',x.verified_at,
            'confidence',x.confidence,'relation',x.relation,'disposition',x.disposition) ORDER BY x.evidence_revision_id,x.locator,x.relation)
            FROM passages x WHERE x.finding_id=f.id AND x.obstacle IS NULL),'[]'),
        'components',coalesce((SELECT jsonb_agg(jsonb_build_object('component',b.component,'team',b.team_id,'workload',b.workload_id,'instance',b.instance,
              'source',x.parent_id,'until',b.window_to)) FROM passages x JOIN finding_component b ON (b.workspace_id,b.customer_id,b.passage_id)=(w,c,x.id)
            WHERE x.finding_id=f.id AND x.obstacle IS NULL AND x.disposition='affirmed'),'[]')) ORDER BY q.stage,q.ordinal) INTO findings
    FROM finding f JOIN requirement q ON (q.workspace_id,q.rubric_id,q.stable_code)=(w,r.rubric_id,f.requirement_code)
    LEFT JOIN LATERAL assessment_measure(w,c,r.scope_revision_id,f.measure_revision_id,as_of IS NULL) m ON true
    WHERE (f.workspace_id,f.customer_id,f.assessment_revision_id)=(w,c,r.id);
    SELECT jsonb_agg(jsonb_build_object('dimension',d.dimension,'basis',d.basis,'score',d.score,'live',d.basis='unknown' OR EXISTS(
        SELECT FROM dimension_evidence x JOIN evidence e ON (e.workspace_id,e.customer_id,e.head_revision_id,e.generation)=(w,c,x.evidence_revision_id,x.generation)
        WHERE (x.workspace_id,x.customer_id,x.score_id)=(w,c,d.id) AND usable_passage(w,c,r.scope_revision_id,x.evidence_revision_id,x.locator))) ORDER BY d.dimension)
        INTO dimensions FROM dimension_score d WHERE (d.workspace_id,d.customer_id,d.assessment_revision_id)=(w,c,r.id);
    RETURN jsonb_build_object('revision',r.id,'scopeId',r.scope_id,'scopeRevisionId',r.scope_revision_id,'stage',r.verified_stage,'first',r.first_unmet_code,
        'target',r.target_stage,'track',r.track,'decision',r.decided_at,'reviewer',r.reviewer_id,'periodFrom',r.period_from,'periodTo',r.period_to,
        'catalog',catalog,'rubricId',r.rubric_id,'members',members,'portfolio',portfolio,'scopeLive',scope_live,'linked',link_live,
        'findings',findings,'dimensions',dimensions,'current',assessment_current(w,c,r.id));
END $$;
GRANT EXECUTE ON FUNCTION customer_data.assessment_snapshot TO turas_service;

CREATE FUNCTION customer_data.current_contributor(w uuid,who uuid,person uuid,v integer,c uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,customer_data AS $$
BEGIN
    PERFORM FROM workspace WHERE id=w AND policy_revision=1 AND state='active' FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;
    PERFORM FROM membership WHERE (workspace_id,id,principal_id,access_version)=(w,who,person,v) AND state='active' AND role IN ('Admin','User') FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;
    PERFORM FROM customer WHERE workspace_id=w AND id=c AND lifecycle<>'inactive' FOR SHARE;
    RETURN FOUND;
END $$;
GRANT EXECUTE ON FUNCTION customer_data.current_contributor TO turas_fixture;

CREATE TABLE customer_data.proposal (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    head_revision_id uuid, draft_tip_id uuid, generation customer_data.counter NOT NULL DEFAULT 1,
    assessment_revision_id uuid NOT NULL, requirement_code text NOT NULL, evidence_revision_id uuid NOT NULL,
    CHECK (num_nonnulls(head_revision_id,draft_tip_id)<=1),
    FOREIGN KEY (workspace_id,customer_id,assessment_revision_id,requirement_code)
        REFERENCES customer_data.finding(workspace_id,customer_id,assessment_revision_id,requirement_code) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,evidence_revision_id) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,id) DEFERRABLE
);

CREATE UNIQUE INDEX open_proposal ON customer_data.proposal(workspace_id,customer_id,assessment_revision_id,requirement_code,evidence_revision_id)
    WHERE draft_tip_id IS NOT NULL;
ALTER TABLE customer_data.evidence_revision ADD UNIQUE(workspace_id,customer_id,id,scope_revision_id,audience);
ALTER TABLE customer_data.assessment_revision ADD UNIQUE(workspace_id,customer_id,id,scope_revision_id,rubric_id,status);

CREATE TABLE customer_data.proposal_revision (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE (workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    parent_id uuid NOT NULL, number customer_data.counter NOT NULL, predecessor_id uuid,
    predecessor_number integer GENERATED ALWAYS AS (number-1) STORED,
    author_id uuid NOT NULL, recorded_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    content_digest customer_data.digest NOT NULL, CHECK (author_id=created_by),
    CHECK ((number=1)=(predecessor_id IS NULL)),
    UNIQUE (workspace_id,customer_id,parent_id,id), UNIQUE (workspace_id,customer_id,parent_id,number), UNIQUE (workspace_id,customer_id,parent_id,id,number),
    FOREIGN KEY (workspace_id,author_id) REFERENCES customer_data.membership(workspace_id,id),
    FOREIGN KEY (workspace_id,customer_id,parent_id) REFERENCES customer_data.proposal(workspace_id,customer_id,id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,parent_id,predecessor_id,predecessor_number) REFERENCES customer_data.proposal_revision(workspace_id,customer_id,parent_id,id,number) DEFERRABLE,
    scope_revision_id uuid NOT NULL, rubric_id uuid NOT NULL, assessment_revision_id uuid NOT NULL,
    requirement_code text NOT NULL, evidence_revision_id uuid NOT NULL, audience text NOT NULL,
    submitted_at customer_data.instant NOT NULL DEFAULT clock_timestamp(),
    operation_id uuid NOT NULL, UNIQUE(workspace_id,customer_id,operation_id),
    FOREIGN KEY (workspace_id,customer_id,operation_id) REFERENCES customer_data.operation(workspace_id,customer_id,id) DEFERRABLE,
    assessment_status text GENERATED ALWAYS AS ('approved'::text) STORED,
    UNIQUE(workspace_id,customer_id,parent_id,id,assessment_revision_id,requirement_code,evidence_revision_id),
    UNIQUE(workspace_id,customer_id,id,scope_revision_id,assessment_revision_id),
    FOREIGN KEY (workspace_id,customer_id,assessment_revision_id,requirement_code)
        REFERENCES customer_data.finding(workspace_id,customer_id,assessment_revision_id,requirement_code) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,assessment_revision_id,scope_revision_id,rubric_id,assessment_status)
        REFERENCES customer_data.assessment_revision(workspace_id,customer_id,id,scope_revision_id,rubric_id,status) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,evidence_revision_id,scope_revision_id,audience)
        REFERENCES customer_data.evidence_revision(workspace_id,customer_id,id,scope_revision_id,audience) DEFERRABLE
);

ALTER TABLE customer_data.record_effect ADD FOREIGN KEY (workspace_id,customer_id,reproposal_operation)
    REFERENCES customer_data.proposal_revision(workspace_id,customer_id,operation_id) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE customer_data.proposal ADD CONSTRAINT bound_draft_tip_id FOREIGN KEY
    (workspace_id,customer_id,id,draft_tip_id,assessment_revision_id,requirement_code,evidence_revision_id)
    REFERENCES customer_data.proposal_revision(workspace_id,customer_id,parent_id,id,assessment_revision_id,requirement_code,evidence_revision_id) DEFERRABLE;
ALTER TABLE customer_data.proposal ADD CONSTRAINT bound_head_revision_id FOREIGN KEY
    (workspace_id,customer_id,id,head_revision_id,assessment_revision_id,requirement_code,evidence_revision_id)
    REFERENCES customer_data.proposal_revision(workspace_id,customer_id,parent_id,id,assessment_revision_id,requirement_code,evidence_revision_id) DEFERRABLE;
ALTER TABLE customer_data.draft_dependency ADD CONSTRAINT bound_proposal FOREIGN KEY
    (workspace_id,customer_id,proposal_revision_id,scope_revision_id,assessment_revision_id)
    REFERENCES customer_data.proposal_revision(workspace_id,customer_id,id,scope_revision_id,assessment_revision_id) DEFERRABLE;

-- Invalid references must fail on the named key, not on unrelated validation.
CREATE FUNCTION customer_data.probe_proposal() RETURNS void LANGUAGE plpgsql
SECURITY DEFINER SET search_path=pg_catalog,customer_data AS $$
DECLARE p proposal%ROWTYPE; violation text;
BEGIN
    SELECT * INTO STRICT p FROM proposal WHERE head_revision_id IS NOT NULL ORDER BY workspace_id,customer_id,id LIMIT 1;
    BEGIN
        UPDATE proposal SET head_revision_id=NULL,draft_tip_id=gen_random_uuid()
        WHERE (workspace_id,customer_id,id)=(p.workspace_id,p.customer_id,p.id);
        RAISE EXCEPTION 'unbound tip';
    EXCEPTION WHEN foreign_key_violation THEN
        GET STACKED DIAGNOSTICS violation=CONSTRAINT_NAME;
        IF violation<>'bound_draft_tip_id' THEN RAISE; END IF;
    END;
    BEGIN
        INSERT INTO draft_dependency(workspace_id,customer_id,created_by,proposal_revision_id,scope_revision_id,scope_generation,
            evidence_revision_id,generation,submitter_id,content_digest,audience,assessment_revision_id)
            SELECT workspace_id,customer_id,created_by,gen_random_uuid(),scope_revision_id,scope_generation,
                evidence_revision_id,generation,submitter_id,content_digest,audience,assessment_revision_id FROM draft_dependency
            WHERE (workspace_id,customer_id,proposal_revision_id)=(p.workspace_id,p.customer_id,p.head_revision_id) LIMIT 1;
        RAISE EXCEPTION 'unbound dependency';
    EXCEPTION WHEN foreign_key_violation THEN
        GET STACKED DIAGNOSTICS violation=CONSTRAINT_NAME;
        IF violation<>'bound_proposal' THEN RAISE; END IF;
    END;
    BEGIN
        UPDATE review_decision SET review_grant_id=gen_random_uuid()
        WHERE (workspace_id,customer_id,proposal_revision_id)=(p.workspace_id,p.customer_id,p.head_revision_id);
        RAISE EXCEPTION 'unbound finding';
    EXCEPTION WHEN foreign_key_violation THEN
        GET STACKED DIAGNOSTICS violation=CONSTRAINT_NAME;
        IF violation<>'bound_finding' THEN RAISE; END IF;
    END;
END $$;
GRANT EXECUTE ON FUNCTION customer_data.probe_proposal TO turas_verifier;

-- Bind the immutable proposal, admission, predecessor, operation and exact reviewed finding.
ALTER TABLE customer_data.proposal_revision ADD UNIQUE(workspace_id,customer_id,id,assessment_revision_id,scope_revision_id,rubric_id,requirement_code,evidence_revision_id,audience,author_id);
ALTER TABLE customer_data.evidence_state ADD UNIQUE(workspace_id,customer_id,id,revision_id,approved_audience);
ALTER TABLE customer_data.assessment_revision ADD UNIQUE(workspace_id,customer_id,id,predecessor_id,scope_revision_id,rubric_id,status);
ALTER TABLE customer_data.operation ADD UNIQUE(workspace_id,customer_id,id,action,actor_id,expected_revision_id);
ALTER TABLE customer_data.receipt ADD UNIQUE(workspace_id,customer_id,operation_id,result_revision_id);
ALTER TABLE customer_data.finding ADD UNIQUE(workspace_id,customer_id,assessment_revision_id,requirement_code,reviewer_id,review_grant_id,reviewed_at,result);

CREATE TABLE customer_data.review_decision (
    workspace_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (workspace_id,id),
    created_at customer_data.instant NOT NULL DEFAULT clock_timestamp(), created_by uuid NOT NULL,
    run_id uuid NOT NULL DEFAULT customer_data.current_run(),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id),
    FOREIGN KEY (workspace_id,created_by) REFERENCES customer_data.membership(workspace_id,id),
    customer_id uuid NOT NULL, UNIQUE(workspace_id,customer_id,id),
    FOREIGN KEY (workspace_id,customer_id) REFERENCES customer_data.customer(workspace_id,id),
    proposal_revision_id uuid NOT NULL, intake_state_id uuid NOT NULL, evidence_revision_id uuid NOT NULL,
    audience text NOT NULL, assessment_revision_id uuid NOT NULL, scope_revision_id uuid NOT NULL,
    rubric_id uuid NOT NULL, requirement_code text NOT NULL, reviewer_id uuid NOT NULL CHECK(reviewer_id=created_by),
    submitter_id uuid NOT NULL CHECK(submitter_id<>reviewer_id), review_grant_id uuid NOT NULL, grant_version customer_data.counter NOT NULL,
    decided_at customer_data.instant NOT NULL, verdict text NOT NULL CHECK(verdict IN ('accept','dispute')),
    rationale customer_data.passage NOT NULL, operation_id uuid NOT NULL, resulting_assessment_revision_id uuid NOT NULL,
    action text GENERATED ALWAYS AS ('reviewRequirement'::text) STORED,
    assessment_status text GENERATED ALWAYS AS ('approved'::text) STORED,
    result text GENERATED ALWAYS AS (CASE WHEN verdict='accept' THEN 'passed' ELSE 'disputed' END) STORED,
    UNIQUE(workspace_id,customer_id,proposal_revision_id), UNIQUE(workspace_id,customer_id,operation_id),
    UNIQUE(workspace_id,customer_id,resulting_assessment_revision_id),
    FOREIGN KEY (workspace_id,customer_id,proposal_revision_id,assessment_revision_id,scope_revision_id,rubric_id,requirement_code,evidence_revision_id,audience,submitter_id)
        REFERENCES customer_data.proposal_revision(workspace_id,customer_id,id,assessment_revision_id,scope_revision_id,rubric_id,requirement_code,evidence_revision_id,audience,author_id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,intake_state_id,evidence_revision_id,audience)
        REFERENCES customer_data.evidence_state(workspace_id,customer_id,id,revision_id,approved_audience) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,resulting_assessment_revision_id,assessment_revision_id,scope_revision_id,rubric_id,assessment_status)
        REFERENCES customer_data.assessment_revision(workspace_id,customer_id,id,predecessor_id,scope_revision_id,rubric_id,status) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,operation_id,action,reviewer_id,assessment_revision_id)
        REFERENCES customer_data.operation(workspace_id,customer_id,id,action,actor_id,expected_revision_id) DEFERRABLE,
    FOREIGN KEY (workspace_id,customer_id,operation_id,resulting_assessment_revision_id)
        REFERENCES customer_data.receipt(workspace_id,customer_id,operation_id,result_revision_id) DEFERRABLE INITIALLY DEFERRED,
    CONSTRAINT bound_finding FOREIGN KEY (workspace_id,customer_id,resulting_assessment_revision_id,requirement_code,reviewer_id,review_grant_id,decided_at,result)
        REFERENCES customer_data.finding(workspace_id,customer_id,assessment_revision_id,requirement_code,reviewer_id,review_grant_id,reviewed_at,result) DEFERRABLE
);

-- Only fixed migration-owned names are interpolated. Even the owner is run scoped.
DO $$
DECLARE rel text;
BEGIN
    FOREACH rel IN ARRAY ARRAY['workspace','principal','membership','customer','customer_assignment','customer_assignment_revision','operation','receipt','audit_event','outbox','delivery','dispatch_binding','consumer_cursor','refresh_marker','consumer_receipt','sink_receipt','relationship','relationship_revision','customer_profile_revision','business_function','business_unit','team','team_revision','workload','workload_revision','capability_scope','capability_scope_revision','scope_member','customer_observation','customer_observation_revision','handoff','handoff_revision','product','workload_product','workload_product_revision','measure','measure_revision','measure_point','readiness_answer','readiness_answer_revision','evidence','evidence_revision','source_conflict','record_effect','evidence_state','evidence_tombstone','evidence_link','relationship_link','customer_profile_link','team_link','workload_link','capability_scope_link','handoff_link','customer_observation_link','workload_product_link','measure_link','readiness_answer_link','draft_dependency','intake_successor','conflict_candidate','rubric','requirement','requirement_edge','review_grant','assessment','assessment_revision','finding','finding_evidence','assessment_dependency','dependency_member','dimension_score','dimension_evidence','finding_component','proposal','proposal_revision','review_decision'] LOOP
        EXECUTE format('ALTER TABLE customer_data.%I ENABLE ROW LEVEL SECURITY',rel);
        EXECUTE format('ALTER TABLE customer_data.%I FORCE ROW LEVEL SECURITY',rel);
        EXECUTE format('CREATE POLICY owned ON customer_data.%I TO turas_migrator
            USING (run_id=customer_data.current_run()) WITH CHECK (run_id=customer_data.current_run())',rel);
        -- The fixture and cleanup roles can set custom GUCs, so a matching
        -- run_id alone must not grant them writes to the retained control run.
        EXECUTE format('CREATE POLICY exercise ON customer_data.%I TO turas_fixture,turas_cleanup
            USING (run_id=customer_data.current_run() AND EXISTS
                (SELECT FROM customer_data.probe p WHERE p.run_id=customer_data.current_run() AND p.kind=''exercise''))
            WITH CHECK (run_id=customer_data.current_run() AND EXISTS
                (SELECT FROM customer_data.probe p WHERE p.run_id=customer_data.current_run() AND p.kind=''exercise''))',rel);
        EXECUTE format('CREATE POLICY inspect ON customer_data.%I FOR SELECT TO turas_verifier USING (true)',rel);
        EXECUTE format('GRANT SELECT ON customer_data.%I TO turas_verifier,turas_cleanup,turas_fixture',rel);
        EXECUTE format('GRANT DELETE ON customer_data.%I TO turas_cleanup',rel);
        IF rel IN ('workspace','principal','membership','customer') THEN
            EXECUTE format('GRANT INSERT ON customer_data.%I TO turas_fixture',rel);
        END IF;
    END LOOP;
END $$;

-- Never expose a raw operation or return an eligibility assertion on replay.
CREATE FUNCTION customer_data.proposal_result(w uuid,c uuid,op_id uuid) RETURNS jsonb
LANGUAGE sql VOLATILE SET search_path=pg_catalog,customer_data AS $$
    SELECT CASE WHEN o.status='duplicate' THEN jsonb_build_object('status','duplicate')
        WHEN f.conflict_id IS NOT NULL THEN jsonb_build_object('status','reconciliation_required')
        WHEN p.id IS NOT NULL THEN jsonb_build_object('status','pending',
            'proposal',jsonb_build_object('id',p.parent_id,'revisionId',p.id),
            'evidence',jsonb_build_object('id',o.target_id,'revisionId',p.evidence_revision_id),
            'receipt',jsonb_build_object('id',r.id,'operationId',o.id,'effectId',r.effect_id,
                'resultKind',r.result_kind,'resultRevisionId',r.result_revision_id,'decidedAt',to_char(r.decided_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))) END
    FROM operation o LEFT JOIN receipt r ON (r.workspace_id,r.customer_id,r.operation_id)=(w,c,o.id)
    LEFT JOIN record_effect f ON (f.workspace_id,f.customer_id,f.operation_id)=(w,c,o.id)
    LEFT JOIN proposal_revision p ON (p.workspace_id,p.customer_id,p.operation_id)=(w,c,o.id)
    WHERE (o.workspace_id,o.customer_id,o.id)=(w,c,op_id)
$$;

CREATE FUNCTION customer_data.submit_proposal(w uuid,who uuid,person uuid,v integer,q jsonb,fingerprint text,
    deadline timestamptz,content_hash text) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,customer_data SET timezone='UTC' AS $$
DECLARE c uuid:=(q#>>'{subject,customerId}')::uuid; sid uuid:=(q#>>'{subject,scope,id}')::uuid;
    sr uuid:=(q#>>'{subject,scope,revisionId}')::uuid; ar uuid:=(q->>'assessmentRevisionId')::uuid;
    k uuid:=(q->>'key')::uuid; expected uuid:=(q->>'expectedHead')::uuid; verb text:=q->>'action';
    p jsonb:=(q->'observation')||(q->'source'); code text:=q->>'requirementCode'; rules uuid:=(q->>'rubricId')::uuid;
    op operation%ROWTYPE; target uuid; outcome text; scope_gen integer; ev uuid; link jsonb;
    parent uuid:=gen_random_uuid(); tip uuid:=gen_random_uuid(); audience_key text:=q->>'audience';
    old proposal_revision%ROWTYPE; prior jsonb:=coalesce(q->'proposal',q->'priorProposal');
    prior_tip uuid; next_number integer:=1; gen integer; seq integer;
BEGIN
    IF verb IS NULL OR verb NOT IN ('proposeEvidence','editProposal','reproposeEvidence') THEN RAISE EXCEPTION 'invalid'; END IF;
    target:=coalesce((q#>>'{evidence,id}')::uuid,gen_random_uuid());
    op:=claim_record(w,who,person,v,k,c,target,expected,verb,'evidence',fingerprint,deadline);
    IF op.status<>'claimed' THEN RETURN proposal_result(w,c,op.id); END IF;
    SELECT generation INTO scope_gen FROM capability_scope WHERE (workspace_id,customer_id,id,head_revision_id)=(w,c,sid,sr) FOR SHARE;
    IF NOT FOUND OR (verb<>'reproposeEvidence' AND (sid,sr,audience_key) IS DISTINCT FROM ((p->>'scopeId')::uuid,(p->>'scopeRevisionId')::uuid,p->>'audience'))
        THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
    IF verb<>'proposeEvidence' THEN
        ev:=(q#>>'{evidence,revisionId}')::uuid;
        PERFORM FROM evidence WHERE (workspace_id,customer_id,scope_id,id)=(w,c,sid,target) FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
        SELECT r.* INTO old FROM proposal_revision r JOIN proposal h ON (h.workspace_id,h.customer_id,h.id)=(w,c,r.parent_id)
        WHERE (r.workspace_id,r.customer_id,r.id,r.parent_id,r.evidence_revision_id,r.author_id,r.scope_revision_id,r.audience)=
            (w,c,(prior->>'revisionId')::uuid,(prior->>'id')::uuid,ev,who,sr,audience_key) FOR UPDATE OF h;
        IF NOT FOUND THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
        IF verb='editProposal' THEN
            parent:=old.parent_id; prior_tip:=old.id; next_number:=old.number+1; code:=old.requirement_code; rules:=old.rubric_id;
            IF old.assessment_revision_id<>ar OR NOT EXISTS(SELECT FROM proposal h JOIN evidence e ON (e.workspace_id,e.customer_id,e.id)=(w,c,target)
                JOIN evidence_revision z ON (z.workspace_id,z.customer_id,z.parent_id,z.id)=(w,c,target,ev)
                WHERE (h.workspace_id,h.customer_id,h.id,h.draft_tip_id)=(w,c,parent,old.id) AND coalesce(e.draft_tip_id,e.head_revision_id)=ev
                AND e.head_revision_id IS NOT DISTINCT FROM expected AND z.external_revision<>p->>'externalRevision'
                AND (e.origin,e.record_type,e.external_key)=(p->>'origin',p->>'recordType',p->>'externalKey'))
                THEN RAISE EXCEPTION 'stale' USING ERRCODE='P1003'; END IF;
        ELSE
            ar:=expected;
            -- Resolving a conflict invalidates the admitted replacement's old binding even if
            -- no new assessment was issued. Retire that tip and take a new snapshot, never refresh it.
            IF (old.assessment_revision_id=ar AND NOT EXISTS(
                SELECT FROM intake_successor i JOIN source_conflict sc ON
                (sc.workspace_id,sc.customer_id,sc.replacement_revision_id,sc.state)=(w,c,ev,'resolved')
                JOIN proposal h ON (h.workspace_id,h.customer_id,h.id,h.draft_tip_id)=(w,c,old.parent_id,old.id)
                WHERE (i.workspace_id,i.customer_id,i.proposal_revision_id,i.evidence_revision_id)=(w,c,old.id,ev)
                AND sc.resolved_at>old.submitted_at)) OR NOT EXISTS(SELECT FROM proposal h WHERE
                (h.workspace_id,h.customer_id,h.id)=(w,c,old.parent_id) AND old.id IN (h.draft_tip_id,h.head_revision_id))
                OR (old.requirement_code,old.rubric_id) IS DISTINCT FROM (code,rules) OR NOT EXISTS(SELECT FROM evidence e JOIN evidence_revision z
                ON (z.workspace_id,z.customer_id,z.id,z.parent_id)=(w,c,ev,target) WHERE (e.workspace_id,e.customer_id,e.id,e.head_revision_id)=(w,c,target,ev)
                AND e.draft_tip_id IS NULL AND usable_passage(w,c,sr,ev,z.locator)) THEN RAISE EXCEPTION 'stale' USING ERRCODE='P1003'; END IF;
            UPDATE proposal SET draft_tip_id=NULL,generation=generation+1 WHERE (workspace_id,customer_id,id,draft_tip_id)=(w,c,old.parent_id,old.id);
            UPDATE evidence SET stream_position=stream_position+1 WHERE (workspace_id,customer_id,id)=(w,c,target)
                RETURNING generation,stream_position INTO STRICT gen,seq;
            PERFORM finish_record(op,person,v,deadline,'evidence',ev,gen,seq,'evidence.proposed');
        END IF;
    END IF;
    IF verb<>'reproposeEvidence' THEN
        -- Customer lock serializes same-scope creation. report_identity additionally fences the workspace namespace.
        SELECT id INTO target FROM evidence WHERE (workspace_id,customer_id,scope_id,origin,record_type,external_key)=
            (w,c,sid,p->>'origin',p->>'recordType',p->>'externalKey');
        target:=coalesce(target,op.target_id);
        UPDATE operation SET target_id=target WHERE (workspace_id,customer_id,id,status)=(w,c,op.id,'claimed') RETURNING * INTO STRICT op;
        IF EXISTS(SELECT FROM evidence_revision WHERE (workspace_id,customer_id,parent_id)=(w,c,target) AND author_id<>who)
            THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
        outcome:=store_report(w,who,person,v,k,c,target,expected,fingerprint,deadline,p,content_hash,op);
        IF outcome<>'created' THEN RETURN proposal_result(w,c,op.id); END IF;
        SELECT draft_tip_id INTO STRICT ev FROM evidence WHERE (workspace_id,customer_id,id)=(w,c,target);
        INSERT INTO evidence_link(workspace_id,customer_id,created_by,record_revision_id,evidence_revision_id,relation,locator)
            SELECT w,c,who,ev,ev,'supports',value FROM jsonb_array_elements_text(p->'additionalLocators');
        FOR link IN SELECT value FROM jsonb_array_elements(p->'opposition') LOOP
            PERFORM FROM evidence e JOIN evidence_revision r ON (r.workspace_id,r.customer_id,r.parent_id,r.id)=(w,c,e.id,e.head_revision_id)
            WHERE (e.workspace_id,e.customer_id,e.id,e.generation,r.id,r.audience)=(w,c,(link#>>'{evidence,id}')::uuid,
                (link->>'generation')::integer,(link#>>'{evidence,revisionId}')::uuid,audience_key)
              AND usable_passage(w,c,sr,r.id,link->>'locator') FOR SHARE OF e;
            IF NOT FOUND THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
            INSERT INTO evidence_link(workspace_id,customer_id,created_by,record_revision_id,evidence_revision_id,relation,locator)
                VALUES(w,c,who,ev,(link#>>'{evidence,revisionId}')::uuid,'contradicts',link->>'locator');
        END LOOP;
    END IF;
    PERFORM FROM assessment WHERE (workspace_id,customer_id,scope_id,track,rubric_id,head_revision_id)=
        (w,c,sid,q#>>'{subject,track}',rules,ar) FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'stale' USING ERRCODE='P1003'; END IF;
    IF prior_tip IS NULL THEN
        INSERT INTO proposal(workspace_id,customer_id,id,created_by,assessment_revision_id,requirement_code,evidence_revision_id)
            VALUES(w,c,parent,who,ar,code,ev);
    END IF;
    INSERT INTO proposal_revision(workspace_id,customer_id,id,created_by,parent_id,number,predecessor_id,author_id,content_digest,operation_id,
        scope_revision_id,rubric_id,assessment_revision_id,requirement_code,evidence_revision_id,audience)
        VALUES(w,c,tip,who,parent,next_number,prior_tip,who,fingerprint,op.id,sr,rules,ar,code,ev,audience_key);
    INSERT INTO draft_dependency(workspace_id,customer_id,created_by,proposal_revision_id,scope_revision_id,scope_generation,
        evidence_revision_id,generation,submitter_id,content_digest,audience,assessment_revision_id)
        SELECT w,c,who,tip,sr,scope_gen,r.id,e.generation,r.author_id,r.content_digest,r.audience,ar
        FROM evidence_revision r JOIN evidence e ON (e.workspace_id,e.customer_id,e.id)=(w,c,r.parent_id)
        WHERE (r.workspace_id,r.customer_id)=(w,c) AND (r.id=ev OR r.id IN (SELECT l.evidence_revision_id FROM evidence_link l
            WHERE (l.workspace_id,l.customer_id,l.record_revision_id)=(w,c,ev)));
    UPDATE proposal SET draft_tip_id=tip,evidence_revision_id=ev,generation=next_number WHERE (workspace_id,customer_id,id)=(w,c,parent)
        AND draft_tip_id IS NOT DISTINCT FROM prior_tip AND clock_timestamp()<deadline;
    IF NOT FOUND THEN RAISE EXCEPTION 'stale' USING ERRCODE='P1003'; END IF;
    RETURN proposal_result(w,c,op.id);
END $$;
GRANT EXECUTE ON FUNCTION customer_data.submit_proposal TO turas_service;

-- Lock and compare the original frozen dependency set. A successor advances only its own generation.
CREATE FUNCTION customer_data.draft_live(w uuid,c uuid,tip uuid,pending boolean) RETURNS boolean
LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog,customer_data AS $$
DECLARE r proposal_revision%ROWTYPE; scope_gen integer; dep record; matched boolean:=false;
BEGIN
    SELECT * INTO STRICT r FROM proposal_revision WHERE (workspace_id,customer_id,id)=(w,c,tip);
    SELECT generation INTO scope_gen FROM capability_scope WHERE (workspace_id,customer_id,head_revision_id)=(w,c,r.scope_revision_id) FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;
    IF EXISTS(SELECT FROM scope_member m JOIN team t ON (t.workspace_id,t.customer_id,t.id)=(w,c,m.team_id)
        JOIN workload l ON (l.workspace_id,l.customer_id,l.id)=(w,c,m.workload_id)
        WHERE (m.workspace_id,m.customer_id,m.scope_revision_id)=(w,c,r.scope_revision_id)
        AND (t.head_revision_id,l.head_revision_id) IS DISTINCT FROM (m.team_revision_id,m.workload_revision_id)) THEN RETURN false; END IF;
    PERFORM FROM proposal WHERE (workspace_id,customer_id,id,draft_tip_id)=(w,c,r.parent_id,tip) FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;
    FOR dep IN SELECT d.*,e.head_revision_id,e.draft_tip_id,e.generation AS actual,z.author_id,z.content_digest AS digest,
        z.audience AS visibility,z.locator,z.expires_at,x.generation AS successor
        FROM draft_dependency d JOIN evidence_revision z ON (z.workspace_id,z.customer_id,z.id)=(w,c,d.evidence_revision_id)
        JOIN evidence e ON (e.workspace_id,e.customer_id,e.id)=(w,c,z.parent_id)
        LEFT JOIN intake_successor x ON (x.workspace_id,x.customer_id,x.proposal_revision_id,x.dependency_id)=(w,c,tip,d.id)
        WHERE (d.workspace_id,d.customer_id,d.proposal_revision_id)=(w,c,tip) ORDER BY e.id FOR SHARE OF e LOOP
        IF (dep.actual,dep.author_id,dep.digest,dep.visibility,dep.scope_generation) IS DISTINCT FROM
            (coalesce(dep.successor,dep.generation),dep.submitter_id,dep.content_digest,dep.audience,scope_gen)
            OR dep.expires_at<=clock_timestamp() OR dep.visibility<>r.audience THEN RETURN false; END IF;
        IF dep.evidence_revision_id=r.evidence_revision_id THEN
            matched:=true;
            IF dep.author_id<>r.author_id THEN RETURN false; END IF;
            IF pending THEN
                IF dep.draft_tip_id IS DISTINCT FROM dep.evidence_revision_id OR dep.successor IS NOT NULL THEN RETURN false; END IF;
                CONTINUE;
            END IF;
        END IF;
        IF NOT usable_passage(w,c,r.scope_revision_id,dep.evidence_revision_id,dep.locator) THEN RETURN false; END IF;
    END LOOP;
    PERFORM FROM assessment WHERE (workspace_id,customer_id,head_revision_id)=(w,c,r.assessment_revision_id) FOR SHARE;
    RETURN FOUND AND matched;
END $$;

CREATE FUNCTION customer_data.bind_intake(w uuid,c uuid,who uuid,revision uuid,p jsonb,gen integer) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog,customer_data AS $$
DECLARE r proposal_revision%ROWTYPE;
BEGIN
    SELECT * INTO r FROM proposal_revision WHERE (workspace_id,customer_id,evidence_revision_id)=(w,c,revision)
        ORDER BY submitted_at DESC LIMIT 1;
    IF NOT FOUND AND NOT (p?'proposal') THEN RETURN; END IF;
    IF NOT FOUND OR (r.parent_id,r.id,r.author_id,r.assessment_revision_id,r.audience,r.scope_revision_id) IS DISTINCT FROM
        ((p#>>'{proposal,id}')::uuid,(p#>>'{proposal,revisionId}')::uuid,(p->>'submitterId')::uuid,
         (p->>'assessmentRevisionId')::uuid,p->>'audience',(p->>'scopeRevisionId')::uuid) OR p->'contradicts' IS DISTINCT FROM 'null'::jsonb
        THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
    IF gen IS NULL THEN
        IF NOT draft_live(w,c,r.id,true) THEN RAISE EXCEPTION 'stale' USING ERRCODE='P1003'; END IF;
        RETURN;
    END IF;
    INSERT INTO intake_successor(workspace_id,customer_id,created_by,proposal_revision_id,dependency_id,evidence_revision_id,
        prior_generation,generation,intake_state_id)
        SELECT w,c,who,r.id,d.id,revision,d.generation,gen,s.id FROM draft_dependency d JOIN evidence_state s ON
            (s.workspace_id,s.customer_id,s.revision_id,s.generation,s.state,s.approved_audience)=(w,c,revision,gen,'admitted',r.audience)
        WHERE (d.workspace_id,d.customer_id,d.proposal_revision_id,d.evidence_revision_id,d.content_digest)=(w,c,r.id,revision,p->>'contentDigest');
    IF NOT FOUND THEN RAISE EXCEPTION 'stale' USING ERRCODE='P1003'; END IF;
END $$;

CREATE FUNCTION customer_data.review_authority(w uuid,who uuid,person uuid,v integer,c uuid,sid uuid,rules uuid,code text,
    grant_key uuid,grant_version integer) RETURNS boolean LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog,customer_data AS $$
BEGIN
    PERFORM FROM workspace WHERE id=w AND policy_revision=1 AND state='active' FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;
    PERFORM FROM membership WHERE (workspace_id,id,principal_id,access_version)=(w,who,person,v)
        AND state='active' AND role IN ('Admin','User') FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;
    PERFORM FROM review_grant g WHERE (g.workspace_id,g.customer_id,g.membership_id,g.scope_id,g.rubric_id,g.requirement_code,g.id,g.version)=
        (w,c,who,sid,rules,code,grant_key,grant_version) FOR SHARE;
    RETURN FOUND AND EXISTS(SELECT FROM review_grant g WHERE (g.workspace_id,g.customer_id,g.id)=(w,c,grant_key)
        AND g.valid_from<=clock_timestamp() AND least(g.valid_to,g.revoked_at)>clock_timestamp());
END $$;

CREATE FUNCTION customer_data.review_basis(w uuid,who uuid,person uuid,v integer,q jsonb,grant_key uuid,grant_version integer)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,customer_data AS $$
DECLARE c uuid:=(q#>>'{subject,customerId}')::uuid; sid uuid:=(q#>>'{subject,scope,id}')::uuid;
    sr uuid:=(q#>>'{subject,scope,revisionId}')::uuid; code text:=q->>'requirementCode';
    tip uuid:=(q#>>'{proposal,revisionId}')::uuid; rules uuid; decision uuid; r proposal_revision%ROWTYPE;
    src evidence_revision%ROWTYPE; support jsonb; opposition jsonb; admin_view boolean:=grant_key IS NULL;
BEGIN
    SELECT rubric_id INTO rules FROM proposal_revision WHERE (workspace_id,customer_id,id,parent_id,scope_revision_id,requirement_code)=
        (w,c,tip,(q#>>'{proposal,id}')::uuid,sr,code);
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF admin_view THEN
        IF current_issuer(w,who,person,v,c) IS NOT TRUE THEN RETURN NULL; END IF;
    ELSIF NOT review_authority(w,who,person,v,c,sid,rules,code,grant_key,grant_version) THEN RETURN NULL; END IF;
    PERFORM FROM customer WHERE (workspace_id,id)=(w,c) AND lifecycle<>'inactive' FOR SHARE;
    IF NOT FOUND OR NOT draft_live(w,c,tip,admin_view) THEN RETURN NULL; END IF;
    SELECT * INTO STRICT r FROM proposal_revision WHERE (workspace_id,customer_id,id)=(w,c,tip);
    IF NOT EXISTS(SELECT FROM assessment WHERE (workspace_id,customer_id,scope_id,track,head_revision_id)=
        (w,c,sid,q#>>'{subject,track}',r.assessment_revision_id)) THEN RETURN NULL; END IF;
    IF NOT admin_view AND EXISTS(SELECT FROM draft_dependency WHERE (workspace_id,customer_id,proposal_revision_id,submitter_id)=(w,c,tip,who))
        THEN RETURN NULL; END IF;
    SELECT * INTO STRICT src FROM evidence_revision WHERE (workspace_id,customer_id,id)=(w,c,r.evidence_revision_id);
    IF admin_view THEN
        RETURN jsonb_build_object('submitterId',r.author_id,'assessmentRevisionId',r.assessment_revision_id,'audience',r.audience,
            'contentDigest',src.content_digest,'scopeRevisionId',sr,'revisionId',src.id,'locator',src.locator,'excerpt',src.excerpt,
            'generation',(SELECT generation FROM draft_dependency WHERE (workspace_id,customer_id,proposal_revision_id,evidence_revision_id)=(w,c,tip,src.id)));
    END IF;
    SELECT id INTO STRICT decision FROM evidence_state WHERE (workspace_id,customer_id,revision_id,state,approved_audience)=(w,c,src.id,'admitted',r.audience);
    WITH locations AS (
        SELECT src.id AS revision,src.locator AS locator,'supports' AS relation
        UNION ALL SELECT l.evidence_revision_id,l.locator,l.relation FROM evidence_link l WHERE (l.workspace_id,l.customer_id,l.record_revision_id)=(w,c,src.id)
    ), passages AS (
        SELECT l.relation,jsonb_build_object('evidence',jsonb_build_object('id',e.id,'revisionId',l.revision),
            'generation',e.generation,'locator',l.locator) AS item,l.revision,l.locator
        FROM locations l JOIN evidence e ON (e.workspace_id,e.customer_id,e.head_revision_id)=(w,c,l.revision)
    ) SELECT jsonb_agg(item ORDER BY revision,locator) FILTER(WHERE relation='supports'),
        coalesce(jsonb_agg(item ORDER BY revision,locator) FILTER(WHERE relation='contradicts'),'[]') INTO support,opposition FROM passages;
    IF NOT review_authority(w,who,person,v,c,sid,rules,code,grant_key,grant_version) OR NOT draft_live(w,c,tip,false) THEN RETURN NULL; END IF;
    RETURN jsonb_build_object('subject',q->'subject','proposal',q->'proposal','assessmentRevisionId',r.assessment_revision_id,
        'rubricId',rules,'requirementCode',code,'reviewerId',who,'submitterId',r.author_id,'qualified',true,'current',true,
        'intakeStateId',decision,'verified',src.classification<>'public' AND src.verified_at<=clock_timestamp() AND src.claim_kind IN ('confirmed-fact','observation')
            AND (code='S2.recovery' AND (src.exercise_kind='recovery' AND src.exercise_result='passed' AND EXISTS(
                SELECT FROM scope_member m JOIN workload_revision l ON (l.workspace_id,l.customer_id,l.id)=(w,c,m.workload_revision_id)
                JOIN finding f ON (f.workspace_id,f.customer_id,f.assessment_revision_id,f.requirement_code)=(w,c,r.assessment_revision_id,code)
                WHERE (m.workspace_id,m.customer_id,m.scope_revision_id)=(w,c,sr) AND l.operating_owner_id=src.exercise_performer_id
                AND src.exercise_test=f.acceptance_test AND dated_party(w,c,src.exercise_performer_id,src.observed_at,NULL)))),
        'supports',support,'contradicts',opposition);
END $$;
GRANT EXECUTE ON FUNCTION customer_data.review_basis TO turas_service;

CREATE FUNCTION customer_data.review_result(w uuid,c uuid,op_id uuid) RETURNS jsonb
LANGUAGE sql VOLATILE SET search_path=pg_catalog,customer_data AS $$
    SELECT jsonb_build_object('status',CASE WHEN d.verdict='accept' THEN 'accepted' ELSE 'disputed' END,
        'decisionId',d.id,'requirementCode',d.requirement_code,'decidedAt',d.decided_at,
        'assessment',jsonb_build_object('id',r.effect_id,'revisionId',r.result_revision_id),
        'receipt',jsonb_build_object('id',r.id,'operationId',r.operation_id,'effectId',r.effect_id,
            'resultKind',r.result_kind,'resultRevisionId',r.result_revision_id,'decidedAt',to_char(r.decided_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
    FROM review_decision d JOIN receipt r ON (r.workspace_id,r.customer_id,r.operation_id)=(w,c,d.operation_id)
    WHERE (d.workspace_id,d.customer_id,d.operation_id)=(w,c,op_id)
$$;

-- Replay requires current qualification but must not depend on the original tip still being open.
CREATE FUNCTION customer_data.lock_review(w uuid,who uuid,person uuid,v integer,q jsonb,fingerprint text,
    deadline timestamptz,grant_key uuid,grant_version integer) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,customer_data SET timezone='UTC' AS $$
DECLARE c uuid:=(q#>>'{subject,customerId}')::uuid; sid uuid:=(q#>>'{subject,scope,id}')::uuid;
    sr uuid:=(q#>>'{subject,scope,revisionId}')::uuid; code text:=q->>'requirementCode'; rid uuid:=(q->>'rubricId')::uuid;
    tip uuid:=(q#>>'{proposal,revisionId}')::uuid; prior uuid:=(q->>'expectedHead')::uuid;
    target uuid; op operation%ROWTYPE; basis jsonb; snapshot jsonb;
BEGIN
    IF NOT review_authority(w,who,person,v,c,sid,rid,code,grant_key,grant_version) THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
    SELECT a.id INTO target FROM assessment a JOIN proposal_revision r ON
        (r.workspace_id,r.customer_id,r.id,r.parent_id,r.rubric_id,r.scope_revision_id,r.requirement_code)=
        (w,c,tip,(q#>>'{proposal,id}')::uuid,rid,sr,code)
        WHERE (a.workspace_id,a.customer_id,a.scope_id,a.rubric_id,a.track)=(w,c,sid,rid,q#>>'{subject,track}')
        AND NOT EXISTS(SELECT FROM draft_dependency WHERE (workspace_id,customer_id,proposal_revision_id,submitter_id)=(w,c,tip,who));
    IF NOT FOUND THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
    op:=claim_record(w,who,person,v,(q->>'key')::uuid,c,target,prior,'reviewRequirement','assessment',fingerprint,deadline);
    IF NOT review_authority(w,who,person,v,c,sid,rid,code,grant_key,grant_version) THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
    IF op.status='committed' THEN RETURN jsonb_build_object('replay',review_result(w,c,op.id)); END IF;
    IF NOT EXISTS(SELECT FROM assessment WHERE (workspace_id,customer_id,id,head_revision_id)=(w,c,target,prior)) THEN
        RAISE EXCEPTION 'stale' USING ERRCODE='P1003'; END IF;
    basis:=review_basis(w,who,person,v,q,grant_key,grant_version);
    IF basis IS NULL THEN RAISE EXCEPTION 'review required' USING ERRCODE='P1004'; END IF;
    PERFORM set_config('turas.workspace',w::text,true),set_config('turas.actor',who::text,true),set_config('turas.principal',person::text,true),
        set_config('turas.access',v::text,true),set_config('turas.policy','1',true),set_config('turas.destination','profile',true),
        set_config('turas.audience','internal',true),set_config('turas.customers',ARRAY[c]::text,true),set_config('turas.ceiling','internal',true);
    snapshot:=assessment_snapshot(c,target,NULL);
    IF snapshot IS NULL OR (snapshot->>'scopeLive')::boolean IS NOT TRUE OR NOT EXISTS(SELECT FROM rubric
        WHERE (workspace_id,id)=(w,rid) AND effective_from<=clock_timestamp() AND (effective_to IS NULL OR effective_to>clock_timestamp()))
        THEN RAISE EXCEPTION 'review required' USING ERRCODE='P1004'; END IF;
    RETURN jsonb_build_object('target',target,'basis',basis,'snapshot',snapshot);
END $$;
GRANT EXECUTE ON FUNCTION customer_data.lock_review TO turas_service, turas_fixture;

-- Copy immutable children by value. Only surrogate IDs change; prior review attribution is not reissued.
CREATE FUNCTION customer_data.copy_finding(w uuid,c uuid,old_id uuid,new_id uuid) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,customer_data AS $$
DECLARE x finding_evidence%ROWTYPE; dep assessment_dependency%ROWTYPE; previous uuid;
BEGIN
    FOR x IN SELECT * FROM finding_evidence WHERE (workspace_id,customer_id,finding_id)=(w,c,old_id) LOOP
        previous:=x.id; x.id:=gen_random_uuid(); x.finding_id:=new_id;
        INSERT INTO finding_evidence SELECT x.*;
        INSERT INTO finding_component(workspace_id,customer_id,created_by,passage_id,scope_revision_id,team_id,workload_id,component,instance,window_from,window_to)
            SELECT w,c,created_by,x.id,scope_revision_id,team_id,workload_id,component,instance,window_from,window_to
            FROM finding_component WHERE (workspace_id,customer_id,passage_id)=(w,c,previous);
    END LOOP;
    FOR dep IN SELECT * FROM assessment_dependency WHERE (workspace_id,customer_id,finding_id)=(w,c,old_id) LOOP
        previous:=dep.id; dep.id:=gen_random_uuid(); dep.finding_id:=new_id;
        INSERT INTO assessment_dependency SELECT dep.*;
        INSERT INTO dependency_member(workspace_id,customer_id,created_by,dependency_id,scope_revision_id,prerequisite_scope_revision_id,team_id,workload_id)
            SELECT w,c,created_by,dep.id,scope_revision_id,prerequisite_scope_revision_id,team_id,workload_id
            FROM dependency_member WHERE (workspace_id,customer_id,dependency_id)=(w,c,previous);
    END LOOP;
END $$;

CREATE FUNCTION customer_data.commit_review(w uuid,who uuid,person uuid,v integer,q jsonb,fingerprint text,
    deadline timestamptz,grant_key uuid,grant_version integer,decision jsonb,dispatch_until timestamptz) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,customer_data SET timezone='UTC' AS $$
DECLARE c uuid:=(q#>>'{subject,customerId}')::uuid; sid uuid:=(q#>>'{subject,scope,id}')::uuid;
    sr uuid:=(q#>>'{subject,scope,revisionId}')::uuid; code text:=q->>'requirementCode'; rid uuid:=(q->>'rubricId')::uuid;
    tip uuid:=(q#>>'{proposal,revisionId}')::uuid; prior uuid:=(q->>'expectedHead')::uuid; accept_change boolean:=q->>'verdict'='accept';
    op operation%ROWTYPE; prop proposal_revision%ROWTYPE; a assessment_revision%ROWTYPE; f finding%ROWTYPE; d dimension_score%ROWTYPE;
    stamp timestamptz; revision uuid:=gen_random_uuid(); prev uuid; xid uuid; x jsonb; rel text; basis jsonb; gen integer; seq integer;
BEGIN
    SELECT * INTO STRICT op FROM operation WHERE (workspace_id,customer_id,key,actor_id,action,status,input_digest,expected_revision_id)=
        (w,c,(q->>'key')::uuid,who,'reviewRequirement','claimed',fingerprint,prior) FOR UPDATE;
    basis:=review_basis(w,who,person,v,q,grant_key,grant_version);
    IF basis IS NULL OR (basis->>'intakeStateId',basis->>'assessmentRevisionId',basis->>'rubricId') IS DISTINCT FROM
        (q->>'intakeStateId',q->>'expectedHead',q->>'rubricId') OR (accept_change AND (basis->>'verified')::boolean IS NOT TRUE)
        OR nullif(btrim(q->>'rationale'),'') IS NULL THEN RAISE EXCEPTION 'review required' USING ERRCODE='P1004'; END IF;
    FOREACH rel IN ARRAY ARRAY['supports','contradicts'] LOOP
        IF jsonb_array_length(q->rel) IS DISTINCT FROM jsonb_array_length(basis->rel) OR EXISTS(
            SELECT value FROM jsonb_array_elements(basis->rel) EXCEPT ALL SELECT value-'explanation'-'disposition' FROM jsonb_array_elements(q->rel))
            OR (accept_change AND EXISTS(SELECT FROM jsonb_array_elements(q->rel) z WHERE z->>'disposition'='unresolved'))
            THEN RAISE EXCEPTION 'review required' USING ERRCODE='P1004'; END IF;
    END LOOP;
    SELECT * INTO STRICT prop FROM proposal_revision WHERE (workspace_id,customer_id,id)=(w,c,tip);
    SELECT * INTO STRICT a FROM assessment_revision WHERE (workspace_id,customer_id,parent_id,id,scope_revision_id)=(w,c,op.target_id,prior,sr);
    stamp:=clock_timestamp();
    INSERT INTO assessment_revision(workspace_id,customer_id,id,created_by,parent_id,number,predecessor_id,author_id,content_digest,
        scope_id,scope_revision_id,rubric_id,track,period_from,period_to,status,target_stage,verified_stage,first_unmet_code,reviewer_id,decided_at)
        VALUES(w,c,revision,who,a.parent_id,a.number+1,prior,who,fingerprint,sid,sr,rid,a.track,a.period_from,a.period_to,'approved',
            a.target_stage,(decision->>'stage')::integer,decision->>'first',who,stamp);
    FOR f IN SELECT * FROM finding WHERE (workspace_id,customer_id,assessment_revision_id)=(w,c,prior) LOOP
        prev:=f.id; f.id:=gen_random_uuid(); f.assessment_revision_id:=revision;
        IF f.requirement_code<>code THEN
            INSERT INTO finding SELECT f.*;
            PERFORM copy_finding(w,c,prev,f.id);
            CONTINUE;
        END IF;
        f.created_by:=who; f.created_at:=stamp; f.reviewer_id:=who; f.reviewed_at:=stamp; f.review_grant_id:=grant_key;
        f.result:=CASE WHEN accept_change THEN 'passed' ELSE 'disputed' END; f.rationale:=q->>'rationale';
        INSERT INTO finding SELECT f.*;
        FOREACH rel IN ARRAY ARRAY['supports','contradicts'] LOOP
            FOR x IN SELECT value FROM jsonb_array_elements(q->rel) LOOP
                INSERT INTO finding_evidence(workspace_id,customer_id,created_by,finding_id,scope_revision_id,evidence_revision_id,generation,relation,locator,disposition,explanation)
                    VALUES(w,c,who,f.id,sr,(x#>>'{evidence,revisionId}')::uuid,(x->>'generation')::integer,rel,x->>'locator',x->>'disposition',x->>'explanation') RETURNING id INTO xid;
                -- Additional locators preserve the decision, not additional independent instances.
                IF accept_change AND rel='supports' AND x->>'locator'=basis#>>'{supports,0,locator}' THEN
                    IF 1<>(SELECT count(*) FROM scope_member WHERE (workspace_id,customer_id,scope_revision_id)=(w,c,sr)) THEN RAISE EXCEPTION 'scope'; END IF;
                    INSERT INTO finding_component(workspace_id,customer_id,created_by,passage_id,scope_revision_id,team_id,workload_id,component,instance)
                        SELECT w,c,who,xid,sr,m.team_id,m.workload_id,part,prop.evidence_revision_id::text FROM scope_member m
                        JOIN requirement r ON (r.workspace_id,r.rubric_id,r.stable_code,r.scope_rule)=(w,rid,code,'workload')
                        CROSS JOIN LATERAL unnest(r.components) part WHERE (m.workspace_id,m.customer_id,m.scope_revision_id)=(w,c,sr);
                    IF NOT FOUND THEN RAISE EXCEPTION 'coverage'; END IF;
                END IF;
            END LOOP;
        END LOOP;
    END LOOP;
    FOR d IN SELECT * FROM dimension_score WHERE (workspace_id,customer_id,assessment_revision_id)=(w,c,prior) LOOP
        prev:=d.id; d.id:=gen_random_uuid(); d.assessment_revision_id:=revision;
        INSERT INTO dimension_score SELECT d.*;
        INSERT INTO dimension_evidence(workspace_id,customer_id,created_by,score_id,scope_revision_id,evidence_revision_id,generation,locator)
            SELECT w,c,created_by,d.id,sr,evidence_revision_id,generation,locator FROM dimension_evidence WHERE (workspace_id,customer_id,score_id)=(w,c,prev);
    END LOOP;
    INSERT INTO review_decision(workspace_id,customer_id,created_by,proposal_revision_id,intake_state_id,evidence_revision_id,audience,
        assessment_revision_id,scope_revision_id,rubric_id,requirement_code,reviewer_id,submitter_id,review_grant_id,grant_version,decided_at,verdict,rationale,operation_id,resulting_assessment_revision_id)
        VALUES(w,c,who,tip,(q->>'intakeStateId')::uuid,prop.evidence_revision_id,prop.audience,prior,sr,rid,code,who,prop.author_id,grant_key,grant_version,stamp,q->>'verdict',q->>'rationale',op.id,revision);
    IF NOT draft_live(w,c,tip,false) THEN RAISE EXCEPTION 'stale' USING ERRCODE='P1003'; END IF;
    UPDATE proposal SET draft_tip_id=NULL,head_revision_id=tip,generation=generation+1 WHERE (workspace_id,customer_id,id,draft_tip_id)=(w,c,prop.parent_id,tip);
    IF NOT FOUND THEN RAISE EXCEPTION 'stale' USING ERRCODE='P1003'; END IF;
    UPDATE assessment SET head_revision_id=revision,generation=generation+1,stream_position=stream_position+1
        WHERE (workspace_id,customer_id,id,head_revision_id)=(w,c,a.parent_id,prior) RETURNING generation,stream_position INTO STRICT gen,seq;
    IF NOT review_authority(w,who,person,v,c,sid,rid,code,grant_key,grant_version) OR dispatch_until<deadline OR NOT EXISTS(
        SELECT FROM review_grant g WHERE (g.workspace_id,g.customer_id,g.id)=(w,c,grant_key) AND dispatch_until<=least(g.valid_to,g.revoked_at))
        THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P1001'; END IF;
    PERFORM finish_record(op,person,v,deadline,'assessment',revision,gen,seq,
        CASE WHEN accept_change THEN 'requirement.accepted' ELSE 'requirement.disputed' END,NULL,dispatch_until);
    RETURN review_result(w,c,op.id);
END $$;
GRANT EXECUTE ON FUNCTION customer_data.commit_review TO turas_service, turas_fixture;

-- Resolve targets and recheck dependency versions without exposing grant rows.
CREATE FUNCTION customer_data.caller_state(c uuid) RETURNS TABLE(grants text, expiry double precision)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,customer_data AS $$
    SELECT CASE WHEN b.audience='internal' THEN (SELECT encode(sha256(convert_to(jsonb_agg(
        jsonb_build_array(g.id,g.version,g.revoked_at,g.valid_from<=clock_timestamp(),g.valid_to>clock_timestamp())
        ORDER BY g.id)::text,'UTF8')),'hex') FROM review_grant g
        WHERE (g.workspace_id,g.customer_id,g.membership_id)=(b.workspace,c,b.actor)) END,
        record_expiry(c) FROM account_bindings(ARRAY[c],NULL) b
$$;
CREATE FUNCTION customer_data.caller_target(c uuid,sid uuid,sr uuid,lane text) RETURNS SETOF uuid
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,customer_data AS $$
    SELECT CASE WHEN b.audience='delivery' THEN s.id ELSE a.id END
    FROM account_bindings(ARRAY[c],NULL) b JOIN capability_scope s ON (s.workspace_id,s.customer_id,s.id)=(b.workspace,c,sid)
    JOIN capability_scope_revision z ON (z.workspace_id,z.customer_id,z.parent_id,z.id)=(b.workspace,c,sid,sr)
    LEFT JOIN assessment a ON b.audience='internal' AND (a.workspace_id,a.customer_id,a.scope_id,a.track)=(b.workspace,c,sid,lane)
    WHERE (b.audience='delivery' AND s.head_revision_id=sr) OR a.id IS NOT NULL
$$;
CREATE FUNCTION customer_data.caller_receipt(c uuid,k uuid,verb text,target uuid) RETURNS SETOF jsonb
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,customer_data AS $$
    SELECT jsonb_build_object('id',r.id,'operationId',r.operation_id,'effectId',r.effect_id,'resultKind',r.result_kind,
        'resultRevisionId',r.result_revision_id,'decidedAt',to_char(r.decided_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
    FROM account_bindings(ARRAY[c],NULL) b JOIN operation o ON (o.workspace_id,o.customer_id,o.actor_id)=(b.workspace,c,b.actor)
    JOIN receipt r ON (r.workspace_id,r.customer_id,r.operation_id,r.id)=(o.workspace_id,o.customer_id,o.id,o.receipt_id)
    WHERE b.audience='internal' AND (o.key,o.action,o.target_id,o.status)=(k,verb,target,'committed')
        AND verb IN ('reviewRequirement','proposeEvidence','editProposal','reproposeEvidence')
$$;
-- The trusted adapter binds each requested delivery lane to its exact approved
-- scope. Never select internal assessment or evidence content on this path.
CREATE FUNCTION customer_data.delivery_page(c uuid,sid uuid,sr uuid,lane text,after_time timestamptz,after_id uuid)
RETURNS TABLE(stamp text,id uuid,kind text,data jsonb) LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,customer_data SET timezone='UTC' AS $$
    WITH permitted AS MATERIALIZED (
        SELECT b.workspace FROM account_bindings(ARRAY[c],NULL) b JOIN capability_scope s
        ON (s.workspace_id,s.customer_id,s.id,s.head_revision_id)=(b.workspace,c,sid,sr)
        WHERE b.audience='delivery' AND lane IN ('engineering','business')
    ), page AS (
        SELECT r.recorded_at,r.id,'handoff'::text AS category,jsonb_build_object('exercise_kind',r.exercise_kind,
            'exercised_at',r.exercised_at,'result',r.result,'fde_intervention',r.fde_intervention,'acceptance_test',r.acceptance_test) AS payload
        FROM permitted b JOIN handoff_revision r ON (r.workspace_id,r.customer_id,r.scope_revision_id)=(b.workspace,c,sr)
        JOIN handoff h ON (h.workspace_id,h.customer_id,h.id,h.head_revision_id)=(b.workspace,c,r.parent_id,r.id)
        JOIN evidence_revision e ON (e.workspace_id,e.customer_id,e.scope_revision_id,e.id)=(b.workspace,c,sr,r.evidence_revision_id)
        WHERE e.audience='delivery' AND e.classification<>'restricted' AND r.exercise_kind='recovery' AND r.result='passed'
            AND NOT r.fde_intervention AND r.performer_id=r.operator_id AND exercise_matches(b.workspace,c,sr,e.id,r.locator,
                r.exercise_kind,r.exercised_at,r.result,r.acceptance_test,r.performer_id)
        UNION ALL
        SELECT r.recorded_at,r.id,'customer_observation',jsonb_build_object('observed_at',r.observed_at,'status',r.status,'proof_needed',r.proof_needed)
        FROM permitted b JOIN customer_observation_revision r ON (r.workspace_id,r.customer_id,r.scope_revision_id)=(b.workspace,c,sr)
        JOIN customer_observation h ON (h.workspace_id,h.customer_id,h.id,h.head_revision_id)=(b.workspace,c,r.parent_id,r.id)
        WHERE r.kind='commitment' AND r.status='recovery-open'
    ) SELECT to_char(p.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),p.id,p.category,
        p.payload||jsonb_build_object('scope_id',sid,'scope_revision_id',sr,'track',lane)
    FROM page p WHERE (after_time IS NULL AND after_id IS NULL) OR (p.recorded_at,p.id)>(after_time,after_id)
    ORDER BY p.recorded_at,p.id LIMIT 16
$$;
GRANT EXECUTE ON FUNCTION customer_data.caller_state,customer_data.caller_target,customer_data.caller_receipt,customer_data.delivery_page TO turas_service;
