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
 workspace uuid NOT NULL REFERENCES customer_data.workspace(id) DEFERRABLE INITIALLY DEFERRED, id uuid NOT NULL,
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
 basis bytea NOT NULL CHECK(octet_length(basis)=32), CHECK(digest=sha256(convert_to(body,'UTF8'))),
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

-- Private submission scope survives sanitization of a shared proposal.
ALTER TABLE knowledge.operation
 ADD COLUMN subject uuid NOT NULL,
 ADD COLUMN policy integer NOT NULL CHECK(policy>0),
 ADD COLUMN access_version integer NOT NULL CHECK(access_version>0),
 ADD FOREIGN KEY(workspace,subject) REFERENCES customer_data.customer(workspace_id,id);
ALTER TABLE knowledge.revision
 ADD COLUMN support uuid,
 ADD COLUMN support_epoch bigint,
 ADD FOREIGN KEY(workspace,support) REFERENCES knowledge.source(workspace,id),
 ADD CHECK((support IS NULL)=(support_epoch IS NULL)),
 ADD COLUMN origin text NOT NULL DEFAULT 'original' CHECK(origin IN ('original','relayed','research')),
 ADD COLUMN number integer NOT NULL DEFAULT 1 CHECK(number>0),
 ADD UNIQUE(workspace,series,number),
 ADD CHECK(isfinite(observed) AND (checked IS NULL OR isfinite(checked)) AND (expires IS NULL OR isfinite(expires)));

-- One transaction lock serializes a submitter's retries. A submitted key is never
-- interpreted as authority to inspect another person's submission.
CREATE FUNCTION knowledge.submit(capability uuid, requested uuid, intent uuid,
    channel text, label text, content text, seen timestamptz, prior uuid, poll boolean, evidence_id uuid DEFAULT NULL)
RETURNS TABLE(receipt uuid,audience text,policy integer,access integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
 caller record;
 existing knowledge.operation%ROWTYPE;
 older knowledge.revision%ROWTYPE;
 fingerprint bytea;
 parent uuid:=gen_random_uuid();
 item uuid:=gen_random_uuid();
 ack uuid:=gen_random_uuid();
 customer_key uuid;
 next_number integer:=1;
 initial text;
 basis knowledge.source%ROWTYPE;
BEGIN
 IF intent IS NULL OR poll IS NULL THEN RETURN; END IF;
 SELECT * INTO caller FROM knowledge.authority(capability,requested);
 IF NOT FOUND THEN RETURN; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(caller.actor::text,0));
 IF NOT poll THEN
   IF channel IS NULL OR channel NOT IN ('internal','delivery','shared')
      OR (caller.kind='Partner' AND channel<>'delivery')
      OR content IS NULL OR length(content)>16000 OR content !~ '[^[:space:]]'
      OR label IS NULL OR length(label)>80 OR label !~ '[^[:space:]]'
      OR seen IS NULL OR NOT isfinite(seen) OR seen>clock_timestamp() THEN RETURN; END IF;
   fingerprint:=sha256(convert_to(jsonb_build_array(requested,channel,label,content,extract(epoch from seen),prior,evidence_id)::text,'UTF8'));
 END IF;
 SELECT * INTO existing FROM knowledge.operation o WHERE
 (o.workspace,o.actor,o.key)=(caller.workspace,caller.actor,intent);
 IF FOUND THEN
   IF existing.action<>'contribute' OR existing.subject<>requested OR existing.policy<>caller.policy
      OR existing.access_version<>caller.access_version OR (NOT poll AND existing.digest<>fingerprint)
   THEN RETURN; END IF;
   RETURN QUERY SELECT existing.receipt,r.audience,existing.policy,existing.access_version
    FROM knowledge.revision r WHERE (r.workspace,r.id)=(existing.workspace,existing.revision)
    AND (caller.kind<>'Partner' OR r.audience='delivery') AND caller.expires>clock_timestamp();
   RETURN;
 END IF;
 IF poll THEN RETURN; END IF;
 IF channel<>'shared' THEN
   IF evidence_id IS NOT NULL THEN RETURN; END IF;
   customer_key:=requested;
 ELSE
   -- The new body is an independently authored projection for human review.
   -- The original stays in the private series, including its category.
   SELECT s.* INTO basis FROM knowledge.source s JOIN knowledge.revision r
     ON (r.workspace,r.id)=(s.workspace,s.revision)
    WHERE (s.workspace,s.revision,s.customer)=(caller.workspace,evidence_id,requested)
     AND s.active AND r.state='active' AND (r.expires IS NULL OR r.expires>clock_timestamp())
     AND normalize(btrim(r.body),NFC)<>normalize(btrim(content),NFC)
    FOR SHARE OF s,r;
   IF NOT FOUND THEN RETURN; END IF;
 END IF;
 IF prior IS NOT NULL THEN
   SELECT r.* INTO older FROM knowledge.revision r JOIN knowledge.operation o
     ON (o.workspace,o.revision)=(r.workspace,r.id)
    WHERE (r.workspace,r.id,r.audience,o.subject,o.action)=(caller.workspace,prior,channel,requested,'contribute')
      AND (r.state='active' OR (r.state='returned' AND r.author=caller.actor))
    FOR UPDATE OF r;
   IF NOT FOUND OR EXISTS(SELECT FROM knowledge.revision r WHERE
     (r.workspace,r.series)=(caller.workspace,older.series) AND r.number>older.number)
   THEN RETURN; END IF;
   parent:=older.series;
   next_number:=older.number+1;
 ELSE
   INSERT INTO knowledge.series(workspace,id,customer,audience)
   VALUES(caller.workspace,parent,customer_key,channel);
 END IF;
 -- Browser submissions have no independent proof of authorship. Route them
 -- through intake even when an Admin relays another person's material.
 initial:='pending';
 INSERT INTO knowledge.revision(workspace,id,series,customer,audience,author,predecessor,
    category,body,digest,observed,state,number,support,support_epoch,origin)
 VALUES(caller.workspace,item,parent,customer_key,channel,caller.actor,prior,
    label,content,sha256(convert_to(content,'UTF8')),seen,initial,next_number,basis.id,basis.epoch,'relayed');
 INSERT INTO knowledge.operation(workspace,actor,key,digest,action,revision,receipt,subject,policy,access_version)
 VALUES(caller.workspace,caller.actor,intent,fingerprint,'contribute',item,ack,requested,caller.policy,caller.access_version);
 INSERT INTO knowledge.outbox(receipt,effect) VALUES(ack,initial);
 IF caller.expires<=clock_timestamp() THEN RAISE EXCEPTION 'expired capability' USING ERRCODE='42501'; END IF;
 RETURN QUERY SELECT ack,channel,caller.policy,caller.access_version;
