-- Only ballots can refer to an excerpt. The searchable pattern contains
-- controlled values only. An owner-only dependency removes derived answers.
CREATE TABLE public_research.practice (
  product text PRIMARY KEY, purpose text NOT NULL, control text NOT NULL, recommendation text NOT NULL
);
REVOKE ALL ON public_research.practice FROM PUBLIC;
INSERT INTO public_research.practice VALUES
 ('Vercel Sandbox','isolation','verification','Verify isolation by running two independent workloads and checking that files and state created by one are unavailable to the other.'),
 ('Edge Config','experimentation','scope','Limit the first rollout to a defined cohort. Compare its error rate and latency with the baseline before expanding.'),
 ('Next.js','deployment','compatibility','Test old and new clients against the deployment during a rolling release. Check server action compatibility before promotion.'),
 ('AI SDK','tools','verification','Validate tool input against its schema and verify the resulting state before reporting a successful action.'),
 ('Instant Rollback','recovery','verification','Verify recovery after rollback by exercising the affected user journey and comparing its error rate with the pre-incident baseline.');
CREATE TABLE public_research.ballots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  author name NOT NULL CHECK(author IN ('turas_build_member1','turas_build_member2')),
  organization text NOT NULL, source text NOT NULL,
  FOREIGN KEY(organization,source) REFERENCES public_research.excerpts ON DELETE CASCADE,
  UNIQUE(organization,source),
  reserved uuid UNIQUE,
  series uuid UNIQUE REFERENCES public_research.patterns(series) ON DELETE CASCADE
);
REVOKE ALL ON public_research.ballots FROM PUBLIC;
CREATE FUNCTION public_research.retire_ballot() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF TG_TABLE_NAME='ballots' THEN
    DELETE FROM public_research.patterns WHERE series=OLD.series;
  ELSE
    DELETE FROM public_research.ballots WHERE organization=OLD.organization AND source=OLD.source;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public_research.retire_ballot() FROM PUBLIC;
CREATE TRIGGER retire_pattern AFTER DELETE ON public_research.ballots
  FOR EACH ROW WHEN (OLD.series IS NOT NULL) EXECUTE FUNCTION public_research.retire_ballot();
CREATE TRIGGER expire_ballot AFTER UPDATE ON public_research.excerpts
  FOR EACH ROW EXECUTE FUNCTION public_research.retire_ballot();
CREATE TRIGGER correct_ballot AFTER UPDATE OF products,finding ON public_research.evidence
  FOR EACH ROW WHEN ((OLD.products,OLD.finding) IS DISTINCT FROM (NEW.products,NEW.finding))
  EXECUTE FUNCTION public_research.retire_ballot();

