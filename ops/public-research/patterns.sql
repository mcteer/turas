-- Operator-reviewed codes only. No relation to named evidence or its vectors.
CREATE TABLE public_research.patterns (
  sector text NOT NULL CHECK (sector IN ('general','banking')),
  product text NOT NULL CHECK (product IN ('Vercel Sandbox','Edge Config','Next.js','AI SDK','Instant Rollback')),
  purpose text NOT NULL CHECK (purpose IN ('isolation','validation','experimentation','deployment','tools','recovery')),
  control text NOT NULL CHECK (control IN ('egress','credentials','scope','evidence','fallback','verification','approval','compatibility')),
  embedding public.vector(1536) NOT NULL CHECK (public.vector_norm(embedding)>0),
  PRIMARY KEY (sector, product, purpose, control)
);
REVOKE ALL ON public_research.patterns FROM PUBLIC;
GRANT SELECT ON public_research.patterns TO turas_public_reader;
