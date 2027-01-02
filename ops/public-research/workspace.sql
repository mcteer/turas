-- Apply atomically. No members, assignments or customer records are provisioned by this migration.
CREATE SCHEMA delivery;
REVOKE ALL ON SCHEMA delivery FROM PUBLIC;
CREATE TABLE delivery.members (
  login name PRIMARY KEY CHECK(login IN ('turas_build_reviewer','turas_build_member1','turas_build_member2')),
  employee boolean NOT NULL,
  active boolean NOT NULL DEFAULT false,
  generation uuid NOT NULL DEFAULT gen_random_uuid()
);
-- One delivery scope per engagement. Private assessments are owner-reviewed inputs.
CREATE TABLE delivery.work (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope_revision uuid NOT NULL DEFAULT gen_random_uuid(),
  track text NOT NULL DEFAULT 'engineering' CHECK(track IN ('engineering','business')),
  customer_id uuid NOT NULL,
  customer text NOT NULL CHECK(length(customer) BETWEEN 1 AND 180),
  title text NOT NULL CHECK(length(title) BETWEEN 1 AND 180),
  team text NOT NULL CHECK(team IN ('FDE','Partner')),
  lead text NOT NULL, started date NOT NULL, target date,
  goal text NOT NULL CHECK(length(goal)<=3000), summary text NOT NULL CHECK(length(summary)<=2000),
  health text CHECK(health IN ('On Track','At Risk','Blocked')),
  progress integer CHECK(progress BETWEEN 0 AND 100),
  head uuid NOT NULL DEFAULT gen_random_uuid(),
  closed boolean NOT NULL DEFAULT false
);
CREATE TABLE delivery.assignments (
  login name REFERENCES delivery.members ON DELETE CASCADE,
  work uuid REFERENCES delivery.work ON DELETE CASCADE,
  starts timestamptz NOT NULL, ends timestamptz NOT NULL CHECK(ends>starts),
  generation uuid NOT NULL DEFAULT gen_random_uuid(),
  PRIMARY KEY(login,work)
);
CREATE TABLE delivery.assessments (
  work uuid PRIMARY KEY REFERENCES delivery.work ON DELETE CASCADE,
  reviewed timestamptz NOT NULL, expires timestamptz NOT NULL CHECK(expires>reviewed),
  projection jsonb NOT NULL CHECK(jsonb_typeof(projection)='object' AND octet_length(projection::text)<=32768)
);
CREATE TABLE delivery.positions (
  login name PRIMARY KEY REFERENCES delivery.members ON DELETE CASCADE,
  work uuid NOT NULL REFERENCES delivery.work ON DELETE CASCADE,
  scope text NOT NULL, filters jsonb NOT NULL
);
CREATE TABLE delivery.drafts (
  login name PRIMARY KEY REFERENCES delivery.members ON DELETE CASCADE,
  work uuid NOT NULL REFERENCES delivery.work ON DELETE CASCADE,
  scope text NOT NULL, chat uuid NOT NULL, session_tag text NOT NULL,
  fingerprint bytea NOT NULL, token uuid NOT NULL DEFAULT gen_random_uuid(), expires timestamptz NOT NULL
);
CREATE TABLE delivery.entries (
  actor name NOT NULL, work uuid NOT NULL REFERENCES delivery.work ON DELETE CASCADE,
  effect uuid UNIQUE NOT NULL DEFAULT gen_random_uuid(), created timestamptz NOT NULL DEFAULT clock_timestamp(),
  payload jsonb NOT NULL, request uuid NOT NULL, scope text NOT NULL,
  PRIMARY KEY(actor,request)
);
CREATE FUNCTION delivery.rotate() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN NEW.generation:=gen_random_uuid(); RETURN NEW; END $$;
CREATE TRIGGER membership_change BEFORE UPDATE ON delivery.members FOR EACH ROW EXECUTE FUNCTION delivery.rotate();
CREATE TRIGGER assignment_change BEFORE UPDATE ON delivery.assignments FOR EACH ROW EXECUTE FUNCTION delivery.rotate();

