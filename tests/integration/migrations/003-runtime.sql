-- Disposable run-v1 only. Apply after the pinned 002 migration in one transaction.
DO $guard$
BEGIN
    IF current_database() NOT IN ('turas_a', 'turas_b', 'turas_rollback')
       OR session_user <> 'turas_migrator' OR current_user <> session_user
       OR current_setting('server_version_num')::integer / 10000 <> 18
       OR NOT EXISTS (SELECT FROM customer_data.history WHERE revision = 1
            AND digest = '2096d6b6342e35838d2f9eca4c2a41d5dcef6bc16576d038ef0565a2580292da')
    THEN RAISE EXCEPTION 'runtime rehearsal only' USING ERRCODE = '42501';
    END IF;
END
$guard$;

CREATE SCHEMA turi_run;
REVOKE ALL ON SCHEMA turi_run FROM PUBLIC;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- Only the isolated supervisor provisions a short-lived capability. Application
-- users cannot select a workspace, principal or access epoch with SQL settings.
CREATE TABLE turi_run.binding (
    token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash) = 32),
    run_id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    principal_id uuid NOT NULL,
    access_version integer NOT NULL CHECK (access_version > 0),
    -- Provisioned before fixture creation. A binding alone never authorizes a
    -- turn. The locked membership and workspace must match on every call.
    expires timestamptz NOT NULL CHECK (isfinite(expires))
);

CREATE TABLE turi_run.conversation (
    chat uuid PRIMARY KEY,
    run_id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    principal_id uuid NOT NULL,
    epoch integer NOT NULL,
    revision bigint NOT NULL DEFAULT 0,
    expires timestamptz NOT NULL CHECK (isfinite(expires)),
    FOREIGN KEY (run_id,workspace_id) REFERENCES customer_data.workspace(run_id,id) ON DELETE CASCADE,
    FOREIGN KEY (run_id,principal_id) REFERENCES customer_data.principal(run_id,id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id,principal_id) REFERENCES customer_data.membership(workspace_id,principal_id) ON DELETE CASCADE
);

CREATE TABLE turi_run.turn (
    chat uuid REFERENCES turi_run.conversation ON DELETE CASCADE,
    id uuid NOT NULL,
    ordinal bigint GENERATED ALWAYS AS IDENTITY,
    intent bytea NOT NULL CHECK (octet_length(intent) = 32),
    subject_id uuid,
    subject_revision uuid,
    CHECK ((subject_id IS NULL) = (subject_revision IS NULL)),
    page_token uuid UNIQUE,
    page_revision bigint,
    generation integer NOT NULL DEFAULT 1 CHECK (generation > 0),
    state text NOT NULL CHECK (state IN ('active','interrupted','cancelled','finished','failed','expired')),
    deadline timestamptz NOT NULL CHECK (isfinite(deadline)),
    PRIMARY KEY (chat,id),
    UNIQUE (chat,ordinal)
);
CREATE UNIQUE INDEX one_live_turn ON turi_run.turn(chat) WHERE state IN ('active','interrupted');

-- Invoker rights only, reachable solely by the migration-owned functions.
CREATE FUNCTION turi_run.lock_chat(capability uuid, conversation_id uuid, create_chat boolean)
RETURNS timestamptz LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    caller turi_run.binding%ROWTYPE;
    owner turi_run.conversation%ROWTYPE;
