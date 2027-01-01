-- Apply as the schema owner in one transaction. The installer supplies
-- reviewed practice text as a parameter, never as a public migration seed.
ALTER TABLE public_research.evidence
  ADD COLUMN review_by timestamptz NOT NULL DEFAULT (statement_timestamp()+interval '30 days');
UPDATE public_research.evidence SET review_by=observed+
  CASE WHEN finding IS NULL THEN interval '30 days' ELSE interval '90 days' END;
ALTER TABLE public_research.patterns
  ADD COLUMN guidance text CHECK (length(guidance) BETWEEN 1 AND 600),
  ADD COLUMN review_by timestamptz NOT NULL DEFAULT (statement_timestamp()+interval '30 days');

CREATE TABLE public_research.suppressed (marker bytea PRIMARY KEY);
CREATE TABLE public_research.revision (
  singleton boolean PRIMARY KEY CHECK (singleton),
  version bigint NOT NULL
);
INSERT INTO public_research.revision VALUES (true,1);
REVOKE ALL ON public_research.suppressed,public_research.revision FROM PUBLIC;
GRANT SELECT ON public_research.revision TO turas_public_reader;

-- An opaque equality check prevents trivial host, case and trailing slash
-- variants from resurrecting a retired source. Record known aliases too.
CREATE FUNCTION public_research.marker(locator text) RETURNS bytea
LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog AS $$
  SELECT sha256(convert_to(regexp_replace(rtrim(lower(locator),'/'),'^https://(www[.])?',''),'UTF8'))
$$;
REVOKE ALL ON FUNCTION public_research.marker(text) FROM PUBLIC;

CREATE FUNCTION public_research.reject_retired() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF EXISTS(SELECT FROM public_research.suppressed WHERE marker=public_research.marker(NEW.source)) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public_research.reject_retired() FROM PUBLIC;
CREATE TRIGGER reject_retired BEFORE INSERT OR UPDATE ON public_research.evidence
FOR EACH ROW EXECUTE FUNCTION public_research.reject_retired();

-- Only the owner can correct or withdraw. Preserve no retired text or
-- embeddings. A corrected passage must be embedded again.
CREATE FUNCTION public_research.invalidate() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_TABLE_NAME='evidence' THEN
    IF TG_OP='DELETE' THEN
      INSERT INTO public_research.suppressed VALUES (public_research.marker(OLD.source))
        ON CONFLICT DO NOTHING;
      IF FOUND THEN
        DELETE FROM public_research.evidence
          WHERE public_research.marker(source)=public_research.marker(OLD.source);
      END IF;
    ELSIF (NEW.organization,NEW.source) IS DISTINCT FROM (OLD.organization,OLD.source) THEN
      RAISE EXCEPTION 'Retire the old source before replacing its identity';
    ELSIF (NEW.finding,NEW.products) IS DISTINCT FROM (OLD.finding,OLD.products) THEN
      DELETE FROM public_research.embeddings WHERE organization=OLD.organization AND source=OLD.source;
    END IF;
  ELSIF TG_OP='UPDATE' AND OLD.guidance IS NOT NULL AND NEW.guidance IS DISTINCT FROM OLD.guidance AND NEW.embedding OPERATOR(public.=) OLD.embedding THEN
    RAISE EXCEPTION 'A correction needs a replacement vector';
  END IF;
  UPDATE public_research.revision SET version=version+1;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public_research.invalidate() FROM PUBLIC;
CREATE TRIGGER evidence_changed AFTER UPDATE OR DELETE ON public_research.evidence
FOR EACH ROW EXECUTE FUNCTION public_research.invalidate();
CREATE TRIGGER pattern_changed AFTER UPDATE OR DELETE ON public_research.patterns
FOR EACH ROW EXECUTE FUNCTION public_research.invalidate();

-- Expiry is enforced even during inactivity or cleanup failure. The runtime
-- cannot update deadlines or override them on insert.
ALTER TABLE public_research.evidence ENABLE ROW LEVEL SECURITY;
CREATE POLICY current_reports ON public_research.evidence FOR SELECT TO turas_public_reader
  USING (review_by>statement_timestamp());
CREATE POLICY discovery ON public_research.evidence FOR INSERT TO turas_public_reader
  WITH CHECK (finding IS NULL AND review_by<=statement_timestamp()+interval '30 days');
ALTER TABLE public_research.patterns ENABLE ROW LEVEL SECURITY;
CREATE POLICY current_patterns ON public_research.patterns FOR SELECT TO turas_public_reader
  USING (review_by>statement_timestamp() AND guidance IS NOT NULL);
ALTER TABLE public_research.embeddings ENABLE ROW LEVEL SECURITY;
CREATE POLICY current_vectors ON public_research.embeddings FOR ALL TO turas_public_reader
  USING (EXISTS (SELECT FROM public_research.evidence e
    WHERE e.organization=embeddings.organization AND e.source=embeddings.source
    AND embeddings.passage=e.organization||' | '||array_to_string(e.products,', ')||' | '||coalesce(e.finding,'unreviewed source')));

-- No caller-supplied timestamp or target. A quiet deployment can also run
-- this same operation from the protected maintenance connection.
CREATE FUNCTION public_research.purge_expired() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  DELETE FROM public_research.evidence WHERE review_by<=statement_timestamp();
  DELETE FROM public_research.patterns WHERE review_by<=statement_timestamp();
END $$;
REVOKE ALL ON FUNCTION public_research.purge_expired() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public_research.purge_expired() TO turas_public_reader;

-- Serialize the short local writes only. External calls run outside these
-- transactions. A volatile trigger takes a fresh snapshot after lock waits.
CREATE FUNCTION public_research.serialize_write() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Research mutations require read committed';
  END IF;
  PERFORM pg_advisory_xact_lock(72413, 862);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public_research.serialize_write() FROM PUBLIC;
