-- Synthetic rehearsal only. No raw service grants. These records are unusable
-- until the trusted coordinator binds them to an authorized active turn.
DO $guard$
BEGIN
 IF current_database() NOT IN ('turas_a','turas_b','turas_rollback')
    OR session_user <> 'turas_migrator' OR current_user <> session_user
    OR current_setting('server_version_num')::integer / 10000 <> 18
    OR to_regclass('knowledge.observation') IS NULL
    OR NOT EXISTS (SELECT FROM customer_data.history WHERE revision=1
       AND digest='2096d6b6342e35838d2f9eca4c2a41d5dcef6bc16576d038ef0565a2580292da')
 THEN RAISE EXCEPTION 'research rehearsal only' USING ERRCODE='42501';
 END IF;
END
$guard$;

ALTER TABLE turi_run.conversation ADD CONSTRAINT conversation_workspace UNIQUE(workspace_id,chat);
ALTER TABLE turi_run.turn ADD CONSTRAINT research_subject UNIQUE(chat,id,subject_id);
CREATE TABLE knowledge.research_check (
 workspace uuid NOT NULL, chat uuid NOT NULL, turn_id uuid NOT NULL,
 scope bytea NOT NULL CHECK(octet_length(scope)=32),
 opened timestamptz NOT NULL DEFAULT clock_timestamp(), expires timestamptz NOT NULL,
 state text NOT NULL DEFAULT 'open' CHECK(state IN ('open','complete','partial','cancelled')),
 CHECK(isfinite(expires) AND expires>opened AND expires<=opened+interval '100 seconds'),
 PRIMARY KEY(workspace,chat,turn_id,scope), UNIQUE(workspace,turn_id),
 FOREIGN KEY(workspace,chat) REFERENCES turi_run.conversation(workspace_id,chat)
    ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(chat,turn_id) REFERENCES turi_run.turn ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
);
CREATE TABLE knowledge.research_attempt (
 workspace uuid NOT NULL, chat uuid NOT NULL, turn_id uuid NOT NULL, scope bytea NOT NULL,
 operation uuid NOT NULL, provider text NOT NULL CHECK(provider IN ('exa','context','embedding','model')),
 ceiling integer NOT NULL CHECK(ceiling BETWEEN 1 AND 2000000),
 actual integer CHECK(actual BETWEEN 0 AND ceiling),
 status text NOT NULL DEFAULT 'reserved' CHECK(status IN ('reserved','unknown','settled')),
 CHECK((status='settled')=(actual IS NOT NULL)),
 PRIMARY KEY(workspace,chat,turn_id,scope,operation),
 FOREIGN KEY(workspace,chat,turn_id,scope) REFERENCES knowledge.research_check ON DELETE CASCADE
);
CREATE TABLE knowledge.research_source (
 workspace uuid NOT NULL, chat uuid NOT NULL, turn_id uuid NOT NULL, scope bytea NOT NULL,
 operation uuid NOT NULL, revision uuid NOT NULL, origin uuid NOT NULL, passage uuid NOT NULL,
 digest bytea NOT NULL CHECK(octet_length(digest)=32),
 checked timestamptz NOT NULL, expires timestamptz NOT NULL, withdrawn timestamptz,
 CHECK(isfinite(checked) AND isfinite(expires) AND checked<expires),
 PRIMARY KEY(workspace,chat,turn_id,scope,revision,passage),
 FOREIGN KEY(workspace,chat,turn_id,scope,operation) REFERENCES knowledge.research_attempt ON DELETE CASCADE
);
-- Public findings remain restricted to the approved scope. They never
-- acquire a customer or enter shared guidance implicitly.
CREATE TABLE knowledge.research_issue (
 workspace uuid NOT NULL, scope bytea NOT NULL CHECK(octet_length(scope)=32),
 id uuid NOT NULL, identity_digest bytea NOT NULL CHECK(octet_length(identity_digest)=32),
 PRIMARY KEY(workspace,scope,id), UNIQUE(workspace,scope,identity_digest)
);
CREATE TABLE knowledge.research_observation (
 workspace uuid NOT NULL, chat uuid NOT NULL, turn_id uuid NOT NULL, scope bytea NOT NULL,
 id uuid NOT NULL, revision uuid NOT NULL, passage uuid NOT NULL,
 public_issue uuid, customer uuid, audience text, customer_observation uuid,
 CHECK((public_issue IS NOT NULL AND customer IS NULL AND audience IS NULL AND customer_observation IS NULL)
 OR (public_issue IS NULL AND customer IS NOT NULL AND audience IS NOT NULL AND customer_observation IS NOT NULL)),
 verified timestamptz NOT NULL CHECK(isfinite(verified)),
 finding bytea NOT NULL CHECK(octet_length(finding)=32),
 status text NOT NULL CHECK(status IN ('affected','mitigated','fixed','disputed','unknown')),
 PRIMARY KEY(workspace,scope,id),
 UNIQUE NULLS NOT DISTINCT(workspace,turn_id,scope,public_issue,customer,customer_observation,revision,finding),
 FOREIGN KEY(workspace,chat,turn_id,scope,revision,passage) REFERENCES knowledge.research_source ON DELETE CASCADE,
 FOREIGN KEY(workspace,scope,public_issue) REFERENCES knowledge.research_issue,
 FOREIGN KEY(chat,turn_id,customer) REFERENCES turi_run.turn(chat,id,subject_id) ON DELETE CASCADE,
 FOREIGN KEY(workspace,customer,customer_observation,audience) REFERENCES knowledge.observation
);
CREATE TABLE knowledge.research_outbox (
 workspace uuid NOT NULL, scope bytea NOT NULL, observation uuid NOT NULL,
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','failed','uncertain','confirmed')),
 PRIMARY KEY(workspace,scope,observation),
 FOREIGN KEY(workspace,scope,observation) REFERENCES knowledge.research_observation ON DELETE CASCADE
);