END $$;
REVOKE ALL ON FUNCTION knowledge.submit FROM PUBLIC;
GRANT EXECUTE ON FUNCTION knowledge.submit TO turas_service;

ALTER TABLE knowledge.discovery ADD COLUMN request_hash bytea NOT NULL CHECK(octet_length(request_hash)=32);
ALTER TABLE knowledge.observation
 ADD COLUMN support_digest bytea NOT NULL CHECK(octet_length(support_digest)=32),
 ADD UNIQUE(workspace,customer,turn,scope_digest,issue),
 ADD CHECK(status IN ('lead','verified','withdrawn'));
CREATE UNIQUE INDEX one_observation_source ON knowledge.source(workspace,observation);

-- Invoker rights. Only locked, migration-owned operations can read evidence.
CREATE FUNCTION knowledge.supported(w uuid,c uuid,ref uuid,hash bytea,channel text)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(
 SELECT FROM customer_data.evidence_revision r
 JOIN customer_data.evidence e ON (e.workspace_id,e.customer_id,e.id,e.head_revision_id)=
  (r.workspace_id,r.customer_id,r.parent_id,r.id)
 JOIN customer_data.capability_scope sc ON (sc.workspace_id,sc.customer_id,sc.id,sc.head_revision_id)=
  (r.workspace_id,r.customer_id,r.scope_id,r.scope_revision_id)
 JOIN LATERAL (SELECT s.state,s.approved_audience,s.effective_at FROM customer_data.evidence_state s
  WHERE (s.workspace_id,s.customer_id,s.revision_id)=(w,c,ref) ORDER BY s.generation DESC LIMIT 1) latest ON true
 WHERE (r.workspace_id,r.customer_id,r.id,r.audience)=(w,c,ref,channel)
 AND decode(r.content_digest,'hex')=hash AND latest.state='admitted'
 AND latest.approved_audience=channel AND latest.effective_at<=clock_timestamp()
 AND (r.expires_at IS NULL OR r.expires_at>clock_timestamp())
 AND NOT EXISTS(SELECT FROM customer_data.evidence_tombstone t
  WHERE (t.workspace_id,t.customer_id,t.revision_id)=(w,c,ref)))
$$;
REVOKE ALL ON FUNCTION knowledge.supported FROM PUBLIC;

CREATE FUNCTION knowledge.discover(capability uuid,requested uuid,turn_id uuid,
 supplier text,product text,context_key text,identifier text,affected_version text,
 remedy text,ref uuid,ref_digest text)
