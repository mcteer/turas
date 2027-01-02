-- Install after workspace.sql as the same owner, in one transaction. No new
-- identities or memberships. Only the owner can supply reviewed source facts.
CREATE TABLE delivery.basis (
  work uuid PRIMARY KEY REFERENCES delivery.work ON DELETE CASCADE,
  scope_revision uuid NOT NULL, baseline uuid NOT NULL, evidence uuid NOT NULL,
  submitter name NOT NULL REFERENCES delivery.members,
  reviewer name NOT NULL REFERENCES delivery.members CHECK(reviewer<>submitter),
  account_lead name NOT NULL REFERENCES delivery.members,
  zone text NOT NULL, reviewed timestamptz NOT NULL,
  expires timestamptz NOT NULL CHECK(expires>reviewed),
  outcome text NOT NULL CHECK(length(btrim(outcome)) BETWEEN 1 AND 750),
  objectives jsonb NOT NULL CHECK(jsonb_typeof(objectives)='array' AND jsonb_array_length(objectives) BETWEEN 1 AND 100),
  usage_min integer NOT NULL CHECK(usage_min>0),
  quality_min integer NOT NULL CHECK(quality_min BETWEEN 0 AND 100),
  minutes_max integer NOT NULL CHECK(minutes_max>=0),
  cents_max bigint NOT NULL CHECK(cents_max>=0)
);
-- Independent acceptance is a reviewed upstream record, never a chat flag.
CREATE TABLE delivery.acceptance (
  work uuid PRIMARY KEY REFERENCES delivery.basis ON DELETE CASCADE,
  proof uuid NOT NULL UNIQUE, baseline uuid NOT NULL, evidence uuid NOT NULL, scope_revision uuid NOT NULL,
  operator_id uuid NOT NULL, lead_id uuid NOT NULL CHECK(lead_id<>operator_id),
  demonstrated_by uuid NOT NULL CHECK(demonstrated_by=operator_id),
  accepted_by uuid NOT NULL CHECK(accepted_by=operator_id),
  exercised timestamptz NOT NULL, accepted timestamptz NOT NULL CHECK(accepted>=exercised),
  expires timestamptz NOT NULL CHECK(expires>accepted),
  runbook uuid NOT NULL, access_verified uuid NOT NULL, risks uuid NOT NULL, support uuid NOT NULL,
  test text NOT NULL CHECK(length(btrim(test)) BETWEEN 1 AND 750),
  independent boolean NOT NULL CHECK(independent), repeated boolean NOT NULL CHECK(repeated),
  interrupted boolean NOT NULL CHECK(interrupted), denied boolean NOT NULL CHECK(denied),
  restored boolean NOT NULL CHECK(restored), blocking_exceptions integer NOT NULL CHECK(blocking_exceptions=0),
  rollback boolean NOT NULL, manual_fallback boolean NOT NULL, reconciled boolean NOT NULL
);
CREATE TABLE delivery.contacts (
  work uuid REFERENCES delivery.basis ON DELETE CASCADE,
  login name REFERENCES delivery.members, label text NOT NULL CHECK(length(btrim(label)) BETWEEN 1 AND 180),
  kind text NOT NULL CHECK(kind IN ('TAM','account contact')),
  PRIMARY KEY(work,login), UNIQUE(work,label)
);
CREATE TABLE delivery.coverage (
  work uuid PRIMARY KEY REFERENCES delivery.basis ON DELETE CASCADE,
  login name NOT NULL, day date NOT NULL, commitment text NOT NULL CHECK(length(btrim(commitment)) BETWEEN 1 AND 750),
  FOREIGN KEY(work,login) REFERENCES delivery.contacts ON DELETE CASCADE
);
CREATE TABLE delivery.coverage_history (
  work uuid REFERENCES delivery.basis ON DELETE CASCADE,
  changed timestamptz NOT NULL DEFAULT clock_timestamp(), changed_by name NOT NULL,
  login name NOT NULL, day date NOT NULL, commitment text NOT NULL,
  PRIMARY KEY(work,changed)
);
CREATE TABLE delivery.reports (
  revision uuid PRIMARY KEY DEFAULT gen_random_uuid(), work uuid NOT NULL REFERENCES delivery.basis ON DELETE CASCADE,
  baseline uuid NOT NULL, evidence uuid NOT NULL, author name NOT NULL,
  acceptance_id uuid, submitted jsonb NOT NULL, created timestamptz NOT NULL DEFAULT clock_timestamp(),
  decision text CHECK(decision IN ('approve','return')), decided_by name CHECK(decided_by<>author),
  reason text, decided timestamptz
);
CREATE UNIQUE INDEX one_open_report ON delivery.reports(work,baseline,evidence) WHERE decision IS NULL;
CREATE TABLE delivery.transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), work uuid NOT NULL REFERENCES delivery.basis ON DELETE CASCADE,
  proof uuid NOT NULL UNIQUE, baseline uuid NOT NULL, zone text NOT NULL, day date NOT NULL, replaced date,
  owner_at_transfer name NOT NULL, scope_revision uuid NOT NULL,
  usage_min integer NOT NULL, quality_min integer NOT NULL, minutes_max integer NOT NULL, cents_max bigint NOT NULL,
  proof_expires timestamptz NOT NULL, withdrawn boolean NOT NULL DEFAULT false, UNIQUE(work,day)
);
CREATE UNIQUE INDEX one_transfer ON delivery.transfers(work) WHERE replaced IS NULL;
CREATE TABLE delivery.windows (
  transfer uuid REFERENCES delivery.transfers ON DELETE CASCADE,
  days integer CHECK(days IN (30,90)), due date NOT NULL,
  PRIMARY KEY(transfer,days), UNIQUE(transfer,due)
);
CREATE TABLE delivery.observations (
  id uuid PRIMARY KEY, transfer uuid NOT NULL, days integer NOT NULL,
  FOREIGN KEY(transfer,days) REFERENCES delivery.windows ON DELETE CASCADE,
  UNIQUE(transfer,days), observed date NOT NULL, expires timestamptz NOT NULL,
  usage integer NOT NULL CHECK(usage>=0), quality integer NOT NULL CHECK(quality BETWEEN 0 AND 100),
  minutes integer NOT NULL CHECK(minutes>=0), cents bigint NOT NULL CHECK(cents>=0),
  independent boolean NOT NULL, fallback boolean NOT NULL, assistance integer NOT NULL CHECK(assistance>=0)
);
CREATE TABLE delivery.decisions (
  proof uuid PRIMARY KEY REFERENCES delivery.observations ON DELETE CASCADE,
  owner_login name NOT NULL, decided date NOT NULL, outcome text NOT NULL CHECK(outcome IN ('independent','corrective')),
  corrective jsonb
);
CREATE TABLE delivery.effects (
  actor name NOT NULL, request uuid NOT NULL, work uuid NOT NULL REFERENCES delivery.work ON DELETE CASCADE,
  confirmation uuid NOT NULL, action text NOT NULL, fingerprint bytea NOT NULL, scope text NOT NULL, result text NOT NULL,
  recorded timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(actor,request)
);
REVOKE ALL ON ALL TABLES IN SCHEMA delivery FROM PUBLIC,turas_public_reader,turas_build_reviewer,turas_build_member1,turas_build_member2;

