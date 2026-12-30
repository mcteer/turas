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
    generation integer NOT NULL DEFAULT 1 CHECK (generation > 0),
    state text NOT NULL CHECK (state IN ('active','interrupted','cancelled','finished','failed','expired')),
    deadline timestamptz NOT NULL CHECK (isfinite(deadline)),
    PRIMARY KEY (chat,id),
    UNIQUE (chat,ordinal)
);
CREATE UNIQUE INDEX one_live_turn ON turi_run.turn(chat) WHERE state IN ('active','interrupted');

-- No direct relation access. Lock a conversation before its turn, including
-- for cancellation and recovery. No provider call may hold this lock.
CREATE FUNCTION turi_run.transition(
    capability uuid, conversation_id uuid, turn_id uuid, action text,
    request_digest bytea, expected integer
) RETURNS TABLE(outcome text, generation integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    caller turi_run.binding%ROWTYPE;
    owner turi_run.conversation%ROWTYPE;
    current_turn turi_run.turn%ROWTYPE;
    next_state text;
BEGIN
    IF session_user <> 'turas_service' OR current_database() NOT IN ('turas_a','turas_b')
       OR conversation_id IS NULL OR turn_id IS NULL OR action IS NULL
       OR action NOT IN ('start','status','interrupt','resume','cancel','finish','fail')
       OR (action = 'start' AND (request_digest IS NULL OR octet_length(request_digest) <> 32))
       OR (action <> 'start' AND request_digest IS NOT NULL)
       OR (action IN ('start','status') AND expected IS NOT NULL)
       OR (action NOT IN ('start','status') AND (expected IS NULL OR expected < 1))
    THEN RETURN; END IF;
    SELECT * INTO caller FROM turi_run.binding b
        WHERE b.token_hash = sha256(uuid_send(capability)) AND b.expires > clock_timestamp()
        FOR SHARE;
    IF NOT FOUND THEN RETURN; END IF;
    -- The validated binding, never a caller-provided setting, selects 002's run.
    PERFORM set_config('turas.run',caller.run_id::text,true);
    PERFORM 1 FROM customer_data.membership m
        JOIN customer_data.workspace w ON (w.run_id,w.id)=(m.run_id,m.workspace_id)
        WHERE w.state='active' AND (m.run_id,m.workspace_id,m.principal_id,m.access_version) =
              (caller.run_id,caller.workspace_id,caller.principal_id,caller.access_version)
          AND m.state='active' FOR SHARE;
    IF NOT FOUND THEN RETURN; END IF;
    IF action='start' THEN
        INSERT INTO turi_run.conversation
            VALUES (conversation_id,caller.run_id,caller.workspace_id,caller.principal_id,
                    caller.access_version,caller.expires)
            ON CONFLICT DO NOTHING;
    END IF;
    SELECT * INTO owner FROM turi_run.conversation c
        WHERE (c.chat,c.run_id,c.workspace_id,c.principal_id,c.epoch) =
              (conversation_id,caller.run_id,caller.workspace_id,caller.principal_id,caller.access_version)
        FOR UPDATE;
    IF NOT FOUND OR least(caller.expires,owner.expires) <= clock_timestamp() THEN RETURN; END IF;
    UPDATE turi_run.turn t SET state='expired'
        WHERE t.chat=conversation_id AND t.state IN ('active','interrupted')
          AND t.deadline<=clock_timestamp();
    SELECT * INTO current_turn FROM turi_run.turn t
        WHERE t.chat=conversation_id AND t.id=turn_id FOR UPDATE;
    IF NOT FOUND THEN
        IF action<>'start' THEN RETURN; END IF;
        IF EXISTS (SELECT FROM turi_run.turn t WHERE t.chat=conversation_id AND t.state IN ('active','interrupted'))
        THEN RETURN QUERY SELECT 'busy'::text,NULL::integer; RETURN; END IF;
        INSERT INTO turi_run.turn(chat,id,intent,state,deadline)
            VALUES (conversation_id,turn_id,request_digest,'active',
                least(caller.expires,owner.expires,clock_timestamp()+interval '20 seconds'));
        RETURN QUERY SELECT 'started'::text,1;
        RETURN;
    END IF;
    IF action='start' THEN
        IF current_turn.intent<>request_digest THEN RETURN QUERY SELECT 'conflict'::text,NULL::integer;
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