CREATE FUNCTION delivery.workspace(cmd jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE
  caller constant name:=session_user;
  op constant text:=cmd->>'action';
  member delivery.members; w delivery.work; a delivery.assignments;
  draft delivery.drafts; review jsonb:=cmd->'review';
  prior delivery.entries; assigned boolean; scope_key text; assessment jsonb;
  restored jsonb; valid_until timestamptz:='infinity';
  item jsonb; rows_out jsonb:='[]'; entry jsonb:=cmd->'entry'; receipt uuid;
  denied constant jsonb:='{"status":"blocked"}';
BEGIN
  IF current_setting('transaction_isolation')<>'read committed' OR op IS NULL OR
     op NOT IN ('rememberList','directory','engagements','profile','engagement','saveEntry') THEN RETURN denied; END IF;
  SELECT * INTO member FROM delivery.members WHERE login=caller AND active FOR SHARE;
  IF NOT FOUND THEN RETURN denied; END IF;
  FOR w IN SELECT x.* FROM delivery.work x WHERE NOT x.closed
      AND (op IN ('rememberList','directory','engagements') OR x.id=(cmd->>'selection')::uuid)
      AND (member.employee OR EXISTS(SELECT FROM delivery.assignments s WHERE s.login=caller AND s.work=x.id AND s.starts<=clock_timestamp() AND s.ends>clock_timestamp()))
      ORDER BY x.id LIMIT 101 LOOP
    IF op='saveEntry' THEN
      SELECT * INTO w FROM delivery.work WHERE id=(cmd->>'selection')::uuid AND NOT closed FOR UPDATE;
      IF NOT FOUND THEN RETURN denied; END IF;
    END IF;
    SELECT * INTO a FROM delivery.assignments WHERE login=caller AND work=w.id FOR SHARE;
    assigned:=FOUND AND a.starts<=clock_timestamp() AND a.ends>clock_timestamp();
    IF NOT member.employee AND NOT assigned THEN CONTINUE; END IF;
    scope_key:=member.generation::text||':'||coalesce(a.generation::text,'');
    IF assigned THEN valid_until:=least(valid_until,a.ends); END IF;
    IF cmd?'generation' AND cmd->>'generation' IS DISTINCT FROM scope_key THEN RETURN denied; END IF;
    IF op IN ('rememberList','engagements') THEN
      IF op='rememberList' AND w.id=(cmd->>'selection')::uuid THEN
        IF jsonb_typeof(cmd->'state') IS DISTINCT FROM 'object' OR octet_length((cmd->'state')::text)>2048 THEN RETURN denied; END IF;
        INSERT INTO delivery.positions VALUES(caller,w.id,scope_key,cmd->'state')
          ON CONFLICT(login) DO UPDATE SET work=excluded.work,scope=excluded.scope,filters=excluded.filters;
      END IF;
      restored:=coalesce((SELECT filters||jsonb_build_object('selection',w.id) FROM delivery.positions
        WHERE login=caller AND work=w.id AND scope=scope_key),restored);
    END IF;
    IF op='directory' OR (op='profile' AND cmd->>'tab' IS DISTINCT FROM 'Engagements') THEN
      -- Partner projections never include account-level measurements.
      SELECT projection INTO assessment FROM delivery.assessments WHERE work=w.id AND member.employee
        AND reviewed<=clock_timestamp() AND expires>clock_timestamp();
      item:=jsonb_build_object('selection',w.id,'customer',w.customer,'label',w.title,
        'group',w.customer_id,'scopeRevision',w.scope_revision,'track',w.track,'input',assessment);
      IF op='profile' THEN
        IF clock_timestamp()>=valid_until THEN RAISE insufficient_privilege; END IF;
        RETURN jsonb_build_object('assessmentInput',item);
      END IF;
    ELSE
      item:=jsonb_build_object('profile',w.id,'selection',w.id,'customer',w.customer,'title',w.title,
        'team',w.team,'lead',w.lead,'health',w.health,'percent',w.progress,'day',w.target,
        'summary',w.summary,'assigned',assigned);
      IF cmd->>'reference'='true' AND op='engagements' THEN
        item:=item||jsonb_build_object('generation',scope_key);
      END IF;
      IF op IN ('engagement','saveEntry') THEN
        IF op='saveEntry' THEN
          IF NOT assigned OR entry IS NULL OR jsonb_typeof(entry)<>'object' OR octet_length(entry::text)>16384
            OR entry->>'action' IS NULL OR entry->>'action' NOT IN ('activity','note')
            OR (entry->>'action'='note' AND (NOT member.employee OR
              coalesce(length(trim(entry->>'text')),0) NOT BETWEEN 1 AND 2000))
            OR (entry->>'action'='activity' AND (
              coalesce((entry->>'day')::date BETWEEN w.started AND current_date,false)=false OR
              coalesce((entry->>'duration')::integer,0) NOT BETWEEN 1 AND 1440 OR
              coalesce(length(trim(entry->>'work')),0) NOT BETWEEN 1 AND 750))
            OR entry->>'key' IS NULL OR entry->>'expected' IS NULL THEN RETURN denied; END IF;
          IF review IS NOT NULL THEN
            IF cmd->>'session' IS NULL OR length(cmd->>'session')<>64 THEN RETURN denied; END IF;
            IF review->>'action'='prepare' THEN
              IF w.head<>(entry->>'expected')::uuid THEN RETURN '{"status":"conflict"}'; END IF;
              DELETE FROM delivery.drafts WHERE login=caller;
              INSERT INTO delivery.drafts(login,work,scope,chat,session_tag,fingerprint,expires)
              VALUES(caller,w.id,scope_key,(review->>'chat')::uuid,cmd->>'session',
                sha256(convert_to(entry::text,'UTF8')),least(a.ends,clock_timestamp()+interval '5 minutes'))
              RETURNING * INTO draft;
              IF clock_timestamp()>=draft.expires THEN RAISE insufficient_privilege; END IF;
              RETURN jsonb_build_object('status','complete','preview',jsonb_build_object(
                'token',draft.token,'expires',floor(extract(epoch FROM draft.expires)*1000),
                'summary',w.customer||' / '||w.title||' · '||
                  CASE WHEN entry->>'action'='note' THEN 'Internal note: '||(entry->>'text')
                  ELSE (entry->>'duration')||' minutes · '||(entry->>'work') END));
            END IF;
            DELETE FROM delivery.drafts WHERE login=caller AND work=w.id AND scope=scope_key
              AND session_tag=cmd->>'session' AND chat=(review->>'chat')::uuid AND token=(review->>'token')::uuid
              AND expires>clock_timestamp() AND fingerprint=sha256(convert_to(entry::text,'UTF8'))
              RETURNING * INTO draft;
            IF NOT FOUND THEN RETURN denied; END IF;
            IF review->>'action'='cancel' THEN RETURN '{"status":"complete","general":"Change cancelled."}'; END IF;
            IF review->>'action' IS DISTINCT FROM 'confirm' THEN RAISE insufficient_privilege; END IF;
          END IF;
          SELECT * INTO prior FROM delivery.entries WHERE actor=caller AND request=(entry->>'key')::uuid;
          IF FOUND THEN
            IF prior.work<>w.id OR prior.scope<>scope_key OR prior.payload<>entry THEN RETURN '{"status":"conflict"}'; END IF;
            receipt:=prior.effect;
          ELSE
            IF w.head<>(entry->>'expected')::uuid THEN RETURN '{"status":"conflict"}'; END IF;
            IF clock_timestamp()>=a.ends THEN RETURN denied; END IF;
            INSERT INTO delivery.entries(actor,work,payload,request,scope)
              VALUES(session_user,w.id,entry,(entry->>'key')::uuid,scope_key) RETURNING effect INTO receipt;
            UPDATE delivery.work SET head=receipt WHERE id=w.id;
            w.head:=receipt;
          END IF;
        END IF;
        item:=item||jsonb_build_object('head',w.head,'start',w.started,'today',current_date,
          'history','[]'::jsonb,'context',null,'target',w.target,'goal',w.goal,'report',w.summary,'reportDay',null,
          'reviewedEffort',null,'minutes',null,'commitment',null,'blocker',null,'recovery',null,
          'objectives',null,'canLog',assigned,'canNote',assigned AND member.employee,
          'log',coalesce((SELECT jsonb_agg(jsonb_build_object('id',effect,'author',author,
            'day',payload->'day','minutes',payload->'duration','work',payload->'work',
            'diagnosis',payload->'diagnosis','solution',payload->'solution','result',payload->'result') ORDER BY created DESC)
            FROM (SELECT *, CASE WHEN e.actor=session_user THEN 'You' ELSE 'Contributor' END author
              FROM delivery.entries e WHERE work=w.id AND payload->>'action'='activity' ORDER BY created DESC LIMIT 40) logs),'[]'),
          'notes',CASE WHEN assigned AND member.employee THEN coalesce((SELECT jsonb_agg(jsonb_build_object(
            'id',effect,'author',author,'day',created::date,'text',payload->'text') ORDER BY created DESC)
            FROM (SELECT *, CASE WHEN e.actor=session_user THEN 'You' ELSE 'Contributor' END author
              FROM delivery.entries e WHERE work=w.id AND payload->>'action'='note' ORDER BY created DESC LIMIT 40) notes),'[]') END);
        IF clock_timestamp()>=valid_until THEN RAISE insufficient_privilege; END IF;
        RETURN jsonb_build_object('status','complete','engagement',item)||
          CASE WHEN receipt IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('receipt',entry->'key') END;
      END IF;
    END IF;
    rows_out:=rows_out||jsonb_build_array(item);
    IF jsonb_array_length(rows_out)>100 THEN RETURN '{"status":"unavailable"}'; END IF;
  END LOOP;
  IF clock_timestamp()>=valid_until THEN RAISE insufficient_privilege; END IF;
  IF op NOT IN ('engagements','directory') AND rows_out='[]' THEN RETURN denied; END IF;
  IF op='rememberList' AND restored->>'selection' IS DISTINCT FROM cmd->>'selection' THEN RETURN denied; END IF;
  RETURN jsonb_build_object('status','complete',CASE WHEN op='directory' THEN 'items' ELSE 'engagements' END,rows_out)
    ||CASE WHEN restored IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('position',restored) END;
END $$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA delivery FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA delivery FROM PUBLIC;
GRANT USAGE ON SCHEMA delivery TO turas_build_reviewer,turas_build_member1,turas_build_member2;
GRANT EXECUTE ON FUNCTION delivery.workspace(jsonb) TO turas_build_reviewer,turas_build_member1,turas_build_member2;
