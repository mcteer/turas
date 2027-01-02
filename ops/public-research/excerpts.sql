-- Apply once after profiles.sql. The parent owns visibility and lifetime.
CREATE TABLE public_research.excerpts (
  organization text NOT NULL,
  source text NOT NULL CHECK (source ~ '^https://www[.]youtube[.]com/watch[?]v=[a-zA-Z0-9_-]{11}$'),
  product text NOT NULL,
  timecode text NOT NULL CHECK (timecode ~ '^([0-9]{1,2}:)?[0-5]?[0-9]:[0-5][0-9]$'),
  reported boolean NOT NULL,
  excerpt text CHECK (length(btrim(excerpt)) BETWEEN 10 AND 480 AND excerpt !~ '[[:cntrl:]]'),
  CHECK (reported OR excerpt IS NOT NULL),
  captured timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization,source),
  FOREIGN KEY (organization,source) REFERENCES public_research.evidence ON DELETE CASCADE
);
REVOKE ALL ON public_research.excerpts FROM PUBLIC;
ALTER TABLE public_research.excerpts ENABLE ROW LEVEL SECURITY;
CREATE POLICY visible_clip ON public_research.excerpts TO turas_public_reader
  USING (EXISTS (SELECT FROM public_research.evidence e
    WHERE e.organization=excerpts.organization AND e.source=excerpts.source
    AND excerpts.product=ANY(e.products) AND e.review_by>statement_timestamp()));
GRANT SELECT, INSERT (organization,source,product,timecode,reported,excerpt)
  ON public_research.excerpts TO turas_public_reader;
CREATE TRIGGER serialize_clips BEFORE INSERT ON public_research.excerpts
FOR EACH STATEMENT EXECUTE FUNCTION public_research.serialize_write();

-- A new passage is an additional named vector, inaccessible to anonymous guidance.
CREATE POLICY clip_vectors ON public_research.embeddings TO turas_public_reader
  USING (EXISTS (SELECT FROM public_research.excerpts c
    WHERE c.organization=embeddings.organization AND c.source=embeddings.source
    AND embeddings.passage=c.organization||' | '||c.product||' | Public transcript | '||c.excerpt));

-- Corrections already invalidate dependent replies and embeddings. Keep an
-- excerpt on first product review only when that same product was accepted.
CREATE FUNCTION public_research.clear_corrected_clip() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  DELETE FROM public_research.excerpts WHERE organization=OLD.organization AND source=OLD.source
    AND (OLD.finding IS NOT NULL OR (product=ANY(NEW.products)) IS NOT TRUE);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public_research.clear_corrected_clip() FROM PUBLIC;
CREATE TRIGGER correct_clip AFTER UPDATE OF finding,products ON public_research.evidence
FOR EACH ROW WHEN ((OLD.finding,OLD.products) IS DISTINCT FROM (NEW.finding,NEW.products))
EXECUTE FUNCTION public_research.clear_corrected_clip();

-- Recheck against a fresh snapshot after waiting for a concurrent correction.
CREATE FUNCTION public_research.check_clip() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM public_research.evidence e
    WHERE e.organization=NEW.organization AND e.source=NEW.source
      AND e.finding IS NULL AND NEW.product=ANY(e.products) AND e.review_by>clock_timestamp()
  ) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public_research.check_clip() FROM PUBLIC;
CREATE TRIGGER check_clip BEFORE INSERT ON public_research.excerpts
FOR EACH ROW EXECUTE FUNCTION public_research.check_clip();

CREATE OR REPLACE FUNCTION public_research.check_passage() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM public_research.evidence e
    WHERE e.organization=NEW.organization AND e.source=NEW.source
      AND e.review_by>clock_timestamp()
      AND (NEW.passage=e.organization||' | '||array_to_string(e.products,', ')||' | '||coalesce(e.finding,'unreviewed source')
        OR EXISTS (SELECT FROM public_research.excerpts c
          WHERE (c.organization,c.source)=(e.organization,e.source) AND c.product=ANY(e.products)
            AND NEW.passage=c.organization||' | '||c.product||' | Public transcript | '||c.excerpt))
  ) THEN
    RAISE EXCEPTION 'Stale research passage';
  END IF;
  RETURN NEW;
END $$;
