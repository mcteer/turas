-- Apply once after schema.sql. Bind each vector to its exact public passage.
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;
CREATE TABLE public_research.embeddings (
  organization text NOT NULL,
  source text NOT NULL,
  passage text NOT NULL CHECK (length(passage) BETWEEN 1 AND 1024),
  model text NOT NULL DEFAULT 'openai/text-embedding-3-small'
    CHECK (model = 'openai/text-embedding-3-small'),
  embedding public.vector(1536) NOT NULL CHECK (public.vector_norm(embedding) > 0),
  PRIMARY KEY (organization, source, passage),
  FOREIGN KEY (organization, source) REFERENCES public_research.evidence ON DELETE CASCADE
);
REVOKE ALL ON public_research.embeddings FROM PUBLIC;
GRANT SELECT, INSERT ON public_research.embeddings TO turas_public_reader;
