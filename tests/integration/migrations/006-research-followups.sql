-- Keep 005 receipts readable. Previously reserved legacy work cannot dispatch.
ALTER TABLE knowledge.research_attempt
 ADD CONSTRAINT active_provider CHECK(provider<>'exa' OR status='settled') NOT VALID,
 ADD COLUMN transient boolean NOT NULL DEFAULT false CHECK(NOT transient OR (status='settled' AND confirmed IS NULL)),
 ADD COLUMN parent_op uuid, ADD COLUMN source_revision uuid, ADD COLUMN source_passage uuid,
 ADD COLUMN retry_of uuid, ADD COLUMN request_key bytea CHECK(octet_length(request_key)=32),
 ADD CHECK(num_nonnulls(parent_op,source_revision,source_passage) IN (0,3)),
 ADD CHECK(retry_of IS NULL OR request_key IS NOT NULL),
 ADD FOREIGN KEY(workspace,chat,turn_id,scope,source_revision,source_passage)
 REFERENCES knowledge.research_source ON DELETE CASCADE,
 ADD FOREIGN KEY(workspace,chat,turn_id,scope,retry_of)
 REFERENCES knowledge.research_attempt ON DELETE CASCADE;
CREATE UNIQUE INDEX one_lookup_per_request ON knowledge.research_attempt
 (workspace,chat,turn_id,scope,request_key,(retry_of IS NULL)) WHERE request_key IS NOT NULL;
CREATE UNIQUE INDEX one_read_per_source ON knowledge.research_attempt
 (workspace,chat,turn_id,scope,source_revision,source_passage,(retry_of IS NULL)) WHERE parent_op IS NOT NULL;

-- Only the wrapper may call the original locked accounting primitive.
ALTER FUNCTION turi_run.research_charge RENAME TO base_research_charge;
REVOKE EXECUTE ON FUNCTION turi_run.base_research_charge FROM turas_service;
CREATE FUNCTION turi_run.research_charge(capability uuid, conversation_id uuid, request_id uuid,
 expected integer, projection bytea, op uuid, supplier text, price integer, action text, amount integer,
 confirmation bytea DEFAULT NULL, parent uuid DEFAULT NULL, revision_id uuid DEFAULT NULL,
 passage_id uuid DEFAULT NULL, previous uuid DEFAULT NULL, fingerprint bytea DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
 tenant uuid;
BEGIN
 IF supplier='exa' OR num_nonnulls(parent,revision_id,passage_id) NOT IN (0,3)
 OR (supplier='context' AND octet_length(fingerprint) IS DISTINCT FROM 32)
 OR (supplier<>'context' AND (fingerprint IS NOT NULL OR previous IS NOT NULL))
 -- Follow-ups only settle billing. Never publish dependent evidence through
 -- the historical single-source API, even after a later reconciliation.
 OR (parent IS NOT NULL AND confirmation IS NOT NULL)
 OR (parent IS NOT NULL AND supplier IS DISTINCT FROM 'context')
 OR (action='transient' AND (supplier<>'context' OR confirmation IS NOT NULL))
 THEN RETURN false; END IF;
 -- Lock and check the turn, epoch, role, time and budget before looking up
 -- private evidence. Roll back the accounting mutation on failed proof.
 IF NOT turi_run.base_research_charge(capability,conversation_id,request_id,expected,projection,
    op,supplier,price,CASE WHEN action='transient' THEN 'settle' ELSE action END,amount,confirmation)
 THEN RETURN false; END IF;
 SELECT a.workspace INTO STRICT tenant FROM knowledge.research_attempt a
 WHERE a.chat=conversation_id AND a.turn_id=request_id AND a.scope=projection AND a.operation=op;
 IF action<>'reserve' AND NOT EXISTS (SELECT FROM knowledge.research_attempt a
   WHERE (a.workspace,a.chat,a.turn_id,a.scope,a.operation)=(tenant,conversation_id,request_id,projection,op)
   AND (a.parent_op,a.source_revision,a.source_passage,a.retry_of,a.request_key)
       IS NOT DISTINCT FROM (parent,revision_id,passage_id,previous,fingerprint))
 THEN RAISE EXCEPTION USING ERRCODE='P0002'; END IF;
 IF supplier<>'context' THEN RETURN true; END IF;
 IF action IN ('reserve','dispatch') THEN
   IF parent IS NOT NULL THEN
   PERFORM 1 FROM knowledge.research_source s JOIN knowledge.research_attempt a
   USING(workspace,chat,turn_id,scope,operation)
   WHERE (s.workspace,s.chat,s.turn_id,s.scope,s.operation,s.revision,s.passage)=
     (tenant,conversation_id,request_id,projection,parent,revision_id,passage_id)
   AND s.withdrawn IS NULL AND s.checked<=clock_timestamp() AND s.expires>clock_timestamp()
   AND a.provider='context' AND a.status='settled' AND NOT a.transient FOR SHARE OF s,a;
   IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='P0002'; END IF;
   END IF;
   IF previous IS NOT NULL AND NOT EXISTS (SELECT FROM knowledge.research_attempt a
     WHERE (a.workspace,a.chat,a.turn_id,a.scope,a.operation,a.request_key)=
       (tenant,conversation_id,request_id,projection,previous,fingerprint)
     AND (a.parent_op,a.source_revision,a.source_passage) IS NOT DISTINCT FROM (parent,revision_id,passage_id)
     AND a.transient AND a.retry_of IS NULL)
   THEN RAISE EXCEPTION USING ERRCODE='P0002'; END IF;
 END IF;
 UPDATE knowledge.research_attempt SET request_key=fingerprint,parent_op=parent,source_revision=revision_id,
   source_passage=passage_id,retry_of=previous,transient=(action='transient')
 WHERE (workspace,chat,turn_id,scope,operation)=(tenant,conversation_id,request_id,projection,op);
 RETURN FOUND;
EXCEPTION WHEN no_data_found OR unique_violation THEN RETURN false;
END
$$;
REVOKE ALL ON FUNCTION turi_run.research_charge FROM PUBLIC;
GRANT EXECUTE ON FUNCTION turi_run.research_charge TO turas_service;
