-- Isolated knowledge-v1. No hosted grants or changes to customer_data.
DO $guard$
BEGIN
 IF current_database() NOT IN ('turas_a','turas_b','turas_rollback')
    OR session_user <> 'turas_migrator' OR current_user <> session_user
    OR current_setting('server_version_num')::integer / 10000 <> 18
    OR to_regclass('turi_run.binding') IS NULL
    OR NOT EXISTS (SELECT FROM pg_extension WHERE extname='vector' AND extversion='0.8.7'
                   AND extnamespace='public'::regnamespace)
    OR NOT EXISTS (SELECT FROM customer_data.history WHERE revision=1
       AND digest='2096d6b6342e35838d2f9eca4c2a41d5dcef6bc16576d038ef0565a2580292da')
 THEN RAISE EXCEPTION 'knowledge rehearsal only' USING ERRCODE='42501';
 END IF;
END
$guard$;
CREATE SCHEMA knowledge;
REVOKE ALL ON SCHEMA knowledge FROM PUBLIC;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- Shared rows use the workspace as the scope key. Audience distinguishes
-- that space even if a customer happens to have the same identifier.
CREATE TABLE knowledge.series (
 workspace uuid NOT NULL, id uuid NOT NULL, customer uuid,
 run_id uuid NOT NULL DEFAULT customer_data.current_run(),
 audience text NOT NULL CHECK (audience IN ('delivery','internal','shared')),
 scope uuid GENERATED ALWAYS AS (coalesce(customer,workspace)) STORED,
 CHECK ((customer IS NULL)=(audience='shared')),
 PRIMARY KEY(workspace,id), UNIQUE(workspace,id,scope,audience),
 FOREIGN KEY(run_id,workspace) REFERENCES customer_data.workspace(run_id,id) DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(workspace,customer) REFERENCES customer_data.customer(workspace_id,id) DEFERRABLE INITIALLY DEFERRED
);
CREATE TABLE knowledge.revision (
 workspace uuid NOT NULL, id uuid NOT NULL, series uuid NOT NULL,
 customer uuid, audience text NOT NULL, author uuid NOT NULL,
 scope uuid GENERATED ALWAYS AS (coalesce(customer,workspace)) STORED,
 predecessor uuid, category text NOT NULL DEFAULT 'process',
 body text NOT NULL CHECK (btrim(body)<>'' AND length(body)<=16000),
 digest bytea NOT NULL CHECK(digest=sha256(convert_to(body,'UTF8'))),
 observed timestamptz NOT NULL DEFAULT clock_timestamp(), checked timestamptz,
 expires timestamptz, reason text,
 state text NOT NULL CHECK (state IN ('pending','returned','preparing','active','replaced','suspended','removed')),
 PRIMARY KEY(workspace,id), UNIQUE(workspace,id,series),
 UNIQUE(workspace,id,scope,audience), UNIQUE(workspace,id,digest,audience),
 CHECK ((customer IS NULL)=(audience='shared')),
 FOREIGN KEY(workspace,series,scope,audience) REFERENCES knowledge.series(workspace,id,scope,audience),
 FOREIGN KEY(workspace,predecessor,series) REFERENCES knowledge.revision(workspace,id,series),
 FOREIGN KEY(workspace,author) REFERENCES customer_data.membership(workspace_id,id) DEFERRABLE INITIALLY DEFERRED
);
CREATE UNIQUE INDEX one_active ON knowledge.revision(workspace,series) WHERE state='active';
CREATE TABLE knowledge.decision (
 workspace uuid NOT NULL, id uuid NOT NULL, revision uuid NOT NULL, digest bytea NOT NULL,
 audience text NOT NULL, actor uuid NOT NULL, policy integer NOT NULL CHECK(policy>0),
 action text NOT NULL CHECK(action IN ('approve','remove','return')),
 reason text NOT NULL CHECK (length(reason)<=800 AND (action='approve' OR btrim(reason)<>'')),
 decided timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(workspace,id), UNIQUE(workspace,id,revision,audience,action),
 FOREIGN KEY(workspace,actor) REFERENCES customer_data.membership(workspace_id,id),
 FOREIGN KEY(workspace,revision,digest,audience) REFERENCES knowledge.revision(workspace,id,digest,audience)
);
CREATE TABLE knowledge.publication (
 workspace uuid NOT NULL, id uuid NOT NULL, revision uuid NOT NULL, decision uuid NOT NULL,
 audience text NOT NULL CHECK(audience='shared'), action text NOT NULL DEFAULT 'approve' CHECK(action='approve'),
 PRIMARY KEY(workspace,id), UNIQUE(workspace,id,revision,audience),
 FOREIGN KEY(workspace,decision,revision,audience,action) REFERENCES knowledge.decision(workspace,id,revision,audience,action)
);
CREATE TABLE knowledge.issue (
 workspace uuid NOT NULL, customer uuid NOT NULL, id uuid NOT NULL,
 audience text NOT NULL CHECK(audience IN ('delivery','internal')),
 vendor text NOT NULL, component text NOT NULL, issue_key text NOT NULL, conditions text NOT NULL,
 PRIMARY KEY(workspace,customer,id,audience),
 UNIQUE(workspace,customer,audience,vendor,component,issue_key,conditions),
 FOREIGN KEY(workspace,customer) REFERENCES customer_data.customer(workspace_id,id)
);
CREATE TABLE knowledge.discovery (
 workspace uuid NOT NULL, customer uuid NOT NULL, turn uuid NOT NULL, scope_digest bytea NOT NULL,
 coverage text NOT NULL, checked timestamptz NOT NULL, gaps text[] NOT NULL,
 PRIMARY KEY(workspace,customer,turn,scope_digest),
 FOREIGN KEY(workspace,customer) REFERENCES customer_data.customer(workspace_id,id)
);
CREATE TABLE knowledge.observation (
 workspace uuid NOT NULL, customer uuid NOT NULL, id uuid NOT NULL, audience text NOT NULL,
 issue uuid NOT NULL, turn uuid NOT NULL, scope_digest bytea NOT NULL,
 affected text NOT NULL, mitigation text, status text NOT NULL, verified timestamptz, support uuid NOT NULL,
 PRIMARY KEY(workspace,customer,id,audience),
 FOREIGN KEY(workspace,customer,issue,audience) REFERENCES knowledge.issue,
 FOREIGN KEY(workspace,customer,turn,scope_digest) REFERENCES knowledge.discovery,
 FOREIGN KEY(workspace,customer,support) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,id)
);
CREATE TABLE knowledge.source (
 workspace uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), customer uuid,
 scope uuid GENERATED ALWAYS AS (coalesce(customer,workspace)) STORED,
 audience text NOT NULL CHECK(audience IN ('delivery','internal','shared')),
 evidence uuid, observation uuid, revision uuid, publication uuid,
 epoch bigint NOT NULL DEFAULT 1 CHECK(epoch>0), active boolean NOT NULL DEFAULT false,
 PRIMARY KEY(workspace,id), UNIQUE(workspace,revision),
 CHECK (num_nonnulls(evidence,observation,revision)=1),
 CHECK ((customer IS NULL)=(audience='shared') AND (publication IS NOT NULL)=(audience='shared')),
 CHECK (publication IS NULL OR revision IS NOT NULL),
 FOREIGN KEY(workspace,customer,evidence) REFERENCES customer_data.evidence_revision(workspace_id,customer_id,id),
 FOREIGN KEY(workspace,customer,observation,audience) REFERENCES knowledge.observation,
 FOREIGN KEY(workspace,revision,scope,audience) REFERENCES knowledge.revision(workspace,id,scope,audience),
 FOREIGN KEY(workspace,publication,revision,audience) REFERENCES knowledge.publication(workspace,id,revision,audience)
);
CREATE TABLE knowledge.dependency (
 workspace uuid NOT NULL, source uuid NOT NULL, epoch bigint NOT NULL CHECK(epoch>0),
 consumer uuid NOT NULL, kind text NOT NULL CHECK(kind IN ('publication','draft','export')),
 stale boolean NOT NULL DEFAULT false,
 PRIMARY KEY(workspace,source,consumer,kind), CHECK(source<>consumer),
 FOREIGN KEY(workspace,source) REFERENCES knowledge.source
);
CREATE TABLE knowledge.operation (
 workspace uuid NOT NULL, actor uuid NOT NULL, key uuid NOT NULL, digest bytea NOT NULL CHECK(octet_length(digest)=32),
 action text NOT NULL, revision uuid NOT NULL, receipt uuid NOT NULL UNIQUE,
 recorded timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(workspace,actor,key),
 FOREIGN KEY(workspace,actor) REFERENCES customer_data.membership(workspace_id,id),
 FOREIGN KEY(workspace,revision) REFERENCES knowledge.revision
);
CREATE TABLE knowledge.outbox (
 receipt uuid NOT NULL REFERENCES knowledge.operation(receipt), effect text NOT NULL,
 delivered timestamptz, PRIMARY KEY(receipt,effect)
);
CREATE TABLE knowledge.generation (
 workspace uuid NOT NULL REFERENCES customer_data.workspace(id), id uuid NOT NULL,
 model text NOT NULL, width integer NOT NULL CHECK(width=1536), metric text NOT NULL CHECK(metric='cosine'),
 tokenizer text NOT NULL, parser text NOT NULL, ranking text NOT NULL, floor real NOT NULL CHECK(floor BETWEEN -1 AND 1),
 watermark bigint NOT NULL, state text NOT NULL CHECK(state IN ('building','active','retired')),
 PRIMARY KEY(workspace,id)
);
CREATE UNIQUE INDEX one_generation ON knowledge.generation(workspace) WHERE state='active';
CREATE TABLE knowledge.passage (
 workspace uuid NOT NULL, generation uuid NOT NULL, id uuid NOT NULL,
 source uuid NOT NULL, epoch bigint NOT NULL, ordinal integer NOT NULL CHECK(ordinal>0),
 body text NOT NULL CHECK(length(body) BETWEEN 1 AND 2000), digest bytea NOT NULL CHECK(octet_length(digest)=32),
 locators jsonb NOT NULL CHECK(jsonb_typeof(locators)='array' AND jsonb_array_length(locators)>0),
 PRIMARY KEY(workspace,generation,id), UNIQUE(workspace,generation,source,ordinal),
 UNIQUE(workspace,generation,id,source,epoch,digest),
 FOREIGN KEY(workspace,generation) REFERENCES knowledge.generation,
 FOREIGN KEY(workspace,source) REFERENCES knowledge.source
);
CREATE INDEX passage_words ON knowledge.passage USING gin(to_tsvector('simple'::regconfig,body));
CREATE TABLE knowledge.job (
 workspace uuid NOT NULL, generation uuid NOT NULL, passage uuid NOT NULL, source uuid NOT NULL,
 epoch bigint NOT NULL, digest bytea NOT NULL, fence bigint NOT NULL DEFAULT 0,
 state text NOT NULL CHECK(state IN ('queued','leased','sent','unknown','done','quarantined','obsolete')),
 due timestamptz NOT NULL, destination text NOT NULL, policy integer NOT NULL,
 PRIMARY KEY(workspace,generation,passage),
 FOREIGN KEY(workspace,generation,passage,source,epoch,digest)
 REFERENCES knowledge.passage(workspace,generation,id,source,epoch,digest) ON DELETE CASCADE
);
CREATE TABLE knowledge.attempt (
 workspace uuid NOT NULL, generation uuid NOT NULL, passage uuid NOT NULL, fence bigint NOT NULL,
 intent uuid NOT NULL UNIQUE, receipt uuid, usage_micros bigint CHECK(usage_micros>=0),
 PRIMARY KEY(workspace,generation,passage,fence),
 FOREIGN KEY(workspace,generation) REFERENCES knowledge.generation
);
CREATE TABLE knowledge.embedding (
 workspace uuid NOT NULL, generation uuid NOT NULL, passage uuid NOT NULL, source uuid NOT NULL,
 epoch bigint NOT NULL, digest bytea NOT NULL, value public.vector(1536) NOT NULL,
 CHECK(public.vector_norm(value)>0),
 PRIMARY KEY(workspace,generation,passage),
 FOREIGN KEY(workspace,generation,passage,source,epoch,digest)
 REFERENCES knowledge.passage(workspace,generation,id,source,epoch,digest) ON DELETE CASCADE
);