CREATE TRIGGER serialize_reports BEFORE INSERT OR UPDATE OR DELETE ON public_research.evidence
FOR EACH STATEMENT EXECUTE FUNCTION public_research.serialize_write();
CREATE TRIGGER serialize_vectors BEFORE INSERT OR UPDATE OR DELETE ON public_research.embeddings
FOR EACH STATEMENT EXECUTE FUNCTION public_research.serialize_write();

CREATE FUNCTION public_research.check_passage() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM public_research.evidence e
    WHERE e.organization=NEW.organization AND e.source=NEW.source
      AND e.review_by>clock_timestamp()
      AND NEW.passage=e.organization||' | '||array_to_string(e.products,', ')||' | '||coalesce(e.finding,'unreviewed source')
  ) THEN
    RAISE EXCEPTION 'Stale research passage';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public_research.check_passage() FROM PUBLIC;
CREATE TRIGGER check_passage BEFORE INSERT OR UPDATE ON public_research.embeddings
FOR EACH ROW EXECUTE FUNCTION public_research.check_passage();

-- Receipts need an operation identity, never an attributed company.
UPDATE public_research.lookups SET organization='Research';
CREATE FUNCTION public_research.minimize_lookup() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  NEW.organization:='Research';
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public_research.minimize_lookup() FROM PUBLIC;
CREATE TRIGGER minimize_lookup BEFORE INSERT ON public_research.lookups
FOR EACH ROW EXECUTE FUNCTION public_research.minimize_lookup();

-- A decision is attached only to a generic practice, never to a company.
-- Replacing a practice overwrites its text and vector in the same transaction.
ALTER TABLE public_research.patterns
  ADD COLUMN series uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  ADD COLUMN edition integer NOT NULL DEFAULT 1 CHECK (edition>0);
CREATE TABLE public_research.decisions (
  series uuid REFERENCES public_research.patterns(series) ON DELETE CASCADE,
  edition integer CHECK (edition>1),
  prior_design text NOT NULL,
  next_design text NOT NULL,
  outcome text NOT NULL,
  PRIMARY KEY(series,edition)
);
REVOKE ALL ON public_research.decisions FROM PUBLIC;
ALTER TABLE public_research.decisions ENABLE ROW LEVEL SECURITY;
CREATE POLICY eligible_history ON public_research.decisions FOR SELECT TO turas_public_reader
  USING (EXISTS (SELECT FROM public_research.patterns p WHERE p.series=decisions.series));
GRANT SELECT ON public_research.decisions TO turas_public_reader;

-- The protected operator verifies the evidence and identities out of band.
-- Inputs are attestations, not a way for a build session to grant authority.
CREATE FUNCTION public_research.supersede(
  target uuid, expected integer, proposal text, replacement public.vector,
  previous_design text, proposed_design text, metric text,
  baseline numeric, measured numeric, minimum_gain numeric,
  comparable boolean, safeguards_passed boolean, reproduced boolean,
  proposer uuid, approver uuid, approved boolean
) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE
  prior public_research.patterns%ROWTYPE;
  change numeric;
  designs constant text[]:=ARRAY[
    'unrestricted egress','destination allowlist','network disabled',
    'in-process secrets','managed credentials','isolated credentials',
    'manual review','automated checks','independent validation',
    'manual deployment','staged release','feature flags',
    'manual recovery','verified rollback','scoped tool approval',
    'shared caching','private caching','request isolation','per-task isolation'
  ];
BEGIN
  SELECT * INTO STRICT prior FROM public_research.patterns
    WHERE series=target AND edition=expected AND review_by>clock_timestamp() FOR UPDATE;
  IF comparable IS NOT TRUE OR safeguards_passed IS NOT TRUE OR reproduced IS NOT TRUE
    OR approved IS NOT TRUE OR proposer IS NULL OR approver IS NULL OR proposer=approver
    OR previous_design IS NULL OR proposed_design IS NULL OR previous_design=proposed_design
    OR NOT (previous_design=ANY(designs)) OR NOT (proposed_design=ANY(designs))
    OR (expected>1 AND NOT EXISTS (SELECT FROM public_research.decisions
        WHERE series=target AND edition=expected AND next_design=previous_design))
    OR metric IS NULL OR metric NOT IN ('latency','failure rate','recovery time','cost per task','success rate','coverage')
    OR baseline IS NULL OR measured IS NULL OR minimum_gain IS NULL
    OR baseline<0 OR measured<0 OR minimum_gain<=0
    OR greatest(baseline,measured,minimum_gain)>1000000000000
    OR (metric IN ('failure rate','success rate','coverage') AND greatest(baseline,measured)>100)
    OR proposal IS NULL OR btrim(proposal)='' OR proposal=prior.guidance
    OR replacement IS NULL OR replacement OPERATOR(public.=) prior.embedding THEN
    RAISE EXCEPTION 'Replacement evidence incomplete';
  END IF;
  change:=CASE WHEN metric IN ('success rate','coverage') THEN measured-baseline ELSE baseline-measured END;
  IF change<minimum_gain THEN RAISE EXCEPTION 'Outcome threshold missed'; END IF;
  UPDATE public_research.patterns SET guidance=proposal,embedding=replacement,edition=expected+1,
    review_by=clock_timestamp()+CASE WHEN purpose='validation' THEN interval '30 days' ELSE interval '90 days' END
    WHERE series=target;
  INSERT INTO public_research.decisions VALUES(target,expected+1,previous_design,proposed_design,metric);
END $$;
REVOKE ALL ON FUNCTION public_research.supersede FROM PUBLIC;
