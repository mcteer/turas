-- Install atomically as the owner. Distinct logins, no table grants or domain roles.
CREATE ROLE turas_build_reviewer NOLOGIN NOINHERIT;
CREATE ROLE turas_build_member1 NOLOGIN NOINHERIT;
CREATE ROLE turas_build_member2 NOLOGIN NOINHERIT;
CREATE TABLE public_research.chats (
  owner name NOT NULL, id uuid NOT NULL, title text NOT NULL CHECK(length(btrim(title)) BETWEEN 1 AND 80),
  archived boolean NOT NULL DEFAULT false, changed timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(owner,id)
);
CREATE TABLE public_research.turns (
  owner name NOT NULL, chat uuid NOT NULL, turn uuid NOT NULL,
  position bigint GENERATED ALWAYS AS IDENTITY, question text NOT NULL CHECK(length(question) BETWEEN 1 AND 4000),
  reply jsonb NOT NULL CHECK(jsonb_typeof(reply)='object' AND length(reply::text)<=32768),
  PRIMARY KEY(owner,chat,turn), FOREIGN KEY(owner,chat) REFERENCES public_research.chats ON DELETE CASCADE
);
CREATE TABLE public_research.proposals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), author name NOT NULL,
  organization text NOT NULL, source text NOT NULL, product text NOT NULL,
  UNIQUE(organization,source), FOREIGN KEY(organization,source) REFERENCES public_research.evidence ON DELETE CASCADE
);
REVOKE ALL ON public_research.chats,public_research.turns,public_research.proposals FROM PUBLIC;

-- Never retain withdrawn excerpts, source URLs, vectors or caption hints in a saved answer.
-- Track a corrected notice with an opaque marker so subsequent removal also clears the link.
CREATE FUNCTION public_research.redact_turns() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE
  marker_key text;
  replacement text;
  removed constant jsonb:=jsonb_build_object('answer','This context was removed.');
BEGIN
  IF TG_TABLE_NAME='evidence' THEN
    marker_key:=encode(public_research.marker(OLD.source),'hex');
    IF TG_OP='UPDATE' THEN
      DELETE FROM public_research.proposals WHERE organization=OLD.organization AND source=OLD.source;
      IF NEW.finding IS NOT NULL AND NEW.review_by>clock_timestamp() THEN replacement:=NEW.organization; END IF;
    END IF;
    UPDATE public_research.turns SET reply=CASE WHEN replacement IS NULL THEN removed ELSE
      jsonb_build_object('answer','This context was replaced by updated information.',
        'replacement',replacement,'marker',marker_key) END
      WHERE reply->'matched' ? OLD.source OR reply->>'marker'=marker_key OR reply->'reports' @>
        jsonb_build_array(jsonb_build_object('organization',OLD.organization,'source',OLD.source));
  ELSE
    UPDATE public_research.turns SET reply=CASE WHEN TG_OP='DELETE' THEN removed ELSE
      jsonb_build_object('answer','This context was replaced by updated information. Ask again for the current guidance.',
        'series',jsonb_build_array(OLD.series)) END
      WHERE reply->'series' ? OLD.series::text;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public_research.redact_turns() FROM PUBLIC;
CREATE TRIGGER redact_reports AFTER UPDATE OR DELETE ON public_research.evidence
FOR EACH ROW EXECUTE FUNCTION public_research.redact_turns();
CREATE TRIGGER redact_guidance AFTER UPDATE OR DELETE ON public_research.patterns
FOR EACH ROW EXECUTE FUNCTION public_research.redact_turns();
CREATE TRIGGER serialize_guidance BEFORE INSERT OR UPDATE OR DELETE ON public_research.patterns
FOR EACH STATEMENT EXECUTE FUNCTION public_research.serialize_write();