-- Reuse the supervisor-issued capability. An account ID is a requested
-- restriction only. Neither request fields nor ambient settings select an actor.
CREATE FUNCTION knowledge.authority(capability uuid, requested uuid)
RETURNS TABLE(workspace uuid, actor uuid, principal uuid, kind text, policy integer,
              access_version integer, expires timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
 caller turi_run.binding%ROWTYPE;
 member customer_data.membership%ROWTYPE;
 deadline timestamptz;
 revision integer;
BEGIN
 IF session_user <> 'turas_service' OR current_user <> 'turas_migrator'
    OR current_database() NOT IN ('turas_a','turas_b') THEN RETURN; END IF;
 SELECT * INTO caller FROM turi_run.binding b
 WHERE b.token_hash=sha256(uuid_send(capability)) AND b.expires>clock_timestamp() FOR SHARE;
 IF NOT FOUND THEN RETURN; END IF;
 PERFORM set_config('turas.run',caller.run_id::text,true);
 SELECT m.* INTO member FROM customer_data.membership m
 JOIN customer_data.principal p ON (p.run_id,p.id)=(m.run_id,m.principal_id)
 WHERE (m.run_id,m.workspace_id,m.principal_id,m.access_version)=
       (caller.run_id,caller.workspace_id,caller.principal_id,caller.access_version)
 AND m.state='active' FOR SHARE;
 IF NOT FOUND THEN RETURN; END IF;
 SELECT w.policy_revision INTO revision FROM customer_data.workspace w
 JOIN customer_data.customer c ON (c.run_id,c.workspace_id)=(w.run_id,w.id)
 WHERE (w.run_id,w.id)=(caller.run_id,caller.workspace_id)
 AND w.state='active' AND c.id=requested AND c.lifecycle<>'inactive' FOR SHARE;
 IF NOT FOUND THEN RETURN; END IF;
 deadline:=caller.expires;
 IF member.role='Partner' THEN
   SELECT least(caller.expires,r.valid_to) INTO deadline
   FROM customer_data.customer_assignment a
   JOIN customer_data.customer_assignment_revision r ON
   (r.workspace_id,r.customer_id,r.parent_id,r.id)=(a.workspace_id,a.customer_id,a.id,a.head_revision_id)
   WHERE (a.workspace_id,a.customer_id,a.membership_id)=(caller.workspace_id,requested,member.id)
   AND r.purpose='delivery' AND r.revoked_at IS NULL AND r.valid_from<=clock_timestamp()
   AND (r.valid_to IS NULL OR r.valid_to>clock_timestamp()) FOR SHARE;
   IF NOT FOUND THEN RETURN; END IF;
 END IF;
 IF deadline>clock_timestamp() THEN
   RETURN QUERY SELECT caller.workspace_id,member.id,caller.principal_id,member.role,
                       revision,caller.access_version,deadline;
 END IF;
END $$;
REVOKE ALL ON FUNCTION knowledge.authority(uuid,uuid) FROM PUBLIC;
GRANT USAGE ON SCHEMA knowledge TO turas_service;
GRANT EXECUTE ON FUNCTION knowledge.authority(uuid,uuid) TO turas_service;