CREATE FUNCTION public_research.guidance(cmd jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  reviewer constant boolean:=session_user='turas_build_reviewer';
  op constant text:=cmd->>'action';
  ballot public_research.ballots;
  rev text; data jsonb; published uuid;
BEGIN
  IF session_user NOT IN ('turas_build_reviewer','turas_build_member1','turas_build_member2')
    OR current_setting('transaction_isolation')<>'read committed' OR op IS NULL THEN RAISE insufficient_privilege; END IF;
  PERFORM pg_advisory_xact_lock(72413,862);
  PERFORM public_research.purge_expired();
  SELECT version::text INTO STRICT rev FROM public_research.revision;
  IF op<>'guidanceQueue' AND cmd->>'revision' IS DISTINCT FROM rev THEN RAISE serialization_failure; END IF;
  IF op='suggestGuidance' AND NOT reviewer THEN
    INSERT INTO public_research.ballots(author,organization,source)
      SELECT session_user,x.organization,x.source FROM public_research.excerpts x
      JOIN public_research.evidence e USING(organization,source)
      WHERE x.organization=cmd->>'organization' AND x.source=cmd->>'source'
        AND x.excerpt IS NOT NULL AND x.product IN (SELECT product FROM public_research.practice) AND x.product=ANY(e.products)
        AND e.review_by>clock_timestamp() AND EXISTS(SELECT FROM public_research.turns t
          WHERE t.owner=session_user AND t.reply->'reports' @>
            jsonb_build_array(jsonb_build_object('organization',x.organization,'source',x.source)));
    IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
  ELSIF reviewer AND op='guidanceQueue' THEN
    SELECT coalesce(jsonb_agg(q),'[]') INTO data FROM (
      SELECT b.id,b.series,
        CASE WHEN b.series IS NULL THEN x.excerpt END excerpt,
        CASE WHEN b.series IS NULL THEN x.timecode END timecode,
        CASE WHEN b.series IS NULL THEN x.source END source,x.product,c.recommendation FROM public_research.ballots b
      JOIN public_research.excerpts x USING(organization,source) JOIN public_research.practice c ON c.product=x.product
      JOIN public_research.evidence e USING(organization,source)
      WHERE e.review_by>clock_timestamp() AND b.author<>session_user
      ORDER BY b.series NULLS FIRST,b.id LIMIT 1000
    ) q;
    RETURN jsonb_build_object('revision',rev,'guidance',data);
  ELSIF reviewer AND op='reserveGuidance' THEN
    UPDATE public_research.ballots b SET reserved=gen_random_uuid()
      FROM public_research.excerpts x JOIN public_research.practice c ON c.product=x.product
      WHERE b.id=(cmd->>'proposal')::uuid AND b.author<>session_user AND b.series IS NULL AND b.reserved IS NULL
        AND b.organization=x.organization AND b.source=x.source
        AND NOT EXISTS(SELECT FROM public_research.patterns p WHERE p.sector='general'
          AND (p.product,p.purpose,p.control)=(c.product,c.purpose,c.control))
        AND NOT EXISTS(SELECT FROM public_research.ballots other JOIN public_research.excerpts other_clip
          USING(organization,source) WHERE other.reserved IS NOT NULL AND other_clip.product=x.product)
      RETURNING jsonb_build_object('reservation',b.reserved,'recommendation',c.recommendation) INTO STRICT data;
    RETURN data;
  ELSIF reviewer AND op IN ('publishGuidance','rejectGuidance','withdrawGuidance') THEN
    SELECT * INTO STRICT ballot FROM public_research.ballots WHERE id=(cmd->>'proposal')::uuid
      AND author<>session_user FOR UPDATE;
    IF op='withdrawGuidance' THEN
      IF ballot.series IS NULL OR cmd->>'confirm' IS DISTINCT FROM ballot.series::text THEN RAISE insufficient_privilege; END IF;
      DELETE FROM public_research.ballots WHERE id=ballot.id;
    ELSIF ballot.series IS NOT NULL THEN RAISE serialization_failure;
    ELSIF op='rejectGuidance' THEN
      DELETE FROM public_research.ballots WHERE id=ballot.id;
    ELSE
      IF ballot.reserved IS NULL OR cmd->>'reservation' IS DISTINCT FROM ballot.reserved::text THEN
        RAISE insufficient_privilege;
      END IF;
      INSERT INTO public_research.patterns(sector,product,purpose,control,guidance,embedding,review_by)
        SELECT 'general',c.product,c.purpose,c.control,c.recommendation,
          (cmd->>'embedding')::public.vector,least(e.review_by,clock_timestamp()+interval '30 days')
        FROM public_research.excerpts x JOIN public_research.evidence e USING(organization,source)
        JOIN public_research.practice c ON c.product=x.product
        WHERE x.organization=ballot.organization AND x.source=ballot.source AND x.excerpt IS NOT NULL
          AND x.product IN (SELECT product FROM public_research.practice) AND x.product=ANY(e.products) AND e.review_by>clock_timestamp()
        RETURNING series INTO STRICT published;
      UPDATE public_research.ballots SET series=published WHERE id=ballot.id;
    END IF;
  ELSE RAISE insufficient_privilege; END IF;
  UPDATE public_research.revision SET version=version+1 RETURNING version::text INTO rev;
  RETURN jsonb_build_object('revision',rev);
END $$;
REVOKE ALL ON FUNCTION public_research.guidance(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public_research.guidance(jsonb) TO turas_build_reviewer,turas_build_member1,turas_build_member2;
