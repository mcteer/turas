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
 status text NOT NULL DEFAULT 'reserved' CHECK(status IN ('reserved','dispatched','unknown','settled')),
 confirmed bytea CHECK(confirmed IS NULL OR (octet_length(confirmed)=32 AND status='settled' AND provider IN ('exa','context'))),
 CHECK((status='settled')=(actual IS NOT NULL)),
 PRIMARY KEY(workspace,chat,turn_id,scope,operation),
 UNIQUE(workspace,chat,turn_id,scope,operation,confirmed),
 FOREIGN KEY(workspace,chat,turn_id,scope) REFERENCES knowledge.research_check ON DELETE CASCADE
);
CREATE TABLE knowledge.research_source (
 workspace uuid NOT NULL, chat uuid NOT NULL, turn_id uuid NOT NULL, scope bytea NOT NULL,
 operation uuid NOT NULL, revision uuid NOT NULL, origin uuid NOT NULL, passage uuid NOT NULL,
 digest bytea NOT NULL CHECK(octet_length(digest)=32),
 -- Only a settled search attempt can supply this exact source. Compute
 -- the commitment here so a caller cannot substitute different evidence.
 confirmation bytea GENERATED ALWAYS AS
   (sha256(uuid_send(operation)||uuid_send(revision)||uuid_send(passage)||uuid_send(origin)||digest)) STORED NOT NULL,
 checked timestamptz NOT NULL, expires timestamptz NOT NULL, withdrawn timestamptz,
 CHECK(withdrawn IS NULL OR (isfinite(withdrawn) AND withdrawn>=checked)),
 CHECK(isfinite(checked) AND isfinite(expires) AND checked<expires),
 PRIMARY KEY(workspace,chat,turn_id,scope,revision,passage),
 FOREIGN KEY(workspace,chat,turn_id,scope,operation,confirmation)
   REFERENCES knowledge.research_attempt(workspace,chat,turn_id,scope,operation,confirmed) ON DELETE CASCADE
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
 -- One observation per issue and passage. The payload digest cannot
 -- create a second observation when a retry changes the verdict.
 UNIQUE NULLS NOT DISTINCT(workspace,turn_id,scope,public_issue,customer,customer_observation,revision,passage),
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

-- Both paths serialize on the same authenticated chat. A turn may consume
-- exactly one class, even if a stale worker tries the old account API.
ALTER FUNCTION turi_run.charge RENAME TO account_charge;
REVOKE EXECUTE ON FUNCTION turi_run.account_charge FROM turas_service;
CREATE FUNCTION turi_run.charge(capability uuid, conversation_id uuid, request_id uuid,
 expected integer, step_key text, prices integer[], position_no integer, amount integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
 IF turi_run.lock_chat(capability,conversation_id,false) IS NULL
 THEN RETURN false; END IF;
 IF EXISTS (SELECT FROM knowledge.research_check WHERE chat=conversation_id AND turn_id=request_id)
 THEN RETURN false; END IF;
 RETURN turi_run.account_charge(capability,conversation_id,request_id,expected,step_key,prices,position_no,amount);
END
$$;
REVOKE ALL ON FUNCTION turi_run.charge FROM PUBLIC;
GRANT EXECUTE ON FUNCTION turi_run.charge TO turas_service;

-- Public synthetic class only. The digest covers approved work coordinates.
-- This ledger records expenditure. It never grants destination or data access.
CREATE FUNCTION turi_run.research_charge(capability uuid, conversation_id uuid, request_id uuid,
 expected integer, projection bytea, op uuid, supplier text, price integer, action text, amount integer, confirmation bytea DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
 horizon timestamptz;
 tenant uuid;
 cutoff timestamptz;
 held bigint;
 used bigint;
 maximum integer;
BEGIN
 IF (confirmation IS NOT NULL AND (octet_length(confirmation)<>32 OR action<>'settle' OR supplier NOT IN ('exa','context')))
 OR op IS NULL OR octet_length(projection) IS DISTINCT FROM 32
 OR supplier IS NULL OR supplier NOT IN ('exa','context','embedding','model')
 OR price IS NULL OR price NOT BETWEEN 1 AND 2000000
 OR action IS NULL OR action NOT IN ('reserve','dispatch','unknown','settle')
 OR (action='settle')<>(amount IS NOT NULL) OR amount<0 OR amount>price
 THEN RETURN false; END IF;
 horizon:=turi_run.lock_chat(capability,conversation_id,false);
 IF horizon IS NULL THEN RETURN false; END IF;
 SELECT c.workspace_id,least(horizon,t.deadline) INTO tenant,cutoff
 FROM turi_run.turn t JOIN turi_run.conversation c ON c.chat=t.chat
 JOIN customer_data.membership m ON (m.run_id,m.workspace_id,m.principal_id,m.access_version)=
    (c.run_id,c.workspace_id,c.principal_id,c.epoch)
 WHERE t.chat=conversation_id AND t.id=request_id AND t.generation=expected
 AND t.state='active' AND t.subject_id IS NULL AND m.role='Admin' AND m.state='active'
 AND t.intent=sha256(convert_to('research-v1:'||encode(projection,'hex'),'UTF8'))
 FOR UPDATE OF t FOR SHARE OF m;
 IF NOT FOUND OR cutoff<=clock_timestamp() OR EXISTS
 (SELECT FROM turi_run.attempt WHERE chat=conversation_id AND turn_id=request_id)
 THEN RETURN false; END IF;
 IF action='reserve' THEN
   INSERT INTO knowledge.research_check(workspace,chat,turn_id,scope,expires)
   VALUES(tenant,conversation_id,request_id,projection,cutoff) ON CONFLICT DO NOTHING;
 END IF;
 PERFORM 1 FROM knowledge.research_check
 WHERE workspace=tenant AND chat=conversation_id AND turn_id=request_id AND scope=projection
 AND state='open' AND expires>clock_timestamp() FOR UPDATE;
 IF NOT FOUND THEN RETURN false; END IF;
 IF action='reserve' THEN
   maximum:=CASE supplier WHEN 'model' THEN 12 WHEN 'embedding' THEN 1 ELSE 10 END;
   SELECT coalesce(sum(coalesce(actual,ceiling)),0),
     count(*) FILTER(WHERE CASE WHEN supplier IN ('exa','context')
       THEN provider IN ('exa','context') ELSE provider=supplier END)
   INTO held,used FROM knowledge.research_attempt
   WHERE workspace=tenant AND chat=conversation_id AND turn_id=request_id AND scope=projection;
   IF used>=maximum OR held+price>2000000 THEN RETURN false; END IF;
   INSERT INTO knowledge.research_attempt(workspace,chat,turn_id,scope,operation,provider,ceiling)
   VALUES(tenant,conversation_id,request_id,projection,op,supplier,price) ON CONFLICT DO NOTHING;
   RETURN FOUND;
 END IF;
 UPDATE knowledge.research_attempt SET actual=amount,confirmed=confirmation,
   status=CASE action WHEN 'dispatch' THEN 'dispatched' WHEN 'unknown' THEN 'unknown' ELSE 'settled' END
 WHERE workspace=tenant AND chat=conversation_id AND turn_id=request_id AND scope=projection
 AND operation=op AND provider=supplier AND ceiling=price AND
 ((action='dispatch' AND status='reserved') OR (action='unknown' AND status='dispatched')
 OR (action='settle' AND status IN ('dispatched','unknown')));
 RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION turi_run.research_charge FROM PUBLIC;
GRANT EXECUTE ON FUNCTION turi_run.research_charge TO turas_service;

-- The protected adapter supplies permitted public passage digests only.
-- Each operation is serialized on the authenticated turn. A finding is
-- restricted evidence and cannot publish guidance or claim applicability.
CREATE FUNCTION turi_run.public_finding(capability uuid, conversation_id uuid, request_id uuid,
 expected integer, projection bytea, op uuid, source_id uuid, fragment uuid, original uuid,
 content_digest bytea, issue_digest bytea, verdict text)
RETURNS TABLE(issue uuid, observation uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
 tenant uuid;
 horizon timestamptz;
 cutoff timestamptz;
 stamp timestamptz;
 payload bytea;
BEGIN
 IF octet_length(content_digest) IS DISTINCT FROM 32 OR octet_length(issue_digest) IS DISTINCT FROM 32
 OR source_id IS NULL OR fragment IS NULL OR original IS NULL OR verdict IS NULL
 OR verdict NOT IN ('affected','mitigated','fixed','disputed','unknown') THEN RETURN; END IF;
 horizon:=turi_run.lock_chat(capability,conversation_id,false);
 IF horizon IS NULL THEN RETURN; END IF;
 SELECT c.workspace_id,least(horizon,t.deadline,r.expires) INTO tenant,cutoff
 FROM turi_run.conversation c JOIN turi_run.turn t ON t.chat=c.chat
 JOIN customer_data.membership m ON (m.run_id,m.workspace_id,m.principal_id,m.access_version)=
    (c.run_id,c.workspace_id,c.principal_id,c.epoch)
 JOIN knowledge.research_check r ON (r.workspace,r.chat,r.turn_id)=(c.workspace_id,c.chat,t.id)
 JOIN knowledge.research_attempt a ON (a.workspace,a.chat,a.turn_id,a.scope)=
    (r.workspace,r.chat,r.turn_id,r.scope)
 WHERE c.chat=conversation_id AND t.id=request_id AND t.generation=expected
 AND t.state='active' AND t.subject_id IS NULL AND m.role='Admin' AND m.state='active'
 AND t.intent=sha256(convert_to('research-v1:'||encode(projection,'hex'),'UTF8'))
 AND r.scope=projection AND r.state='open' AND a.operation=op
 AND a.confirmed=sha256(uuid_send(op)||uuid_send(source_id)||uuid_send(fragment)||uuid_send(original)||content_digest)
 AND a.status='settled' AND a.provider IN ('exa','context') FOR UPDATE OF r,t FOR SHARE OF m,a;
 IF NOT FOUND OR cutoff<=clock_timestamp() THEN RETURN; END IF;
 IF EXISTS (SELECT FROM knowledge.research_source s WHERE s.workspace=tenant
 AND s.chat=conversation_id AND s.scope=projection AND s.revision=source_id
 AND s.withdrawn IS NOT NULL) THEN RETURN; END IF;
 stamp:=clock_timestamp();
 IF stamp>=cutoff THEN RETURN; END IF;
 payload:=sha256(content_digest||issue_digest||uuid_send(fragment)||convert_to(verdict,'UTF8'));
 INSERT INTO knowledge.research_source(workspace,chat,turn_id,scope,operation,revision,origin,passage,digest,checked,expires)
 VALUES(tenant,conversation_id,request_id,projection,op,source_id,original,fragment,content_digest,stamp,cutoff)
 ON CONFLICT DO NOTHING;
 -- Only a conflicting insert needs to resolve an existing source. A
 -- newly inserted row must reach the final expiry check, which aborts
 -- the entire write if its lease elapsed during insertion.
 IF NOT FOUND THEN
   PERFORM 1 FROM knowledge.research_source s WHERE s.workspace=tenant AND s.scope=projection
   AND s.chat=conversation_id AND s.turn_id=request_id AND s.operation=op AND s.revision=source_id
   AND s.passage=fragment AND s.origin=original AND s.digest=content_digest AND s.withdrawn IS NULL
   AND s.expires>clock_timestamp() FOR SHARE;
   IF NOT FOUND THEN RETURN; END IF;
 END IF;
 INSERT INTO knowledge.research_issue VALUES(tenant,projection,gen_random_uuid(),issue_digest)
 ON CONFLICT DO NOTHING;
 SELECT i.id INTO STRICT issue FROM knowledge.research_issue i
 WHERE i.workspace=tenant AND i.scope=projection AND i.identity_digest=issue_digest;
 INSERT INTO knowledge.research_observation(workspace,chat,turn_id,scope,id,revision,passage,public_issue,verified,finding,status)
 VALUES(tenant,conversation_id,request_id,projection,gen_random_uuid(),source_id,fragment,issue,stamp,payload,verdict)
 ON CONFLICT DO NOTHING;
 SELECT o.id INTO observation FROM knowledge.research_observation o
 WHERE o.workspace=tenant AND o.scope=projection AND o.chat=conversation_id AND o.turn_id=request_id
 AND o.public_issue=issue AND o.revision=source_id AND o.passage=fragment AND o.finding=payload AND o.status=verdict;
 IF NOT FOUND THEN RETURN; END IF;
 INSERT INTO knowledge.research_outbox(workspace,scope,observation)
 VALUES(tenant,projection,observation) ON CONFLICT DO NOTHING;
 IF cutoff<=clock_timestamp() THEN RAISE EXCEPTION 'expired evidence' USING ERRCODE='42501'; END IF;
 RETURN NEXT;
END
$$;
REVOKE ALL ON FUNCTION turi_run.public_finding FROM PUBLIC;
GRANT EXECUTE ON FUNCTION turi_run.public_finding TO turas_service;

-- Exact, restricted lookup while indexing is pending. A follow-up may read
-- committed observations from an interrupted investigation, but only through
-- the same live conversation and scope. No prior result proves fresh coverage.
CREATE FUNCTION turi_run.public_history(capability uuid, conversation_id uuid, request_id uuid,
 expected integer, projection bytea, issue_digest bytea)
RETURNS TABLE(issue uuid, observation uuid, revision uuid, passage uuid, origin uuid,
 verified timestamptz, status text, fresh boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
 horizon timestamptz;
BEGIN
 horizon:=turi_run.lock_chat(capability,conversation_id,false);
 IF horizon IS NULL OR octet_length(projection) IS DISTINCT FROM 32
 OR octet_length(issue_digest) IS DISTINCT FROM 32 THEN RETURN; END IF;
 RETURN QUERY
 SELECT i.id,o.id,s.revision,s.passage,s.origin,o.verified,o.status,o.turn_id=request_id
 FROM turi_run.conversation c JOIN turi_run.turn t ON t.chat=c.chat
 JOIN customer_data.membership m ON (m.run_id,m.workspace_id,m.principal_id,m.access_version)=
    (c.run_id,c.workspace_id,c.principal_id,c.epoch)
 JOIN knowledge.research_issue i ON i.workspace=c.workspace_id
 JOIN knowledge.research_observation o ON (o.workspace,o.scope,o.public_issue)=(i.workspace,i.scope,i.id)
 JOIN knowledge.research_source s ON (s.workspace,s.chat,s.turn_id,s.scope,s.revision,s.passage)=
    (o.workspace,o.chat,o.turn_id,o.scope,o.revision,o.passage)
 WHERE c.chat=conversation_id AND t.id=request_id AND t.generation=expected
 AND t.state='active' AND t.subject_id IS NULL AND m.role='Admin' AND m.state='active'
 AND t.intent=sha256(convert_to('research-v1:'||encode(projection,'hex'),'UTF8'))
 AND o.chat=c.chat AND i.scope=projection AND i.identity_digest=issue_digest
 AND s.withdrawn IS NULL AND least(s.expires,horizon,t.deadline)>clock_timestamp()
 -- One overflow sentinel prevents an unseen contradiction on release.
 ORDER BY o.verified DESC,o.id LIMIT 21 FOR SHARE OF t,s,m;
END
$$;
REVOKE ALL ON FUNCTION turi_run.public_history FROM PUBLIC;
GRANT EXECUTE ON FUNCTION turi_run.public_history TO turas_service;

-- The same authenticated Admin who can resolve this passage may withdraw
-- it in this conversation. The ledger remains intact for reconciliation.
CREATE FUNCTION turi_run.withdraw_public(capability uuid, conversation_id uuid, request_id uuid,
 expected integer, projection bytea, issue_digest bytea, source_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
 horizon timestamptz;
BEGIN
 -- Withdrawal must reach expired and older revisions without returning
 -- their contents or relying on a page of current search results.
 horizon:=turi_run.lock_chat(capability,conversation_id,false);
 IF horizon IS NULL OR octet_length(projection) IS DISTINCT FROM 32
 OR octet_length(issue_digest) IS DISTINCT FROM 32 THEN RETURN false; END IF;
 UPDATE knowledge.research_source s SET withdrawn=clock_timestamp()
 FROM turi_run.conversation c JOIN turi_run.turn t ON t.chat=c.chat
 JOIN customer_data.membership m ON (m.run_id,m.workspace_id,m.principal_id,m.access_version)=
    (c.run_id,c.workspace_id,c.principal_id,c.epoch)
 WHERE c.chat=conversation_id AND t.id=request_id AND t.generation=expected
 AND t.state='active' AND t.subject_id IS NULL AND m.role='Admin' AND m.state='active'
 AND t.intent=sha256(convert_to('research-v1:'||encode(projection,'hex'),'UTF8'))
 AND least(horizon,t.deadline)>clock_timestamp()
 AND s.workspace=c.workspace_id AND s.chat=c.chat AND s.scope=projection
 AND s.revision=source_id AND s.withdrawn IS NULL
 AND EXISTS (SELECT FROM knowledge.research_observation o
   JOIN knowledge.research_issue i ON (i.workspace,i.scope,i.id)=(o.workspace,o.scope,o.public_issue)
   WHERE i.identity_digest=issue_digest AND o.workspace=s.workspace AND o.chat=s.chat
   AND o.scope=s.scope AND o.revision=s.revision);
 RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION turi_run.withdraw_public FROM PUBLIC;
GRANT EXECUTE ON FUNCTION turi_run.withdraw_public TO turas_service;