-- Coverage changes do not move due dates. Expiry or withdrawal removes
-- dependent conclusions but preserves the obligation to obtain fresh proof.
CREATE FUNCTION delivery.schedule(target uuid, current_scope uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object('days',w.days,'due',w.due,
    'state',CASE WHEN d.proof IS NOT NULL THEN 'reviewed'
      WHEN w.due>(statement_timestamp() AT TIME ZONE t.zone)::date THEN 'scheduled'
      WHEN w.due=(statement_timestamp() AT TIME ZONE t.zone)::date THEN 'due' ELSE 'overdue' END,
    'outcome',d.outcome) ORDER BY w.due),'[]')
  FROM delivery.transfers t JOIN delivery.windows w ON w.transfer=t.id
  LEFT JOIN delivery.observations o ON o.transfer=t.id AND o.days=w.days
    AND o.expires>statement_timestamp() AND t.scope_revision=current_scope AND NOT t.withdrawn AND t.proof_expires>statement_timestamp()
  LEFT JOIN delivery.decisions d ON d.proof=o.id
  WHERE t.work=target AND t.scope_revision=current_scope AND (t.replaced IS NULL OR w.due<=t.replaced)
$$;

ALTER FUNCTION delivery.workspace(jsonb) RENAME TO read_workspace;
REVOKE ALL ON FUNCTION delivery.read_workspace(jsonb),delivery.schedule(uuid,uuid) FROM PUBLIC,turas_build_reviewer,turas_build_member1,turas_build_member2;

