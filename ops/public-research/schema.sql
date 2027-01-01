-- One-time, transactional installation. The deployment operator supplies the password
-- through a transaction-local parameter. The runtime cannot change reviewed facts.
CREATE ROLE turas_public_reader NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE SCHEMA public_research;
REVOKE ALL ON SCHEMA public_research FROM PUBLIC;
CREATE TABLE public_research.evidence (
  organization text NOT NULL CHECK (organization ~ '^[A-Za-z0-9 ]{2,64}$'),
  source text NOT NULL CHECK (length(source) <= 512 AND source LIKE 'https://%'),
  published date,
  observed timestamptz NOT NULL DEFAULT clock_timestamp(),
  finding text CHECK (length(finding) BETWEEN 1 AND 400),
  products text[] NOT NULL CHECK (cardinality(products) BETWEEN 1 AND 16),
  PRIMARY KEY (organization, source)
);
CREATE TABLE public_research.lookups (
  request uuid PRIMARY KEY,
  organization text NOT NULL CHECK (organization ~ '^[A-Za-z0-9 ]{2,64}$'),
  started timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE public_research.receipts (
  request uuid REFERENCES public_research.lookups,
  step smallint CHECK (step BETWEEN 1 AND 4),
  receipt text UNIQUE NOT NULL CHECK (length(receipt) BETWEEN 1 AND 128),
  credits smallint NOT NULL CHECK (credits BETWEEN 0 AND 4),
  PRIMARY KEY(request, step)
);
REVOKE ALL ON ALL TABLES IN SCHEMA public_research FROM PUBLIC;
GRANT USAGE ON SCHEMA public_research TO turas_public_reader;
GRANT SELECT, INSERT (organization, source, published, products)
  ON public_research.evidence TO turas_public_reader;
GRANT INSERT (request, organization) ON public_research.lookups TO turas_public_reader;
GRANT INSERT (request, step, receipt, credits) ON public_research.receipts TO turas_public_reader;