BEGIN
    IF session_user <> 'turas_service' OR current_user <> 'turas_migrator'
       OR current_database() NOT IN ('turas_a','turas_b') OR conversation_id IS NULL
    THEN RETURN NULL; END IF;
    SELECT * INTO caller FROM turi_run.binding b
        WHERE b.token_hash = sha256(uuid_send(capability)) AND b.expires > clock_timestamp()
        FOR SHARE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    -- The validated binding, never a caller-provided setting, selects 002's run.
    PERFORM set_config('turas.run',caller.run_id::text,true);
    PERFORM 1 FROM customer_data.membership m
        JOIN customer_data.workspace w ON (w.run_id,w.id)=(m.run_id,m.workspace_id)
        WHERE w.state='active' AND (m.run_id,m.workspace_id,m.principal_id,m.access_version) =
              (caller.run_id,caller.workspace_id,caller.principal_id,caller.access_version)
          AND m.state='active' FOR SHARE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF create_chat THEN
        INSERT INTO turi_run.conversation(chat,run_id,workspace_id,principal_id,epoch,expires)
            VALUES (conversation_id,caller.run_id,caller.workspace_id,caller.principal_id,
                    caller.access_version,caller.expires)
            ON CONFLICT DO NOTHING;
    END IF;
    SELECT * INTO owner FROM turi_run.conversation c
        WHERE (c.chat,c.run_id,c.workspace_id,c.principal_id,c.epoch) =
              (conversation_id,caller.run_id,caller.workspace_id,caller.principal_id,caller.access_version)
        FOR UPDATE;
    IF NOT FOUND OR least(caller.expires,owner.expires) <= clock_timestamp() THEN RETURN NULL; END IF;
    RETURN least(caller.expires,owner.expires);
END
$$;
REVOKE ALL ON FUNCTION turi_run.lock_chat FROM PUBLIC;