CREATE FUNCTION delivery.accepted(w delivery.work,b delivery.basis) RETURNS delivery.acceptance
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT p FROM delivery.acceptance p WHERE p.work=w.id AND p.scope_revision=w.scope_revision
 AND p.baseline=b.baseline AND p.evidence=b.evidence AND p.exercised>=b.reviewed
 AND p.accepted<=statement_timestamp() AND p.expires>statement_timestamp()
 AND CASE w.track WHEN 'business' THEN p.manual_fallback AND p.reconciled ELSE p.rollback END
$$;

CREATE FUNCTION delivery.decorate(item jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE
 w delivery.work; b delivery.basis; p delivery.acceptance; r delivery.reports;
 pending jsonb; contact record;
BEGIN
 SELECT * INTO w FROM delivery.work WHERE id=(item->>'selection')::uuid FOR SHARE;
 SELECT * INTO b FROM delivery.basis WHERE work=w.id AND scope_revision=w.scope_revision
   AND reviewed<=clock_timestamp() AND expires>clock_timestamp() FOR SHARE;
 IF NOT FOUND THEN RETURN item; END IF;
 p:=delivery.accepted(w,b);
 SELECT * INTO r FROM delivery.reports WHERE work=w.id AND baseline=b.baseline AND evidence=b.evidence
   AND decision='approve' AND (submitted->>'recovery'<>'verified' OR acceptance_id=p.proof)
   ORDER BY decided DESC LIMIT 1;
 IF FOUND THEN
   item:=item||jsonb_build_object('summary',r.submitted->'summary','health',r.submitted->'health');
 END IF;
 IF clock_timestamp()>=least(b.expires,p.expires) THEN RAISE insufficient_privilege; END IF;
 IF NOT item?'head' THEN RETURN item; END IF;
 IF r.revision IS NOT NULL THEN
   item:=item||jsonb_build_object('report',r.submitted->'summary','reportDay',r.submitted->'day',
     'blocker',r.submitted->'blocker','recovery',r.submitted->'next',
     'history',(SELECT jsonb_agg(jsonb_build_object('revision',h.revision,'day',h.submitted->'day',
     'summary',h.submitted->'summary','health',h.submitted->'health','current',h.revision=r.revision)
     ORDER BY h.decided DESC) FROM (SELECT * FROM delivery.reports WHERE work=w.id AND baseline=b.baseline
     AND evidence=b.evidence AND decision='approve' AND (submitted->>'recovery'<>'verified' OR acceptance_id=p.proof)
     ORDER BY decided DESC LIMIT 20) h));
 END IF;
 IF clock_timestamp()>=least(b.expires,p.expires) THEN RAISE insufficient_privilege; END IF;
 IF NOT (item->>'canNote')::boolean THEN RETURN item; END IF;
 item:=item||jsonb_build_object('objectives',b.objectives,'context',jsonb_build_object(
   'outcome',b.outcome,'source','Reviewed engagement baseline','test',p.test,'verified',p.proof IS NOT NULL,'forecast',null));
 IF session_user IN (b.submitter,b.reviewer) THEN
   SELECT (submitted-ARRAY['action','expected','key','evidence','baseline'])||jsonb_build_object('revision',revision)
   INTO pending FROM delivery.reports WHERE work=w.id AND baseline=b.baseline AND evidence=b.evidence AND decision IS NULL;
   item:=item||jsonb_build_object('reporting',jsonb_build_object('baseline',b.baseline,'evidence',b.evidence,
     'action',CASE WHEN session_user=b.submitter THEN 'submit' ELSE 'review' END,'pending',pending));
 END IF;
 SELECT c.*,k.kind INTO contact FROM delivery.coverage c JOIN delivery.contacts k USING(work,login)
 JOIN delivery.members m USING(login) JOIN delivery.assignments a USING(work,login)
 WHERE c.work=w.id AND m.employee AND m.active AND a.starts<=clock_timestamp() AND a.ends>clock_timestamp();
 IF FOUND THEN
   item:=item||jsonb_build_object('coverage',jsonb_build_object('own',contact.login=session_user,'kind',contact.kind,
   'commitments',jsonb_build_array(jsonb_build_object('day',contact.day,'action',contact.commitment))));
   IF contact.login=session_user AND b.reviewer=session_user THEN
     item:=item||jsonb_build_object('reviews',delivery.schedule(w.id,w.scope_revision));
   END IF;
 END IF;
 IF clock_timestamp()>=least(b.expires,p.expires) THEN RAISE insufficient_privilege; END IF;
 RETURN item;
END $$;

CREATE FUNCTION delivery.workspace(cmd jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE
 op text:=cmd->>'action'; payload jsonb:=cmd->op; review jsonb:=cmd->'review';
 caller name:=session_user; member delivery.members; a delivery.assignments; w delivery.work; b delivery.basis;
 p delivery.acceptance; r delivery.reports; owner_row delivery.coverage; next_owner name;
 obs delivery.observations; t delivery.transfers; prior delivery.effects; draft delivery.drafts;
 result jsonb; groups jsonb; matches uuid[]; scope_key text; stamp bytea; digest bytea;
 today date; verdict text; summary text; message text; target_end timestamptz; owner_version text;
 denied constant jsonb:='{"status":"blocked"}'; conflict constant jsonb:='{"status":"conflict"}';
BEGIN
 IF current_setting('transaction_isolation')<>'read committed' OR op IS NULL THEN RETURN denied; END IF;
 IF op NOT IN ('report','transfer','coverage','outcome','reviewTarget') THEN
   result:=delivery.read_workspace(cmd);
   IF result?'engagement' THEN
     result:=jsonb_set(result,'{engagement}',delivery.decorate(result->'engagement'));
   ELSIF result?'engagements' THEN
     SELECT coalesce(jsonb_agg(delivery.decorate(value) ORDER BY ordinality),'[]') INTO groups
       FROM jsonb_array_elements(result->'engagements') WITH ORDINALITY;
     result:=jsonb_set(result,'{engagements}',groups);
     IF op='profile' THEN
       SELECT jsonb_agg(jsonb_build_object('profile',x.id,'title',x.title,'reviews',s.reviews)) INTO groups
       FROM delivery.work x JOIN delivery.basis f ON f.work=x.id AND f.scope_revision=x.scope_revision
       JOIN delivery.coverage c ON c.work=x.id JOIN delivery.assignments i ON i.work=x.id AND i.login=c.login
       JOIN delivery.members m ON m.login=c.login
       CROSS JOIN LATERAL (SELECT delivery.schedule(x.id,x.scope_revision) reviews) s
       WHERE x.id=(cmd->>'selection')::uuid AND c.login=caller AND m.active AND m.employee
       AND i.starts<=clock_timestamp() AND i.ends>clock_timestamp() AND s.reviews<>'[]'
       AND f.reviewed<=clock_timestamp() AND f.expires>clock_timestamp();
       IF groups IS NOT NULL THEN result:=result||jsonb_build_object('followUps',groups); END IF;
     END IF;
   END IF;
   IF EXISTS (
     SELECT FROM jsonb_array_elements(coalesce(result->'engagements',jsonb_build_array(result->'engagement'))) v
     WHERE v->>'assigned'='true' AND NOT EXISTS(SELECT FROM delivery.assignments i
       WHERE i.login=caller AND i.work=(v->>'selection')::uuid AND i.starts<=clock_timestamp() AND i.ends>clock_timestamp())
   ) THEN RAISE insufficient_privilege; END IF;
   RETURN result;
 END IF;
 SELECT * INTO member FROM delivery.members WHERE login=caller AND active AND employee FOR SHARE;
 IF NOT FOUND THEN RETURN denied; END IF;
 IF op='reviewTarget' THEN
   SELECT array_agg(DISTINCT x.id) INTO matches FROM delivery.work x
     JOIN delivery.basis f ON f.work=x.id AND f.scope_revision=x.scope_revision
     JOIN delivery.coverage c ON c.work=x.id JOIN delivery.assignments i ON i.work=x.id AND i.login=c.login
     JOIN delivery.transfers h ON h.work=x.id AND h.scope_revision=x.scope_revision AND NOT h.withdrawn AND h.proof_expires>clock_timestamp()
     JOIN delivery.windows v ON v.transfer=h.id
     WHERE c.login=caller AND i.starts<=clock_timestamp() AND i.ends>clock_timestamp()
     AND lower(x.customer)=lower(cmd->>'customer') AND lower(x.title)=lower(cmd->>'title')
     AND f.reviewed<=clock_timestamp() AND f.expires>clock_timestamp()
     AND v.due=(cmd->>'due')::date AND (h.replaced IS NULL OR v.due<=h.replaced)
     AND v.due<=(clock_timestamp() AT TIME ZONE h.zone)::date;
   IF cardinality(matches)=1 THEN RETURN jsonb_build_object('status','complete','reviewTarget',matches[1]); END IF;
   RETURN denied;
 END IF;
 IF (review->>'action' IN ('prepare','confirm','cancel') AND review->>'chat' IS NOT NULL
     AND cmd->>'session' ~ '^[0-9a-f]{64}$' AND payload->>'key' IS NOT NULL) IS NOT TRUE THEN RETURN denied; END IF;
 SELECT * INTO w FROM delivery.work WHERE id=(cmd->>'selection')::uuid AND (NOT closed OR op='outcome') FOR UPDATE;
 SELECT * INTO a FROM delivery.assignments WHERE work=w.id AND login=caller
   AND starts<=clock_timestamp() AND ends>clock_timestamp() FOR SHARE;
 IF NOT FOUND THEN RETURN denied; END IF;
 SELECT * INTO b FROM delivery.basis WHERE work=w.id AND scope_revision=w.scope_revision
   AND reviewed<=clock_timestamp() AND expires>clock_timestamp() FOR SHARE;
 IF NOT FOUND THEN RETURN denied; END IF;
 PERFORM 1 FROM delivery.acceptance WHERE work=w.id FOR SHARE;
 p:=delivery.accepted(w,b);
 today:=(clock_timestamp() AT TIME ZONE b.zone)::date;
 scope_key:=concat_ws(':',member.generation,a.generation,w.scope_revision,b.baseline,b.evidence);
 digest:=sha256(convert_to(jsonb_build_array(op,payload,review->'chat',cmd->'session')::text,'UTF8'));
 SELECT * INTO prior FROM delivery.effects WHERE actor=caller AND request=(payload->>'key')::uuid;
 IF FOUND THEN
   IF op='report' AND (caller<>(CASE WHEN payload->>'action'='submit' THEN b.submitter ELSE b.reviewer END)
       OR NOT EXISTS(SELECT FROM delivery.reports stored WHERE stored.work=w.id AND stored.baseline=b.baseline
         AND stored.evidence=b.evidence AND CASE WHEN payload->>'action'='submit'
           THEN stored.submitted=payload AND stored.author=caller
           ELSE stored.revision=(payload->>'revision')::uuid AND stored.decided_by=caller END
         AND (stored.submitted->>'recovery'<>'verified' OR stored.acceptance_id=p.proof)))
     OR op='coverage' AND caller<>b.account_lead
     OR op='transfer' AND (caller<>b.submitter OR p.proof IS NULL OR NOT EXISTS(
       SELECT FROM delivery.transfers WHERE work=w.id AND proof=p.proof AND NOT withdrawn AND replaced IS NULL))
     OR op='outcome' AND NOT EXISTS(SELECT FROM delivery.coverage c JOIN delivery.transfers h USING(work)
       JOIN delivery.observations o ON o.transfer=h.id WHERE c.work=w.id AND c.login=caller
       AND o.id=(payload->>'evidence')::uuid AND o.expires>clock_timestamp() AND h.scope_revision=w.scope_revision
       AND NOT h.withdrawn AND h.proof_expires>clock_timestamp()) THEN RETURN denied; END IF;
   IF clock_timestamp()<least(a.ends,b.expires,p.expires) AND prior.work=w.id AND prior.scope=scope_key AND prior.fingerprint=digest AND review->>'action'='confirm'
      AND prior.confirmation=(review->>'token')::uuid THEN RETURN jsonb_build_object('status','complete','general',prior.result); END IF;
   RETURN conflict;
 END IF;
 IF op<>'outcome' AND payload->>'expected' IS DISTINCT FROM w.head::text THEN RETURN conflict; END IF;
 SELECT * INTO owner_row FROM delivery.coverage WHERE work=w.id FOR SHARE;
 IF op='report' THEN
   IF (current_date>=w.started AND payload->>'day'=current_date::text AND payload->>'baseline'=b.baseline::text
       AND payload->'evidence'=jsonb_build_array(b.evidence)) IS NOT TRUE THEN RETURN denied; END IF;
   SELECT * INTO r FROM delivery.reports WHERE work=w.id AND baseline=b.baseline AND evidence=b.evidence
     AND decision IS NULL FOR UPDATE;
   IF payload->>'action'='submit' THEN
     IF caller<>b.submitter OR r.revision IS NOT NULL OR
       (payload->>'health' IN ('On Track','At Risk','Blocked') AND payload->>'recovery' IN ('open','workaround','exception','verified')
       AND (payload->>'recovery'<>'verified' OR p.proof IS NOT NULL)
       AND length(btrim(payload->>'summary')) BETWEEN 1 AND 750 AND length(btrim(payload->>'blocker')) BETWEEN 1 AND 750
       AND length(btrim(payload->>'next')) BETWEEN 1 AND 750
       AND payload->'complete'=(SELECT coalesce(jsonb_agg(value->'id' ORDER BY value->>'id'),'[]')
       FROM jsonb_array_elements(b.objectives) WITH ORDINALITY WHERE value->'complete'='true')) IS NOT TRUE THEN RETURN denied; END IF;
     summary:=concat_ws(' · ','Submit report',payload->>'health',payload->>'recovery',payload->>'summary',payload->>'blocker',payload->>'next');
     message:='Report submitted for review.';
   ELSIF payload->>'action'='review' THEN
     IF (caller=b.reviewer AND caller<>r.author AND r.revision::text=payload->>'revision'
       AND payload->>'decision' IN ('approve','return') AND length(btrim(payload->>'reason')) BETWEEN 1 AND 750
       AND (payload->>'decision'='return' OR (r.author=b.submitter AND
          (r.submitted->>'recovery'<>'verified' OR r.acceptance_id=p.proof)))) IS NOT TRUE THEN RETURN denied; END IF;
     summary:=concat_ws(' · ',initcap(payload->>'decision')||' report',r.submitted->>'summary',payload->>'reason');
     message:=CASE payload->>'decision' WHEN 'approve' THEN 'Report approved.' ELSE 'Report returned for correction.' END;
   ELSE RETURN denied; END IF;
 ELSE
   SELECT k.login,i.ends,concat_ws(':',i.generation,m.generation,k.kind,k.label) INTO next_owner,target_end,owner_version
     FROM delivery.contacts k JOIN delivery.members m USING(login) JOIN delivery.assignments i USING(work,login)
     WHERE k.work=w.id AND m.employee AND m.active AND i.starts<=clock_timestamp() AND i.ends>clock_timestamp()
     AND CASE WHEN op='coverage' THEN k.label=payload->>'contact' ELSE k.login=owner_row.login END FOR SHARE;
   IF NOT FOUND THEN RETURN denied; END IF;
   IF op='coverage' THEN
     IF caller<>b.account_lead OR ((payload->>'day')::date>=today AND
        length(btrim(payload->>'commitment')) BETWEEN 1 AND 750) IS NOT TRUE THEN RETURN denied; END IF;
     summary:=concat_ws(' · ','Change coverage',payload->>'contact',payload->>'day',payload->>'commitment');
     message:='Coverage updated.';
   ELSIF op='transfer' THEN
     IF caller<>b.submitter OR p.proof IS NULL OR EXISTS (SELECT FROM delivery.transfers WHERE proof=p.proof OR
       (work=w.id AND day>=today)) THEN RETURN denied; END IF;
     SELECT * INTO r FROM delivery.reports WHERE work=w.id AND baseline=b.baseline AND evidence=b.evidence
       AND decision IS DISTINCT FROM 'return' ORDER BY created DESC LIMIT 1 FOR SHARE;
     IF (r.decision='approve' AND r.acceptance_id=p.proof AND r.submitted->>'recovery'='verified') IS NOT TRUE THEN RETURN denied; END IF;
     summary:=concat_ws(' · ','Transfer responsibility',p.test,'Reviews due '||(today+30)||' and '||(today+90));
     message:='Transfer recorded.';
   ELSE
     IF caller<>next_owner THEN RETURN denied; END IF;
     SELECT * INTO obs FROM delivery.observations WHERE id=(payload->>'evidence')::uuid
       AND expires>clock_timestamp() FOR SHARE;
     SELECT h.* INTO t FROM delivery.transfers h JOIN delivery.windows v ON h.id=v.transfer
       WHERE h.work=w.id AND h.scope_revision=w.scope_revision AND NOT h.withdrawn AND h.proof_expires>clock_timestamp()
       AND v.transfer=obs.transfer AND v.days=obs.days AND v.due=(payload->>'due')::date
       AND (h.replaced IS NULL OR v.due<=h.replaced)
       AND obs.observed BETWEEN v.due AND (clock_timestamp() AT TIME ZONE h.zone)::date FOR SHARE;
     IF NOT FOUND OR EXISTS(SELECT FROM delivery.decisions WHERE proof=obs.id) THEN RETURN denied; END IF;
     today:=(clock_timestamp() AT TIME ZONE t.zone)::date;
     IF obs.usage>=t.usage_min AND obs.quality>=t.quality_min AND obs.minutes<=t.minutes_max AND obs.cents<=t.cents_max
       AND obs.independent AND NOT obs.fallback AND obs.assistance=0 THEN
       IF payload->'followUp' IS DISTINCT FROM 'null'::jsonb THEN RETURN denied; END IF;
       verdict:='independent'; message:='Independent operation recorded.';
     ELSE
       IF ((payload#>>'{followUp,day}')::date>=today AND length(btrim(payload#>>'{followUp,action}')) BETWEEN 1 AND 750)
         IS NOT TRUE THEN RETURN denied; END IF;
       verdict:='corrective'; message:='Corrective action recorded.';
     END IF;
     summary:=concat_ws(' · ',obs.days||'-day review',payload->>'due',verdict,payload#>>'{followUp,day}',payload#>>'{followUp,action}');
   END IF;
 END IF;
 stamp:=sha256(convert_to(jsonb_build_array(digest,w.head,b,p,r,owner_row,owner_version,obs,t,today)::text,'UTF8'));
 IF review->>'action'='prepare' THEN
   DELETE FROM delivery.drafts WHERE login=caller;
   INSERT INTO delivery.drafts(login,work,scope,chat,session_tag,fingerprint,expires)
     VALUES(caller,w.id,scope_key,(review->>'chat')::uuid,cmd->>'session',stamp,clock_timestamp()+interval '2 minutes')
     RETURNING * INTO draft;
   result:=jsonb_build_object('status','complete','preview',jsonb_build_object('token',draft.token,
     'summary',concat_ws(' · ',w.customer,w.title,summary),'expires',floor(extract(epoch FROM draft.expires)*1000)));
 ELSE
   DELETE FROM delivery.drafts WHERE login=caller AND work=w.id AND scope=scope_key AND fingerprint=stamp
     AND chat=(review->>'chat')::uuid AND session_tag=cmd->>'session' AND token=(review->>'token')::uuid
     AND expires>clock_timestamp() RETURNING * INTO draft;
   IF NOT FOUND THEN RETURN denied; END IF;
   IF review->>'action'='cancel' THEN RETURN '{"status":"complete","general":"Change cancelled."}'; END IF;
   IF op='report' AND payload->>'action'='submit' THEN
     INSERT INTO delivery.reports(work,baseline,evidence,author,acceptance_id,submitted)
       VALUES(w.id,b.baseline,b.evidence,caller,p.proof,payload);
   ELSIF op='report' THEN
     UPDATE delivery.reports SET decision=payload->>'decision',decided_by=caller,reason=payload->>'reason',
       decided=clock_timestamp() WHERE revision=r.revision;
   ELSIF op='coverage' THEN
     INSERT INTO delivery.coverage_history(work,changed_by,login,day,commitment)
       VALUES(w.id,caller,next_owner,(payload->>'day')::date,payload->>'commitment');
     INSERT INTO delivery.coverage VALUES(w.id,next_owner,(payload->>'day')::date,payload->>'commitment')
       ON CONFLICT(work) DO UPDATE SET login=excluded.login,day=excluded.day,commitment=excluded.commitment;
   ELSIF op='transfer' THEN
     UPDATE delivery.transfers SET replaced=today WHERE work=w.id AND replaced IS NULL;
     INSERT INTO delivery.transfers(work,proof,baseline,zone,day,owner_at_transfer,scope_revision,
       usage_min,quality_min,minutes_max,cents_max,proof_expires)
       VALUES(w.id,p.proof,b.baseline,b.zone,today,next_owner,w.scope_revision,b.usage_min,b.quality_min,b.minutes_max,b.cents_max,p.expires) RETURNING * INTO t;
     INSERT INTO delivery.windows VALUES(t.id,30,today+30),(t.id,90,today+90);
   ELSE
     INSERT INTO delivery.decisions VALUES(obs.id,caller,today,verdict,nullif(payload->'followUp','null'::jsonb));
   END IF;
   UPDATE delivery.work SET head=gen_random_uuid() WHERE id=w.id;
   INSERT INTO delivery.effects(actor,request,work,confirmation,action,fingerprint,scope,result)
     VALUES(caller,(payload->>'key')::uuid,w.id,draft.token,op,digest,scope_key,message);
   result:=jsonb_build_object('status','complete','general',message);
 END IF;
 IF clock_timestamp()>=least(a.ends,b.expires,target_end,p.expires,obs.expires,t.proof_expires,draft.expires)
   THEN RAISE insufficient_privilege; END IF;
 RETURN result;
END $$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA delivery FROM PUBLIC;
REVOKE ALL ON FUNCTION delivery.decorate(jsonb),delivery.accepted(delivery.work,delivery.basis)
  FROM turas_public_reader,turas_build_reviewer,turas_build_member1,turas_build_member2;
GRANT EXECUTE ON FUNCTION delivery.workspace(jsonb) TO turas_build_reviewer,turas_build_member1,turas_build_member2;