RETURNS TABLE(issue uuid,observation uuid,coverage text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
 caller record; w uuid; scope_hash bytea; payload bytea; previous knowledge.discovery%ROWTYPE;
 problem uuid; sample uuid; source_id uuid; gen uuid; content text; hashed bytea; allowed boolean;
BEGIN
 SELECT * INTO caller FROM knowledge.authority(capability,requested);
 IF NOT FOUND OR caller.kind<>'Admin' OR turn_id IS NULL OR ref IS NULL OR ref_digest IS NULL
 OR ref_digest !~ '^[0-9a-f]{64}$' OR EXISTS(SELECT FROM unnest(ARRAY[supplier,product,context_key,identifier,affected_version,remedy]) AS fields(v)
 WHERE v IS NULL OR length(v)>512 OR btrim(v)='') THEN RETURN; END IF;
 w:=caller.workspace;
 scope_hash:=sha256(convert_to(jsonb_build_array(caller.principal,caller.access_version,caller.policy,
 requested,supplier,product,context_key)::text,'UTF8'));
 payload:=sha256(convert_to(jsonb_build_array(identifier,affected_version,remedy,ref,ref_digest)::text,'UTF8'));
 PERFORM pg_advisory_xact_lock(hashtextextended(turn_id::text,1));
 IF caller.expires<=clock_timestamp() THEN RETURN; END IF;
 allowed:=knowledge.supported(w,requested,ref,decode(ref_digest,'hex'),'delivery');
 SELECT * INTO previous FROM knowledge.discovery d WHERE
  (d.workspace,d.customer,d.turn,d.scope_digest)=(w,requested,turn_id,scope_hash);
 IF FOUND THEN
   IF caller.expires<=clock_timestamp() OR previous.request_hash<>payload OR (previous.coverage='complete' AND NOT allowed) THEN RETURN; END IF;
   RETURN QUERY SELECT o.issue,o.id,previous.coverage FROM knowledge.discovery d
    LEFT JOIN knowledge.observation o USING(workspace,customer,turn,scope_digest)
    WHERE (d.workspace,d.customer,d.turn,d.scope_digest)=(w,requested,turn_id,scope_hash);
   RETURN;
 END IF;
 INSERT INTO knowledge.discovery(workspace,customer,turn,scope_digest,request_hash,coverage,checked,gaps)
 VALUES(w,requested,turn_id,scope_hash,payload,CASE WHEN allowed THEN 'complete' ELSE 'gap' END,
 clock_timestamp(),CASE WHEN allowed THEN ARRAY[]::text[] ELSE ARRAY['missing support'] END);
 IF caller.expires<=clock_timestamp() THEN RAISE EXCEPTION 'expired capability'; END IF;
 IF NOT allowed THEN RETURN QUERY SELECT NULL::uuid,NULL::uuid,'gap'::text; RETURN; END IF;
 INSERT INTO knowledge.issue(workspace,customer,id,audience,vendor,component,issue_key,conditions)
 VALUES(w,requested,gen_random_uuid(),'delivery',supplier,product,identifier,context_key)
 ON CONFLICT(workspace,customer,audience,vendor,component,issue_key,conditions)
 DO UPDATE SET issue_key=excluded.issue_key RETURNING id INTO problem;
 sample:=gen_random_uuid();
 -- A reference alone cannot prove that the claimed issue applies.
 INSERT INTO knowledge.observation(workspace,customer,id,audience,issue,turn,scope_digest,affected,
 mitigation,status,support,support_digest)
 VALUES(w,requested,sample,'delivery',problem,turn_id,scope_hash,affected_version,remedy,'lead',ref,decode(ref_digest,'hex'));
 INSERT INTO knowledge.source(workspace,customer,audience,observation,active)
 VALUES(w,requested,'delivery',sample,true) RETURNING id INTO source_id;
 INSERT INTO knowledge.generation(workspace,id,model,width,metric,tokenizer,parser,ranking,floor,watermark,state)
 VALUES(w,gen_random_uuid(),'openai/text-embedding-3-small',1536,'cosine','cl100k_base','unit-v1','rrf',0.45,1,'active')
 ON CONFLICT(workspace) WHERE state='active' DO NOTHING;
 SELECT g.id INTO STRICT gen FROM knowledge.generation g WHERE g.workspace=w AND g.state='active' FOR SHARE;
 content:=concat_ws(' ',identifier,product,affected_version);
 IF octet_length(content)>512 OR content<>normalize(content,NFC) THEN RAISE EXCEPTION 'unsupported issue projection'; END IF;
 hashed:=sha256(convert_to(content,'UTF8'));
 INSERT INTO knowledge.passage(workspace,generation,id,source,epoch,ordinal,body,digest,basis,locators)
 VALUES(w,gen,sample,source_id,1,1,content,hashed,payload,jsonb_build_array(jsonb_build_object('unit',sample,'start',0,'end',length(content),'path',ARRAY['lead'])));
 INSERT INTO knowledge.job(workspace,generation,passage,source,epoch,digest,state,due,destination,policy)
 VALUES(w,gen,sample,source_id,1,hashed,'queued',clock_timestamp(),'isolated',caller.policy);
 IF caller.expires<=clock_timestamp() THEN RAISE EXCEPTION 'expired capability'; END IF;
 RETURN QUERY SELECT problem,sample,'complete'::text;
END $$;
REVOKE ALL ON FUNCTION knowledge.discover FROM PUBLIC;
GRANT EXECUTE ON FUNCTION knowledge.discover TO turas_service;

CREATE FUNCTION knowledge.find_issue(capability uuid, requested uuid, term text, version_key text)
RETURNS TABLE(issue uuid,observations integer,receipts integer,status text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE caller record;
BEGIN
 SELECT * INTO caller FROM knowledge.authority(capability,requested);
 IF NOT FOUND OR length(btrim(term)) NOT BETWEEN 1 AND 512 OR length(btrim(version_key)) NOT BETWEEN 1 AND 512 THEN RETURN; END IF;
 RETURN QUERY SELECT i.id,count(DISTINCT o.id)::integer,count(DISTINCT (o.turn,o.scope_digest))::integer,
 CASE WHEN bool_and(o.status='verified' AND o.verified IS NOT NULL) THEN 'verified' ELSE 'lead' END
 FROM knowledge.issue i JOIN knowledge.observation o
 ON (i.workspace,i.customer,i.id,i.audience)=(o.workspace,o.customer,o.issue,o.audience)
 JOIN knowledge.source s ON (s.workspace,s.customer,s.observation,s.audience)=(o.workspace,o.customer,o.id,o.audience)
 WHERE (i.workspace,i.customer,i.audience,o.affected)=(caller.workspace,requested,'delivery',version_key)
 AND s.active AND o.status<>'withdrawn' AND caller.expires>clock_timestamp()
 AND knowledge.supported(o.workspace,o.customer,o.support,o.support_digest,o.audience)
 AND (i.issue_key=term OR to_tsvector('simple',i.component||' '||i.conditions) @@ plainto_tsquery('simple',term))
 GROUP BY i.id ORDER BY i.id LIMIT 30;
END $$;
REVOKE ALL ON FUNCTION knowledge.find_issue FROM PUBLIC;
GRANT EXECUTE ON FUNCTION knowledge.find_issue TO turas_service;

ALTER TABLE knowledge.attempt
 ADD COLUMN started timestamptz NOT NULL DEFAULT clock_timestamp(),
 ADD COLUMN finished timestamptz,
 ADD COLUMN outcome text CHECK(outcome IN ('success','transient','permanent','unknown','obsolete')),
 ADD UNIQUE(receipt);
ALTER TABLE knowledge.job ADD COLUMN lease_until timestamptz,
 ADD COLUMN dispatches integer NOT NULL DEFAULT 0 CHECK(dispatches BETWEEN 0 AND 4);
CREATE INDEX waiting_jobs ON knowledge.job(workspace,generation,due) WHERE state IN ('queued','leased');

-- Exact distances only within a freshly authorized customer/audience or a
-- separately published shared projection. No intermediate origin identifiers.
CREATE FUNCTION knowledge.search(capability uuid, requested uuid, channel text,
 active_generation uuid, terms text, query_vector text, identifiers text[])
RETURNS TABLE(id uuid,revision uuid,body text,keys text[],lexical real,semantic double precision,citation jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE caller record; probe public.vector(1536); words tsquery;
BEGIN
 SELECT * INTO caller FROM knowledge.authority(capability,requested);
 IF NOT FOUND OR channel NOT IN ('delivery','internal','shared')
 OR (caller.kind='Partner' AND channel='internal')
 OR length(terms)>500 OR cardinality(identifiers)>30 OR terms IS NULL OR identifiers IS NULL
 THEN RETURN; END IF;
 IF query_vector IS NOT NULL AND octet_length(query_vector)<=65536 THEN
   BEGIN
    probe:=query_vector::public.vector(1536);
    IF public.vector_norm(probe)=0 THEN probe:=NULL; END IF;
   EXCEPTION WHEN data_exception THEN probe:=NULL;
   END;
 END IF;
 SELECT to_tsquery('simple',string_agg(quote_literal(t),' | ')) INTO words
 FROM unnest(tsvector_to_array(to_tsvector('simple',terms))) AS tokens(t);
 RETURN QUERY WITH permitted AS MATERIALIZED (
  SELECT p.id AS pid,s.id AS sid,p.body AS content,array_remove(ARRAY[
    CASE WHEN s.publication IS NOT NULL THEN 'practice' ELSE coalesce(i.issue_key,r.category) END,
    coalesce(pub.id,r.id,o.id)::text,o.affected],NULL) AS exact_keys,v.value,
   CASE WHEN r.state='active' THEN jsonb_build_object('text',coalesce(pub.projection,r.body),
    'epoch',s.epoch,'revision',coalesce(pub.id,r.id),'checked',r.checked,'observed',r.observed,
    'digest',encode(sha256(convert_to(coalesce(pub.projection,r.body),'UTF8')),'hex'),
    'expires',r.expires,'locations',p.locators) END AS proof
  FROM knowledge.passage p JOIN knowledge.generation g ON (g.workspace,g.id)=(p.workspace,p.generation)
  JOIN knowledge.source s ON (s.workspace,s.id,s.epoch)=(p.workspace,p.source,p.epoch)
  LEFT JOIN knowledge.publication pub ON (pub.workspace,pub.id)=(s.workspace,s.publication)
  LEFT JOIN knowledge.embedding v ON (v.workspace,v.generation,v.passage)=(p.workspace,p.generation,p.id)
  LEFT JOIN knowledge.revision r ON (r.workspace,r.id)=(s.workspace,s.revision)
  LEFT JOIN knowledge.observation o ON (o.workspace,o.customer,o.id,o.audience)=(s.workspace,s.customer,s.observation,s.audience)
  LEFT JOIN knowledge.issue i ON (i.workspace,i.customer,i.id,i.audience)=(o.workspace,o.customer,o.issue,o.audience)
  WHERE (p.workspace,p.generation)=(caller.workspace,active_generation)
   AND g.state='active' AND g.model='openai/text-embedding-3-small'
   AND s.active AND s.audience=channel AND (s.customer=requested OR (channel='shared' AND s.publication IS NOT NULL))
   AND ((r.state='active' AND (r.expires IS NULL OR r.expires>clock_timestamp())) OR
      (o.status<>'withdrawn' AND knowledge.supported(s.workspace,s.customer,o.support,o.support_digest,s.audience)))
   AND NOT EXISTS(SELECT FROM knowledge.dependency d LEFT JOIN knowledge.source parent
    ON (parent.workspace,parent.id,parent.epoch)=(d.workspace,d.source,d.epoch)
    LEFT JOIN knowledge.revision original ON (original.workspace,original.id)=(parent.workspace,parent.revision)
    WHERE d.workspace=s.workspace AND d.consumer=s.id AND (d.stale OR parent.active IS DISTINCT FROM true
      OR original.state IS DISTINCT FROM 'active' OR original.expires<=clock_timestamp()))
 ), ranked AS MATERIALIZED (
  SELECT pid,sid,content,proof,
   -- Match only requested keys. Literal punctuation is data, never a LIKE pattern.
   ARRAY(SELECT k FROM unnest(identifiers) AS key_list(k)
    WHERE CASE WHEN left(k,8)='literal:' THEN length(k) BETWEEN 9 AND 256
      AND strpos(content,substr(k,9))>0 ELSE k=ANY(exact_keys) END) AS matched,
   coalesce(ts_rank_cd(to_tsvector('simple',content),words),0::real) AS weight,
   CASE WHEN probe IS NOT NULL AND value IS NOT NULL THEN 1-(value OPERATOR(public.<=>) probe) END AS similarity
  FROM permitted
 ), chosen AS (
  (SELECT pid FROM ranked WHERE weight>0 ORDER BY weight DESC,pid LIMIT 31)
  UNION (SELECT pid FROM ranked WHERE similarity IS NOT NULL ORDER BY similarity DESC,pid LIMIT 31)
  UNION (SELECT pid FROM ranked WHERE matched && identifiers ORDER BY pid LIMIT 31)
 )
 SELECT ranked.pid,sid,content,matched,weight,similarity,proof FROM ranked JOIN chosen USING(pid)
 WHERE caller.expires>clock_timestamp() ORDER BY ranked.pid;
END $$;
REVOKE ALL ON FUNCTION knowledge.search FROM PUBLIC;
GRANT EXECUTE ON FUNCTION knowledge.search TO turas_service;

CREATE FUNCTION knowledge.current_generation(capability uuid, requested uuid)
RETURNS TABLE(workspace uuid, generation uuid, floor real)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT a.workspace,g.id,g.floor FROM knowledge.authority(capability,requested) a
 JOIN knowledge.generation g ON g.workspace=a.workspace
 WHERE g.state='active' AND a.expires>clock_timestamp()
$$;
REVOKE ALL ON FUNCTION knowledge.current_generation FROM PUBLIC;
GRANT EXECUTE ON FUNCTION knowledge.current_generation TO turas_service;

ALTER TABLE knowledge.publication ADD COLUMN projection text NOT NULL;
ALTER TABLE knowledge.decision ADD COLUMN expected uuid;

CREATE FUNCTION knowledge.review(capability uuid, requested uuid, selected uuid)
RETURNS SETOF jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE caller record;
BEGIN
 SELECT * INTO caller FROM knowledge.authority(capability,requested);
 IF NOT FOUND OR caller.kind<>'Admin' THEN RETURN; END IF;
 RETURN QUERY
 SELECT jsonb_build_object('revision',r.id,'subject',requested,'expected',h.id,
  'digest',encode(r.digest,'hex'),'audience',r.audience,'state',r.state,'author',m.principal_id,
  'category',r.category,'observed',r.observed,'number',r.number,'body',r.body,
  'prior',p.body,'support',original.body,
  'history',coalesce((SELECT jsonb_agg(jsonb_build_object('action',d.action,'reason',d.reason,
    'at',d.decided,'revision',d.revision) ORDER BY d.decided,d.id)
    FROM knowledge.decision d JOIN knowledge.revision v ON (v.workspace,v.id)=(d.workspace,d.revision)
    WHERE (v.workspace,v.series)=(r.workspace,r.series)),'[]'::jsonb))
 FROM knowledge.revision r
 JOIN knowledge.operation o ON (o.workspace,o.revision)=(r.workspace,r.id)
 JOIN customer_data.membership m ON (m.workspace_id,m.id)=(r.workspace,r.author)
 LEFT JOIN knowledge.revision p ON (p.workspace,p.id)=(r.workspace,r.predecessor)
 LEFT JOIN knowledge.revision h ON (h.workspace,h.series,h.state)=(r.workspace,r.series,'active')
 LEFT JOIN knowledge.source b ON (b.workspace,b.id,b.customer)=(r.workspace,r.support,requested)
 LEFT JOIN knowledge.revision original ON (original.workspace,original.id)=(b.workspace,b.revision)
 WHERE (o.workspace,o.subject,o.action)=(caller.workspace,requested,'contribute')
 AND (selected IS NULL OR r.id=selected) AND caller.expires>clock_timestamp()
 ORDER BY o.recorded DESC,r.id LIMIT 513;
END $$;
REVOKE ALL ON FUNCTION knowledge.review FROM PUBLIC;
GRANT EXECUTE ON FUNCTION knowledge.review TO turas_service;

CREATE TABLE knowledge.purge (
 workspace uuid NOT NULL, source uuid NOT NULL, epoch bigint NOT NULL, due timestamptz NOT NULL,
 PRIMARY KEY(workspace,source,epoch), FOREIGN KEY(workspace,source) REFERENCES knowledge.source
);
-- Retire the entire downstream closure before scheduling physical erasure.
CREATE FUNCTION knowledge.retire(w uuid, root uuid) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE affected uuid[];
BEGIN
 WITH RECURSIVE tree(id) AS (
   SELECT root UNION SELECT d.consumer FROM knowledge.dependency d JOIN tree t ON t.id=d.source
   WHERE d.workspace=w AND NOT d.stale
 ) SELECT array_agg(id) INTO affected FROM tree;
 UPDATE knowledge.source SET active=false,epoch=epoch+1 WHERE workspace=w AND id=ANY(affected) AND active;
 INSERT INTO knowledge.purge(workspace,source,epoch,due)
 SELECT workspace,id,epoch,clock_timestamp() FROM knowledge.source
 WHERE workspace=w AND id=ANY(affected) AND NOT active ON CONFLICT DO NOTHING;
 UPDATE knowledge.dependency SET stale=true WHERE workspace=w AND source=ANY(affected);
 UPDATE knowledge.revision SET state='suspended' WHERE workspace=w AND state='active' AND id IN
  (SELECT revision FROM knowledge.source WHERE workspace=w AND id=ANY(affected));
 UPDATE knowledge.job SET state='obsolete',fence=fence+1 WHERE workspace=w AND source=ANY(affected)
 AND state IN ('queued','leased');
END $$;
REVOKE ALL ON FUNCTION knowledge.retire FROM PUBLIC;

CREATE FUNCTION knowledge.decide(capability uuid, requested uuid, intent uuid, item uuid,
   displayed text, channel text, prior uuid, choice text, note text, spans jsonb DEFAULT NULL)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
 caller record; existing knowledge.operation%ROWTYPE; proposed knowledge.revision%ROWTYPE;
 head uuid; history_id uuid:=gen_random_uuid(); ack uuid:=gen_random_uuid();
 edge jsonb; first_point integer; last_point integer:=0;
 pub uuid; gen uuid; fresh uuid; previous uuid; fingerprint bytea; content text;
BEGIN
 SELECT * INTO caller FROM knowledge.authority(capability,requested);
 IF NOT FOUND OR caller.kind<>'Admin' OR intent IS NULL OR item IS NULL
    OR choice IS NULL OR choice NOT IN ('approve','return','remove') OR note IS NULL
    OR length(note)>800 OR (choice<>'approve' AND note !~ '[^[:space:]]') THEN RETURN NULL; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(caller.workspace::text,1));
 PERFORM pg_advisory_xact_lock(hashtextextended(caller.actor::text,0));
 fingerprint:=sha256(convert_to(jsonb_build_array(requested,item,displayed,channel,prior,choice,note)::text,'UTF8'));
 SELECT * INTO existing FROM knowledge.operation o WHERE
 (o.workspace,o.actor,o.key)=(caller.workspace,caller.actor,intent);
 IF FOUND THEN
   IF (existing.digest,existing.action,existing.policy,existing.access_version)=
     (fingerprint,choice,caller.policy,caller.access_version) AND caller.expires>clock_timestamp()
   THEN RETURN existing.receipt; END IF;
   RETURN NULL;
 END IF;
 SELECT r.* INTO proposed FROM knowledge.revision r JOIN knowledge.operation o
  ON (o.workspace,o.revision)=(r.workspace,r.id)
  WHERE (r.workspace,r.id,r.audience,o.subject,o.action)=(caller.workspace,item,channel,requested,'contribute')
   AND encode(r.digest,'hex')=displayed FOR UPDATE OF r;
 IF NOT FOUND THEN RETURN NULL; END IF;
 SELECT id INTO head FROM knowledge.revision WHERE workspace=caller.workspace AND series=proposed.series
 AND state='active' FOR UPDATE;
 IF head IS DISTINCT FROM prior THEN RETURN NULL; END IF;
 IF choice='remove' THEN
   IF head IS DISTINCT FROM item THEN RETURN NULL; END IF;
 ELSE
   IF proposed.state<>'pending' OR NOT EXISTS(SELECT FROM customer_data.membership m
    WHERE (m.workspace_id,m.id)=(caller.workspace,proposed.author) AND m.principal_id<>caller.principal)
   THEN RETURN NULL; END IF;
   IF EXISTS(SELECT FROM knowledge.revision r WHERE r.workspace=caller.workspace AND r.series=proposed.series
     AND (r.number>proposed.number OR (r.state='removed' AND r.number<proposed.number))) THEN RETURN NULL; END IF;
 END IF;
 IF choice='approve' THEN
   content:=normalize(proposed.body,NFC);
   IF proposed.expires IS NOT NULL AND proposed.expires<=clock_timestamp() THEN RETURN NULL; END IF;
   IF spans IS NULL AND octet_length(content)<=512 THEN
     spans:=jsonb_build_array(jsonb_build_array(0,length(proposed.body)));
   END IF;
   IF spans IS NULL OR jsonb_typeof(spans)<>'array' OR jsonb_array_length(spans) NOT BETWEEN 1 AND 512
   THEN RETURN NULL; END IF;
   FOR edge IN SELECT value FROM jsonb_array_elements(spans) LOOP
     first_point:=(edge->>0)::integer;
     IF first_point IS NULL OR first_point<last_point OR
       substr(proposed.body,last_point+1,first_point-last_point) ~ '[^[:space:]]'
     THEN RETURN NULL; END IF;
     last_point:=(edge->>1)::integer;
     IF last_point IS NULL OR last_point<=first_point OR last_point>length(proposed.body)
        OR length(normalize(substr(proposed.body,first_point+1,last_point-first_point),NFC))>2000 THEN RETURN NULL; END IF;
   END LOOP;
   IF substr(proposed.body,last_point+1) ~ '[^[:space:]]' THEN RETURN NULL; END IF;
   IF channel='shared' THEN
     PERFORM FROM knowledge.source s JOIN knowledge.revision r ON (r.workspace,r.id)=(s.workspace,s.revision)
      WHERE (s.workspace,s.id,s.epoch,s.customer)=(caller.workspace,proposed.support,proposed.support_epoch,requested)
       AND s.active AND r.state='active' AND (r.expires IS NULL OR r.expires>clock_timestamp()) FOR SHARE OF s,r;
     IF NOT FOUND THEN RETURN NULL; END IF;
   END IF;
 END IF;
 INSERT INTO knowledge.decision(workspace,id,revision,digest,audience,actor,policy,action,reason,expected)
 VALUES(caller.workspace,history_id,item,proposed.digest,channel,caller.actor,caller.policy,choice,note,prior);
 IF choice='return' THEN
   UPDATE knowledge.revision SET state='returned' WHERE workspace=caller.workspace AND id=item;
 ELSE
   IF head IS NOT NULL THEN
     SELECT id INTO STRICT previous FROM knowledge.source WHERE workspace=caller.workspace AND revision=head;
     PERFORM knowledge.retire(caller.workspace,previous);
     UPDATE knowledge.revision SET state=CASE WHEN choice='remove' THEN 'removed' ELSE 'replaced' END
      WHERE workspace=caller.workspace AND id=head;
   END IF;
   IF choice='approve' THEN
     IF channel='shared' THEN
       pub:=gen_random_uuid();
       INSERT INTO knowledge.publication(workspace,id,revision,decision,audience,projection)
       -- Locators address the approved, independently sanitized original.
       -- Only the search passages use normalized Unicode.
       VALUES(caller.workspace,pub,item,history_id,channel,proposed.body);
     END IF;
     UPDATE knowledge.revision SET state='active',checked=clock_timestamp()
      WHERE workspace=caller.workspace AND id=item;
     INSERT INTO knowledge.source(workspace,customer,audience,revision,publication,active)
      VALUES(caller.workspace,proposed.customer,channel,item,pub,true) RETURNING id INTO fresh;
     IF pub IS NOT NULL THEN
       INSERT INTO knowledge.dependency(workspace,source,epoch,consumer,kind)
        VALUES(caller.workspace,proposed.support,proposed.support_epoch,fresh,'publication');
     END IF;
     INSERT INTO knowledge.generation(workspace,id,model,width,metric,tokenizer,parser,ranking,floor,watermark,state)
      VALUES(caller.workspace,gen_random_uuid(),'openai/text-embedding-3-small',1536,'cosine','cl100k_base','unit-v1','rrf',0.45,1,'active')
      ON CONFLICT(workspace) WHERE state='active' DO NOTHING;
     SELECT id INTO STRICT gen FROM knowledge.generation WHERE workspace=caller.workspace AND state='active' FOR SHARE;
     WITH fragments AS (
       SELECT (v->>0)::integer AS start_at,(v->>1)::integer AS end_at,
        normalize(substr(proposed.body,(v->>0)::integer+1,(v->>1)::integer-(v->>0)::integer),NFC) AS piece
       FROM jsonb_array_elements(spans) AS frag(v)
     ), grouped AS (
       SELECT piece,min(start_at) AS position,
        jsonb_agg(jsonb_build_object('unit',coalesce(pub,item),'start',start_at,'end',end_at,
         'path',ARRAY['practice']) ORDER BY start_at) AS locations
       FROM fragments GROUP BY piece
     ), made AS (
       INSERT INTO knowledge.passage(workspace,generation,id,source,epoch,ordinal,body,digest,basis,locators)
       SELECT caller.workspace,gen,gen_random_uuid(),fresh,1,row_number() OVER(ORDER BY position),
        piece,sha256(convert_to(piece,'UTF8')),proposed.digest,locations FROM grouped
       RETURNING id,digest
     )
     INSERT INTO knowledge.job(workspace,generation,passage,source,epoch,digest,state,due,destination,policy)
      SELECT caller.workspace,gen,id,fresh,1,digest,'queued',clock_timestamp(),'isolated',caller.policy FROM made;
   END IF;
 END IF;
 INSERT INTO knowledge.operation(workspace,actor,key,digest,action,revision,receipt,subject,policy,access_version)
 VALUES(caller.workspace,caller.actor,intent,fingerprint,choice,item,ack,requested,caller.policy,caller.access_version);
 INSERT INTO knowledge.outbox(receipt,effect) VALUES(ack,choice);
 IF caller.expires<=clock_timestamp() THEN RAISE EXCEPTION 'expired capability' USING ERRCODE='42501'; END IF;
 RETURN ack;
END $$;
REVOKE ALL ON FUNCTION knowledge.decide FROM PUBLIC;
GRANT EXECUTE ON FUNCTION knowledge.decide TO turas_service;

-- Count source transitions under a workspace lock. Missing journal entries
-- are distinguishable from an idle workspace, even at the end of the stream.
CREATE TABLE knowledge.checkpoint (
 workspace uuid PRIMARY KEY REFERENCES customer_data.workspace(id) DEFERRABLE INITIALLY DEFERRED,
 position bigint NOT NULL CHECK(position>0)
);
CREATE TABLE knowledge.change (
 workspace uuid NOT NULL, position bigint NOT NULL, source uuid NOT NULL,
 PRIMARY KEY(workspace,position), FOREIGN KEY(workspace,source) REFERENCES knowledge.source
);
CREATE FUNCTION knowledge.record_change() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE n bigint;
BEGIN
 INSERT INTO knowledge.checkpoint AS c(workspace,position) VALUES(NEW.workspace,1)
 ON CONFLICT(workspace) DO UPDATE SET position=c.position+1 RETURNING position INTO n;
 INSERT INTO knowledge.change VALUES(NEW.workspace,n,NEW.id);
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION knowledge.record_change FROM PUBLIC;
CREATE TRIGGER source_changed AFTER INSERT OR UPDATE OF active,epoch ON knowledge.source
 FOR EACH ROW EXECUTE FUNCTION knowledge.record_change();