-- No direct relation access. Lock a conversation before its turn, including
-- for cancellation and recovery. No provider call may hold this lock.
CREATE FUNCTION turi_run.transition(
    capability uuid, conversation_id uuid, turn_id uuid, action text,
    request_digest bytea, expected integer, subject_key uuid DEFAULT NULL, source_key uuid DEFAULT NULL
) RETURNS TABLE(outcome text, generation integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    horizon timestamptz;
    current_turn turi_run.turn%ROWTYPE;
    next_state text;
BEGIN
    IF session_user <> 'turas_service' OR current_database() NOT IN ('turas_a','turas_b')
       OR conversation_id IS NULL OR turn_id IS NULL OR action IS NULL
       OR action NOT IN ('start','identify','status','interrupt','resume','cancel','finish','fail')
       OR (action IN ('start','identify') AND (request_digest IS NULL OR octet_length(request_digest) <> 32))
       OR (subject_key IS NULL) <> (source_key IS NULL)
       OR (action NOT IN ('start','identify') AND request_digest IS NOT NULL)
       OR (action <> 'start' AND subject_key IS NOT NULL)
       OR (action IN ('start','identify','status') AND expected IS NOT NULL)
       OR (action NOT IN ('start','identify','status') AND (expected IS NULL OR expected < 1))
    THEN RETURN; END IF;
    horizon := turi_run.lock_chat(capability,conversation_id,action IN ('start','identify'));
    IF horizon IS NULL THEN RETURN; END IF;
    UPDATE turi_run.turn t SET state='expired'
        WHERE t.chat=conversation_id AND t.state IN ('active','interrupted')
          AND t.deadline<=clock_timestamp();
    SELECT * INTO current_turn FROM turi_run.turn t
        WHERE t.chat=conversation_id AND t.id=turn_id FOR UPDATE;
    IF NOT FOUND THEN
        IF action NOT IN ('start','identify') THEN RETURN; END IF;
        IF EXISTS (SELECT FROM turi_run.turn t WHERE t.chat=conversation_id AND t.state IN ('active','interrupted'))
        THEN RETURN QUERY SELECT 'busy'::text,NULL::integer; RETURN; END IF;
        -- Identify reserves the conversation lock for resolution in this
        -- transaction. It neither appends a turn nor discloses prior subjects.
        IF action='identify' THEN RETURN QUERY SELECT 'vacant'::text,NULL::integer; RETURN; END IF;
        INSERT INTO turi_run.turn(chat,id,intent,state,subject_id,subject_revision,deadline)
            VALUES (conversation_id,turn_id,request_digest,'active',subject_key,source_key,
                least(horizon,clock_timestamp()+interval '20 seconds'));
        UPDATE turi_run.conversation c SET revision=c.revision+1 WHERE c.chat=conversation_id;
        RETURN QUERY SELECT 'started'::text,1;
        RETURN;
    END IF;
    IF action='identify' THEN
        IF current_turn.intent<>request_digest THEN RETURN QUERY SELECT 'conflict'::text,NULL::integer;
        ELSE RETURN QUERY SELECT 'replay'::text,current_turn.generation; END IF;
        RETURN;
    END IF;
    IF action='start' THEN
        IF current_turn.intent<>request_digest OR
           (current_turn.subject_id,current_turn.subject_revision) IS DISTINCT FROM (subject_key,source_key) THEN RETURN QUERY SELECT 'conflict'::text,NULL::integer;
        ELSE RETURN QUERY SELECT 'replay'::text,current_turn.generation; END IF;
        RETURN;
    END IF;
    IF action='status' THEN
        RETURN QUERY SELECT current_turn.state,current_turn.generation;
        RETURN;
    END IF;
    IF expected<>current_turn.generation THEN RETURN QUERY SELECT 'stale'::text,NULL::integer; RETURN; END IF;
    IF action='cancel' AND current_turn.state='cancelled' THEN
        RETURN QUERY SELECT 'cancelled'::text,expected;
        RETURN;
    END IF;
    next_state := CASE
        WHEN action='resume' AND current_turn.state='interrupted' THEN 'active'
        WHEN action='interrupt' AND current_turn.state='active' THEN 'interrupted'
        WHEN action='cancel' AND current_turn.state IN ('active','interrupted') THEN 'cancelled'
        WHEN action='finish' AND current_turn.state='active' THEN 'finished'
        WHEN action='fail' AND current_turn.state='active' THEN 'failed'
    END;
    IF next_state IS NULL THEN RETURN QUERY SELECT 'stale'::text,NULL::integer; RETURN; END IF;
    UPDATE turi_run.turn t SET state=next_state,
        generation=t.generation + CASE WHEN action='resume' THEN 1 ELSE 0 END
        WHERE t.chat=conversation_id AND t.id=turn_id
        RETURNING t.generation INTO generation;
    outcome := CASE WHEN action='resume' THEN 'resumed' ELSE next_state END;
    RETURN NEXT;
END
$$;
REVOKE ALL ON FUNCTION turi_run.transition FROM PUBLIC;
GRANT USAGE ON SCHEMA turi_run TO turas_service;
GRANT EXECUTE ON FUNCTION turi_run.transition TO turas_service;

-- Cursor tokens are random, chat-local and bound to the latest insertion.
-- Scope references are for server-side reauthorization only. Never return text.
CREATE FUNCTION turi_run.history(capability uuid, conversation_id uuid, page uuid)
RETURNS TABLE(turn_id uuid, state text, generation integer, subject_id uuid,
              subject_revision uuid, next_page uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    horizon timestamptz;
    anchor bigint;
    version_no bigint;
    boundary bigint;
    token uuid;
BEGIN
    horizon := turi_run.lock_chat(capability,conversation_id,false);
    IF horizon IS NULL THEN RETURN; END IF;
    SELECT c.revision INTO version_no FROM turi_run.conversation c WHERE c.chat=conversation_id;
    IF page IS NOT NULL THEN
        SELECT t.ordinal INTO anchor FROM turi_run.turn t WHERE t.chat=conversation_id
            AND t.page_token=page AND t.page_revision=version_no;
        IF NOT FOUND THEN RETURN; END IF;
    END IF;
    SELECT t.ordinal INTO boundary FROM turi_run.turn t
        WHERE t.chat=conversation_id AND (anchor IS NULL OR t.ordinal<=anchor)
        ORDER BY t.ordinal DESC OFFSET 20 LIMIT 1;
    IF FOUND THEN
        UPDATE turi_run.turn t SET page_token=CASE WHEN t.page_revision=version_no
            THEN t.page_token ELSE gen_random_uuid() END, page_revision=version_no
            WHERE t.chat=conversation_id AND t.ordinal=boundary RETURNING t.page_token INTO token;
    END IF;
    IF clock_timestamp()>=horizon THEN RETURN; END IF;
    RETURN QUERY SELECT t.id,CASE WHEN t.state IN ('active','interrupted') AND
        t.deadline<=clock_timestamp() THEN 'expired' ELSE t.state END,t.generation,
        t.subject_id,t.subject_revision,token
        FROM turi_run.turn t WHERE t.chat=conversation_id AND (anchor IS NULL OR t.ordinal<=anchor)
        ORDER BY t.ordinal DESC LIMIT 20;
END
$$;
REVOKE ALL ON FUNCTION turi_run.history FROM PUBLIC;
GRANT EXECUTE ON FUNCTION turi_run.history TO turas_service;

-- Only the account envelope exists in the rehearsal. The larger classes
-- are in-memory limit tests and cannot be selected by a caller.
CREATE TABLE turi_run.attempt (
    chat uuid NOT NULL,
    turn_id uuid NOT NULL,
    step text NOT NULL CHECK (step ~ '^[a-z][a-z0-9-]{0,47}$'),
    ordinal integer NOT NULL CHECK (ordinal BETWEEN 1 AND 2),
    ceiling integer NOT NULL CHECK (ceiling BETWEEN 1 AND 250000),
    actual integer CHECK (actual BETWEEN 0 AND ceiling),
    uncertain boolean NOT NULL DEFAULT false,
    CHECK (NOT uncertain OR actual IS NULL),
    PRIMARY KEY (chat,turn_id,step,ordinal),
    FOREIGN KEY (chat,turn_id) REFERENCES turi_run.turn ON DELETE CASCADE
);

CREATE FUNCTION turi_run.charge(capability uuid, conversation_id uuid, request_id uuid,
    expected integer, step_key text, prices integer[], position_no integer, amount integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    horizon timestamptz;
    used bigint;
    held bigint;
BEGIN
    IF expected IS NULL OR expected < 1 OR step_key IS NULL OR step_key !~ '^[a-z][a-z0-9-]{0,47}$'
    THEN RETURN false; END IF;
    horizon := turi_run.lock_chat(capability,conversation_id,false);
    IF horizon IS NULL OR horizon <= clock_timestamp() THEN RETURN false; END IF;
    PERFORM 1 FROM turi_run.turn t WHERE t.chat=conversation_id AND t.id=request_id
        AND t.generation=expected AND t.state='active' AND t.deadline>clock_timestamp() FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;

    IF prices IS NULL THEN
        -- NULL marks an uncertain dispatch. Only a later authoritative cost
        -- can resolve it. A known charge cannot be credited a second time.
        UPDATE turi_run.attempt SET actual=amount, uncertain=(amount IS NULL)
        WHERE chat=conversation_id AND turn_id=request_id AND step=step_key AND ordinal=position_no
          AND actual IS NULL AND ((amount IS NULL AND NOT uncertain) OR amount BETWEEN 0 AND ceiling);
        RETURN FOUND;
    END IF;
    IF position_no IS NOT NULL OR amount IS NOT NULL OR cardinality(prices) NOT BETWEEN 1 AND 2
       OR array_ndims(prices)<>1 OR EXISTS (SELECT FROM unnest(prices) p WHERE p IS NULL OR p NOT BETWEEN 1 AND 250000)
       OR EXISTS (SELECT FROM turi_run.attempt WHERE chat=conversation_id AND turn_id=request_id AND step=step_key)
    THEN RETURN false; END IF;
    SELECT count(*),coalesce(sum(coalesce(actual,ceiling)),0) INTO used,held
        FROM turi_run.attempt WHERE chat=conversation_id AND turn_id=request_id;
    IF used+cardinality(prices)>4 OR held+(SELECT sum(n) FROM unnest(prices) n)>250000
    THEN RETURN false; END IF;
    INSERT INTO turi_run.attempt(chat,turn_id,step,ordinal,ceiling)
        SELECT conversation_id,request_id,step_key,i,n FROM unnest(prices) WITH ORDINALITY AS p(n,i);
    RETURN true;
END
$$;
REVOKE ALL ON FUNCTION turi_run.charge FROM PUBLIC;
GRANT EXECUTE ON FUNCTION turi_run.charge TO turas_service;
