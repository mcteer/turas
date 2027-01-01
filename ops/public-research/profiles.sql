-- Additive after history.sql. A new hint never overwrites a reviewed product
-- or extends its expiry. The owning evidence row controls access and erasure.
CREATE TABLE public_research.profile_observations (
  organization text NOT NULL,
  source text NOT NULL,
  signal text NOT NULL CHECK (signal IN (
    'customer story','Vercel Sandbox','AI Gateway','AI SDK','Edge Config',
    'Vercel Functions','Vercel Firewall','Fluid Compute','Vercel Blob',
    'Vercel Analytics','Speed Insights','Vercel Workflows','Vercel Agent',
    'Vercel Observability','Instant Rollback','Next.js','Turborepo','v0'
  )),
  observed timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization, source, signal),
  FOREIGN KEY (organization, source) REFERENCES public_research.evidence ON DELETE CASCADE,
  CHECK (signal <> 'customer story' OR (
    source ~ '^https://vercel[.]com/customers/[a-z0-9-]{2,180}$'
    AND position('-'||replace(lower(organization),' ','-')||'-' IN '-'||split_part(source,'/',5)||'-')>0
  ))
);
REVOKE ALL ON public_research.profile_observations FROM PUBLIC;
ALTER TABLE public_research.profile_observations ENABLE ROW LEVEL SECURITY;
CREATE POLICY active_source ON public_research.profile_observations TO turas_public_reader
  USING (EXISTS (SELECT FROM public_research.evidence e
    WHERE e.organization=profile_observations.organization AND e.source=profile_observations.source
    AND e.review_by>statement_timestamp()));
CREATE TRIGGER serialize_observations BEFORE INSERT ON public_research.profile_observations
FOR EACH STATEMENT EXECUTE FUNCTION public_research.serialize_write();
GRANT SELECT, INSERT (organization,source,signal) ON public_research.profile_observations TO turas_public_reader;