CREATE FUNCTION public_research.history(cmd jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  actor constant name:=session_user;
  reviewer constant boolean:=session_user='turas_build_reviewer';
  op constant text:=cmd->>'action';
  key constant uuid:=(cmd->>'id')::uuid;
  rev text;
  submission public_research.proposals%ROWTYPE;
  result jsonb:='{}';
BEGIN
  IF actor NOT IN ('turas_build_reviewer','turas_build_member1','turas_build_member2')
    OR current_setting('transaction_isolation')<>'read committed' THEN
    RAISE insufficient_privilege;
  END IF;
  PERFORM pg_advisory_xact_lock(72413,862);
  PERFORM public_research.purge_expired();
  SELECT version::text INTO STRICT rev FROM public_research.revision;
  IF op IN ('queue','approve','reject','eraseSource') AND NOT reviewer THEN RAISE insufficient_privilege; END IF;
  IF op IN ('approve','reject','eraseSource','propose') AND cmd->>'revision' IS DISTINCT FROM rev THEN
    RAISE serialization_failure;
  END IF;
  IF op='append' THEN
    IF cmd#>>'{reply,revision}' IS DISTINCT FROM rev THEN RAISE serialization_failure; END IF;
    IF cmd->>'create'='true' THEN
      INSERT INTO public_research.chats(owner,id,title) VALUES(actor,key,left(btrim(cmd->>'question'),80));
    END IF;
    UPDATE public_research.chats SET changed=clock_timestamp() WHERE owner=actor AND id=key AND NOT archived;
    IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
    INSERT INTO public_research.turns(owner,chat,turn,question,reply)
      VALUES(actor,key,(cmd->>'turn')::uuid,cmd->>'question',cmd->'reply');
  ELSIF op='rename' THEN
    UPDATE public_research.chats SET title=btrim(cmd->>'title') WHERE owner=actor AND id=key;
    IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
  ELSIF op='archive' THEN
    UPDATE public_research.chats SET archived=(cmd->>'archived')::boolean WHERE owner=actor AND id=key;
    IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
  ELSIF op='erase' AND cmd->>'confirm'=key::text THEN
    DELETE FROM public_research.chats WHERE owner=actor AND id=key;
    IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
  ELSIF op='propose' THEN
    IF reviewer THEN RAISE insufficient_privilege; END IF;
    INSERT INTO public_research.proposals(author,organization,source,product)
      SELECT actor,e.organization,e.source,cmd->>'product' FROM public_research.evidence e
      WHERE e.finding IS NULL AND e.source=cmd->>'source' AND e.organization=cmd->>'organization' AND cmd->>'product'=ANY(e.products)
      AND e.review_by>clock_timestamp() AND EXISTS(SELECT FROM public_research.turns t WHERE t.owner=actor
        AND t.reply->'reports' @> jsonb_build_array(jsonb_build_object('source',e.source,'organization',e.organization)));
    IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
  ELSIF op IN ('approve','reject') THEN
    DELETE FROM public_research.proposals WHERE id=(cmd->>'proposal')::uuid AND author<>actor RETURNING * INTO STRICT submission;
    IF op='approve' THEN
      UPDATE public_research.evidence SET products=ARRAY[submission.product],
        finding=organization||' reported using '||submission.product||'.',
        review_by=clock_timestamp()+interval '90 days'
        WHERE finding IS NULL AND organization=submission.organization AND source=submission.source AND review_by>clock_timestamp();
      IF NOT FOUND THEN RAISE serialization_failure; END IF;
    END IF;
  ELSIF op='eraseSource' AND cmd->>'confirm'=cmd->>'source' THEN
    DELETE FROM public_research.evidence WHERE source=cmd->>'source' AND organization=cmd->>'organization';
    IF NOT FOUND THEN RAISE serialization_failure; END IF;
  ELSIF op='queue' THEN
    SELECT jsonb_build_object('queue',coalesce(jsonb_agg(q),'[]')) INTO result FROM (
      SELECT p.id,e.organization,e.source,e.finding,e.published,e.review_by,p.product FROM public_research.evidence e
      LEFT JOIN public_research.proposals p USING(organization,source)
      WHERE e.review_by>clock_timestamp() ORDER BY p.id NULLS LAST,e.review_by,e.source,e.organization LIMIT 1000
    ) q;
  ELSIF op IS NULL OR op NOT IN ('list','open') THEN RAISE insufficient_privilege;
  END IF;
  IF op IN ('open','append') THEN
    IF NOT EXISTS(SELECT FROM public_research.chats WHERE owner=actor AND id=key) THEN RAISE insufficient_privilege; END IF;
    SELECT jsonb_build_object('messages',coalesce(jsonb_agg((reply-'marker'-'series')||
      jsonb_build_object('question',question,'id',position,'revision',rev) ORDER BY position),'[]')) INTO result
      FROM (SELECT * FROM public_research.turns WHERE owner=actor AND chat=key AND position<coalesce((cmd->>'before')::bigint,9223372036854775807)
        ORDER BY position DESC LIMIT 40) t;
  END IF;
  RETURN result||jsonb_build_object('revision',rev,'threads',coalesce((SELECT jsonb_agg(c) FROM
    (SELECT id,title,archived FROM public_research.chats WHERE owner=actor
      ORDER BY changed DESC,id LIMIT 1000) c),'[]'));
END $$;
REVOKE ALL ON FUNCTION public_research.history(jsonb) FROM PUBLIC;
GRANT USAGE ON SCHEMA public_research TO turas_build_reviewer,turas_build_member1,turas_build_member2;
GRANT EXECUTE ON FUNCTION public_research.history(jsonb) TO turas_build_reviewer,turas_build_member1,turas_build_member2;
