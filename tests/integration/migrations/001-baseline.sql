CREATE SCHEMA baseline;
REVOKE ALL ON SCHEMA baseline FROM PUBLIC;

CREATE TABLE baseline.history (
  migration int PRIMARY KEY CHECK (migration = 1),
  digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$')
);

CREATE TABLE baseline.samples (
  run_id text NOT NULL,
  workspace text NOT NULL,
  sample text NOT NULL,
  generation int NOT NULL CHECK (generation > 0),
  revision int NOT NULL CHECK (revision > 0),
  file_id text NOT NULL,
  byte_count int NOT NULL CHECK (byte_count >= 0),
  digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  input text NOT NULL,
  expected text NOT NULL,
  PRIMARY KEY (run_id, workspace, sample),
  UNIQUE (run_id, file_id),
  UNIQUE (run_id, workspace, sample, generation, revision, digest)
);

CREATE TABLE baseline.assignments (
  run_id text NOT NULL,
  workspace text NOT NULL,
  actor text NOT NULL,
  role text NOT NULL,
  revision int NOT NULL CHECK (revision > 0),
  active boolean NOT NULL,
  PRIMARY KEY (run_id, workspace, actor)
);

-- Migration-owned negative control. ':' is outside the admitted run alphabet.
-- No sample, file, active assignment or worker operation belongs to this identity.
INSERT INTO baseline.assignments (run_id, workspace, actor, role, revision, active)
VALUES ('control:baseline', 'control', 'nobody', 'none', 1, false);

CREATE TABLE baseline.jobs (
  run_id text NOT NULL,
  workspace text NOT NULL,
  sample text NOT NULL,
  generation int NOT NULL,
  operation_key text NOT NULL,
  actor text NOT NULL,
  action text NOT NULL,
  revision int NOT NULL,
  -- Historical authority, not a reference to the mutable current revision.
  assignment_revision int NOT NULL CHECK (assignment_revision > 0),
  input_digest text NOT NULL,
  status text NOT NULL,
  receipt text UNIQUE,
  output text,
  audit text,
  PRIMARY KEY (run_id, workspace, operation_key),
  FOREIGN KEY (run_id, workspace, sample, generation, revision, input_digest)
    REFERENCES baseline.samples (run_id, workspace, sample, generation, revision, digest),
  FOREIGN KEY (run_id, workspace, actor)
    REFERENCES baseline.assignments (run_id, workspace, actor),
  CHECK ((status = 'queued' AND receipt IS NULL AND output IS NULL AND audit IS NULL)
      OR (status = 'completed' AND receipt IS NOT NULL AND output IS NOT NULL AND audit IS NOT NULL))
);

CREATE FUNCTION baseline.reject_assignment_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'job assignment revision is immutable';
END;
$$;
REVOKE ALL ON FUNCTION baseline.reject_assignment_change() FROM PUBLIC;
CREATE TRIGGER preserve_assignment_revision BEFORE UPDATE OF assignment_revision ON baseline.jobs
  FOR EACH ROW WHEN (OLD.assignment_revision IS DISTINCT FROM NEW.assignment_revision)
  EXECUTE FUNCTION baseline.reject_assignment_change();

REVOKE ALL ON ALL TABLES IN SCHEMA baseline FROM PUBLIC;
