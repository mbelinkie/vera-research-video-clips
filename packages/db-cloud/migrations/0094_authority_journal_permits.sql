-- TL#1256: protected database-side journal state. Standalone installs remain
-- disabled. Shared provisioning must assign the reviewed owners/ACLs and
-- verify the trigger inventory before enabling enforcement.
DO $install_authority$
DECLARE catalog_schema text := pg_catalog.current_schema();
BEGIN
  IF catalog_schema IS NULL THEN RAISE EXCEPTION 'Catalog schema is unavailable'; END IF;
  EXECUTE pg_catalog.replace($ddl$
CREATE TABLE public.authority_enforcement_state (
  singleton boolean PRIMARY KEY CHECK (singleton),
  enabled boolean NOT NULL DEFAULT false,
  deployment uuid,
  epoch bigint NOT NULL DEFAULT 0 CHECK (epoch >= 0),
  CHECK (NOT enabled OR (deployment IS NOT NULL AND epoch > 0))
);
INSERT INTO public.authority_enforcement_state(singleton) VALUES (true);

CREATE TABLE public.authority_journal_permits (
  op uuid PRIMARY KEY,
  deployment uuid NOT NULL,
  anchored_sequence bigint NOT NULL CHECK (anchored_sequence > 0),
  anchored_hash text NOT NULL CHECK (anchored_hash ~ '^[0-9a-f]{64}$'),
  actions jsonb NOT NULL CHECK (jsonb_typeof(actions) = 'array'),
  epoch bigint NOT NULL CHECK (epoch > 0),
  expires_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','consumed','aborted')),
  writer_xid bigint UNIQUE,
  CHECK ((state = 'consumed') = (writer_xid IS NOT NULL)),
  UNIQUE (deployment, anchored_sequence),
  UNIQUE (deployment, anchored_hash)
);

CREATE TABLE public.authority_journal_receipts (
  op uuid NOT NULL REFERENCES public.authority_journal_permits(op),
  action_index integer NOT NULL CHECK (action_index >= 0),
  action jsonb NOT NULL,
  writer_xid bigint NOT NULL,
  resulting_generation bigint,
  finalized boolean NOT NULL DEFAULT false,
  PRIMARY KEY (op, action_index)
);
REVOKE ALL ON public.authority_enforcement_state, public.authority_journal_permits,
  public.authority_journal_receipts FROM PUBLIC;

-- The broker supplies exact canonical tuples. Membership generation is
-- allocated only by the catalog, not chosen by the broker. Admission changes
-- likewise bind the previous generation and exact target disabled state.
CREATE FUNCTION public.register_authority_permit(
  p_op uuid, p_sequence bigint, p_hash text, p_actions jsonb,
  p_epoch bigint, p_expiry timestamptz
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $register$
DECLARE e public.authority_enforcement_state%ROWTYPE;
DECLARE a jsonb;
DECLARE k text;
DECLARE identities text[] := ARRAY[]::text[];
DECLARE identity_key text;
BEGIN
  SELECT * INTO STRICT e FROM public.authority_enforcement_state WHERE singleton;
  IF NOT e.enabled OR p_epoch IS DISTINCT FROM e.epoch OR p_op IS NULL
    OR nullif(current_setting('vera.authority_deployment',true),'')::uuid IS DISTINCT FROM e.deployment
    OR p_sequence IS NULL OR p_sequence <= 0 OR p_hash IS NULL
    OR p_hash !~ '^[0-9a-f]{64}$' OR p_expiry IS NULL
    OR p_expiry <= clock_timestamp() OR p_expiry > clock_timestamp() + interval '5 minutes'
    OR jsonb_typeof(p_actions) IS DISTINCT FROM 'array'
  THEN RAISE EXCEPTION 'Invalid authority permit'; END IF;
  IF jsonb_array_length(p_actions) NOT BETWEEN 1 AND 10000 THEN
    RAISE EXCEPTION 'Invalid authority action count';
  END IF;
  FOR a IN SELECT value FROM jsonb_array_elements(p_actions) LOOP
    k := a->>'kind';
    IF jsonb_typeof(a) IS DISTINCT FROM 'object' OR k IS NULL THEN
      RAISE EXCEPTION 'Invalid authority action';
    END IF;
    IF k IN ('member-remove','member-role') THEN
      IF a->>'project' IS NULL OR (a->>'project')::uuid::text <> a->>'project'
        OR a->>'user' IS NULL OR (a->>'user')::uuid::text <> a->>'user'
        OR jsonb_typeof(a->'generation') IS DISTINCT FROM 'number'
        OR (a->>'generation')::integer <= 0
        OR a->>'priorRole' IS NULL
        OR a->>'priorRole' NOT IN ('owner','administrator','editor','researcher','viewer')
      THEN RAISE EXCEPTION 'Invalid membership authority action'; END IF;
      IF k = 'member-role' THEN
        IF a->>'nextRole' IS NULL OR a->>'nextRole' = a->>'priorRole'
          OR a->>'nextRole' NOT IN ('owner','administrator','editor','researcher','viewer')
          OR a IS DISTINCT FROM jsonb_build_object('kind',k,'project',a->>'project',
            'user',a->>'user','generation',(a->>'generation')::integer,
            'priorRole',a->>'priorRole','nextRole',a->>'nextRole')
        THEN RAISE EXCEPTION 'Invalid role authority action'; END IF;
      ELSIF a IS DISTINCT FROM jsonb_build_object('kind',k,'project',a->>'project',
        'user',a->>'user','generation',(a->>'generation')::integer,'priorRole',a->>'priorRole')
      THEN RAISE EXCEPTION 'Invalid removal authority action'; END IF;
      identity_key := 'member:' || (a->>'project') || ':' || (a->>'user');
    ELSIF k IN ('user-disable','user-delete') THEN
      IF a->>'user' IS NULL OR (a->>'user')::uuid::text <> a->>'user'
        OR jsonb_typeof(a->'generation') IS DISTINCT FROM 'number'
        OR (a->>'generation')::bigint < 0
        OR jsonb_typeof(a->'priorDisabled') IS DISTINCT FROM 'boolean'
        OR a IS DISTINCT FROM jsonb_build_object('kind',k,'user',a->>'user',
          'generation',(a->>'generation')::bigint,'priorDisabled',(a->>'priorDisabled')::boolean)
      THEN RAISE EXCEPTION 'Invalid account authority action'; END IF;
      identity_key := 'user:' || (a->>'user');
    ELSE
      -- F3 has not implemented permanent closure. Do not issue a real permit.
      RAISE EXCEPTION 'Unsupported authority action';
    END IF;
    IF identity_key = ANY(identities) THEN RAISE EXCEPTION 'Duplicate authority action'; END IF;
    identities := array_append(identities, identity_key);
  END LOOP;
  -- Owner changes are indivisible pairs within the same project; ordinary
  -- member deletion cannot remove the sole Owner while closure is unavailable.
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_actions) AS x(a)
    WHERE x.a->>'priorRole' = 'owner' AND x.a->>'kind' = 'member-remove'
  ) OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_actions) AS x(a)
    WHERE x.a->>'kind' = 'member-role'
      AND (x.a->>'priorRole' = 'owner' OR x.a->>'nextRole' = 'owner')
      AND 1 <> (SELECT count(*) FROM jsonb_array_elements(p_actions) AS y(a)
        WHERE y.a->>'project' = x.a->>'project' AND y.a->>'kind' = 'member-role'
          AND ((x.a->>'priorRole' = 'owner' AND y.a->>'nextRole' = 'owner')
            OR (x.a->>'nextRole' = 'owner' AND y.a->>'priorRole' = 'owner')))
  ) THEN RAISE EXCEPTION 'Incomplete ownership transfer'; END IF;
  INSERT INTO public.authority_journal_permits(op,deployment,anchored_sequence,anchored_hash,actions,epoch,expires_at)
  VALUES (p_op,e.deployment,p_sequence,p_hash,p_actions,p_epoch,p_expiry);
END
$register$;

CREATE FUNCTION public.revoke_authority_permit(p_op uuid,p_epoch bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $revoke$
BEGIN
  PERFORM 1 FROM public.authority_journal_permits
    WHERE op=p_op AND epoch=p_epoch AND state='pending'
      AND deployment=nullif(current_setting('vera.authority_deployment',true),'')::uuid
    FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.authority_journal_permits SET state='aborted' WHERE op=p_op;
  RETURN true;
EXCEPTION WHEN lock_not_available THEN RETURN false;
END
$revoke$;
REVOKE ALL ON FUNCTION public.register_authority_permit(uuid,bigint,text,jsonb,bigint,timestamptz),
  public.revoke_authority_permit(uuid,bigint) FROM PUBLIC;
-- Proposed narrow receipt-read contract for the broker. No table SELECT and
-- no listing by user/project. Only the exact anchored operation and action set
-- can be queried; a missing, incomplete or still-pending result is NOT abort
-- evidence. Shared provisioning must independently review this signature and
-- grant before enabling it; standalone migration grants nothing.
CREATE FUNCTION public.read_committed_authority_receipts(
  p_op uuid, p_deployment uuid, p_sequence bigint, p_hash text,
  p_epoch bigint, p_actions jsonb
) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $read_receipts$
  SELECT jsonb_build_object(
    'op',p.op,'deployment',p.deployment,'sequence',p.anchored_sequence,
    'hash',p.anchored_hash,'epoch',p.epoch,'writerXid',p.writer_xid::text,
    'receipts',(
      SELECT jsonb_agg(jsonb_build_object('index',r.action_index,
        'action',r.action,'generation',r.resulting_generation) ORDER BY r.action_index)
      FROM public.authority_journal_receipts r WHERE r.op=p.op
    )
  )
  FROM public.authority_journal_permits p
  WHERE p.op=p_op AND p.deployment=p_deployment
    AND p.anchored_sequence=p_sequence AND p.anchored_hash=p_hash
    AND p.epoch=p_epoch AND p.actions=p_actions
    AND p.state='consumed' AND p.writer_xid IS NOT NULL
    -- A writer cannot obtain a receipt for its own uncommitted transaction,
    -- even if a future provisioning mistake grants it function EXECUTE.
    AND p.writer_xid IS DISTINCT FROM txid_current_if_assigned()
    AND (SELECT count(*) FROM public.authority_journal_receipts r WHERE r.op=p.op)
      = jsonb_array_length(p.actions)
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(p.actions) WITH ORDINALITY AS a(action,ordinality)
      LEFT JOIN public.authority_journal_receipts r ON r.op=p.op AND r.action_index=a.ordinality-1
      WHERE r.finalized IS DISTINCT FROM true OR r.writer_xid IS DISTINCT FROM p.writer_xid
        OR r.action IS DISTINCT FROM a.action
        OR CASE WHEN a.action->>'kind'='user-delete' THEN r.resulting_generation IS NOT NULL
          ELSE r.resulting_generation IS NULL OR r.resulting_generation <= (a.action->>'generation')::bigint END
    );
$read_receipts$;
REVOKE ALL ON FUNCTION public.read_committed_authority_receipts(uuid,uuid,bigint,text,bigint,jsonb) FROM PUBLIC;

-- Before any allocator DML, claim one matching action under the permit's
-- row lock. The transaction-local selector is never an authorization by
-- itself. All authority state changes are rolled back with the writer.
CREATE FUNCTION public.guard_authority_permit()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $guard$
DECLARE e public.authority_enforcement_state%ROWTYPE;
DECLARE p public.authority_journal_permits%ROWTYPE;
DECLARE a jsonb;
DECLARE idx integer;
DECLARE selector uuid;
DECLARE xid bigint;
BEGIN
  SELECT * INTO STRICT e FROM public.authority_enforcement_state WHERE singleton FOR SHARE;
  IF NOT e.enabled THEN
    IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
  END IF;
  IF TG_TABLE_NAME='projects' THEN
    RAISE EXCEPTION 'Shared project closure is unavailable';
  ELSIF TG_TABLE_NAME='project_members' THEN
    IF TG_OP='DELETE' THEN
      a := jsonb_build_object('kind','member-remove','project',OLD.project_id,'user',OLD.user_id,
        'generation',OLD.version,'priorRole',OLD.role);
    ELSIF NEW.role IS DISTINCT FROM OLD.role THEN
      a := jsonb_build_object('kind','member-role','project',OLD.project_id,'user',OLD.user_id,
        'generation',OLD.version,'priorRole',OLD.role,'nextRole',NEW.role);
    ELSE RETURN NEW;
    END IF;
  ELSIF TG_TABLE_NAME='users' THEN
    IF TG_OP='DELETE' THEN
      a := jsonb_build_object('kind','user-delete','user',OLD.id,
        'generation',OLD.admission_generation,'priorDisabled',OLD.admission_disabled);
    ELSIF NEW.id IS DISTINCT FROM OLD.id THEN
      RAISE EXCEPTION 'Shared account identity cannot change';
    ELSIF NEW.admission_disabled IS NOT DISTINCT FROM OLD.admission_disabled
      AND NEW.admission_generation IS NOT DISTINCT FROM OLD.admission_generation THEN
      RETURN NEW;
    ELSIF NEW.admission_generation <= OLD.admission_generation THEN
      RAISE EXCEPTION 'Shared admission generation must advance';
    ELSIF NEW.admission_disabled THEN
      a := jsonb_build_object('kind','user-disable','user',OLD.id,
        'generation',OLD.admission_generation,'priorDisabled',OLD.admission_disabled);
    ELSE
      -- A fresh admission must be mediated by the reviewed shared grant path.
      -- Until that path is wired, refuse admission changes rather than grant
      -- a raw DML exception that could resurrect a denied account.
      RAISE EXCEPTION 'Shared admission grant is unavailable';
    END IF;
  ELSE
    RAISE EXCEPTION 'Unknown authority relation';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Authority changes require READ COMMITTED';
  END IF;
  selector := nullif(current_setting('vera.authority_op',true),'')::uuid;
  xid := txid_current();
  SELECT * INTO p FROM public.authority_journal_permits
    WHERE op=selector FOR UPDATE;
  IF NOT FOUND OR p.deployment IS DISTINCT FROM e.deployment
    OR p.epoch IS DISTINCT FROM e.epoch OR p.expires_at <= clock_timestamp()
    OR NOT (p.state='pending' OR (p.state='consumed' AND p.writer_xid=xid))
  THEN RAISE EXCEPTION 'Authority permit unavailable'; END IF;
  SELECT (ordinality-1)::integer INTO idx
    FROM jsonb_array_elements(p.actions) WITH ORDINALITY AS t(action,ordinality)
    WHERE action=a;
  IF NOT FOUND THEN RAISE EXCEPTION 'Authority action not permitted'; END IF;
  IF p.state='pending' THEN
    UPDATE public.authority_journal_permits SET state='consumed',writer_xid=xid
      WHERE op=selector;
  END IF;
  INSERT INTO public.authority_journal_receipts(op,action_index,action,writer_xid)
    VALUES(selector,idx,a,xid);
  IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END
$guard$;

-- Store the precise allocated deletion stamp while holding the allocator
-- lock. AFTER ROW can run after other rows were allocated, and a cascade
-- may remove the tombstone, so neither the latest clock nor a later
-- tombstone read can prove this action's stamp.
CREATE OR REPLACE FUNCTION public.allocate_authoring_membership_generation()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $allocate$
DECLARE stamp integer;
DECLARE e public.authority_enforcement_state%ROWTYPE;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF NEW.project_id IS DISTINCT FROM OLD.project_id OR NEW.user_id IS DISTINCT FROM OLD.user_id THEN
      RAISE EXCEPTION 'Membership identity cannot change' USING ERRCODE='23514';
    END IF;
    IF NEW.role IS NOT DISTINCT FROM OLD.role THEN
      IF NEW.version IS NOT DISTINCT FROM OLD.version THEN RETURN NEW; END IF;
      -- Restoring a backup re-stamps every surviving member. Only the separately
      -- authenticated offline login may ask, only while enforcement is off, and
      -- the number still comes from the clock below, never from the caller.
      SELECT * INTO STRICT e FROM public.authority_enforcement_state WHERE singleton FOR SHARE;
      IF session_user <> 'vera_authority_maintenance' OR e.enabled THEN
        RAISE EXCEPTION 'Membership version is allocated by the catalog' USING ERRCODE='23514';
      END IF;
    END IF;
  END IF;
  SELECT * INTO STRICT e FROM public.authority_enforcement_state WHERE singleton FOR SHARE;
  UPDATE public.authoring_membership_clock SET generation=generation+1
    WHERE singleton AND generation<ceiling RETURNING generation INTO stamp;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Membership generation exhausted or unavailable' USING ERRCODE='23514';
  END IF;
  IF TG_OP='DELETE' THEN
    IF EXISTS (SELECT 1 FROM public.projects WHERE id=OLD.project_id)
       AND EXISTS (SELECT 1 FROM public.users WHERE id=OLD.user_id) THEN
      INSERT INTO public.revoked_project_member_versions(project_id,user_id,last_version)
      VALUES(OLD.project_id,OLD.user_id,stamp)
      ON CONFLICT(project_id,user_id) DO UPDATE SET last_version=
        GREATEST(public.revoked_project_member_versions.last_version,EXCLUDED.last_version);
    END IF;
    IF e.enabled THEN
      UPDATE public.authority_journal_receipts SET resulting_generation=stamp
        WHERE op=nullif(current_setting('vera.authority_op',true),'')::uuid
          AND writer_xid=txid_current() AND NOT finalized AND resulting_generation IS NULL
          AND action=jsonb_build_object('kind','member-remove','project',OLD.project_id,
            'user',OLD.user_id,'generation',OLD.version,'priorRole',OLD.role);
      IF NOT FOUND THEN RAISE EXCEPTION 'Missing deletion allocation receipt'; END IF;
    END IF;
    RETURN OLD;
  END IF;
  NEW.version := stamp;
  RETURN NEW;
END
$allocate$;

CREATE FUNCTION public.record_authority_receipt()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $receipt$
DECLARE e public.authority_enforcement_state%ROWTYPE;
DECLARE a jsonb;
DECLARE generation bigint;
BEGIN
  SELECT * INTO STRICT e FROM public.authority_enforcement_state WHERE singleton;
  IF NOT e.enabled THEN RETURN NULL; END IF;
  IF TG_TABLE_NAME='project_members' THEN
    IF TG_OP='DELETE' THEN
      a := jsonb_build_object('kind','member-remove','project',OLD.project_id,'user',OLD.user_id,
        'generation',OLD.version,'priorRole',OLD.role);
    ELSIF NEW.role IS DISTINCT FROM OLD.role THEN
      a := jsonb_build_object('kind','member-role','project',OLD.project_id,'user',OLD.user_id,
        'generation',OLD.version,'priorRole',OLD.role,'nextRole',NEW.role);
      generation := NEW.version;
    ELSE RETURN NULL;
    END IF;
  ELSIF TG_TABLE_NAME='users' THEN
    IF TG_OP='DELETE' THEN
      a := jsonb_build_object('kind','user-delete','user',OLD.id,
        'generation',OLD.admission_generation,'priorDisabled',OLD.admission_disabled);
    ELSIF NEW.admission_disabled IS DISTINCT FROM OLD.admission_disabled
      OR NEW.admission_generation IS DISTINCT FROM OLD.admission_generation THEN
      a := jsonb_build_object('kind','user-disable','user',OLD.id,
        'generation',OLD.admission_generation,'priorDisabled',OLD.admission_disabled);
      generation := NEW.admission_generation;
    ELSE RETURN NULL;
    END IF;
  ELSE RAISE EXCEPTION 'Unknown authority receipt relation';
  END IF;
  UPDATE public.authority_journal_receipts SET
    resulting_generation=COALESCE(generation,resulting_generation), finalized=true
    WHERE op=nullif(current_setting('vera.authority_op',true),'')::uuid
      AND writer_xid=txid_current() AND action=a AND NOT finalized
      AND (a->>'kind'<>'member-remove' OR resulting_generation IS NOT NULL);
  IF NOT FOUND THEN RAISE EXCEPTION 'Missing authority receipt'; END IF;
  RETURN NULL;
END
$receipt$;

CREATE FUNCTION public.check_authority_receipt_set()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $complete$
DECLARE p public.authority_journal_permits%ROWTYPE;
BEGIN
  SELECT * INTO STRICT p FROM public.authority_journal_permits WHERE op=NEW.op;
  IF p.state <> 'consumed' OR p.writer_xid IS DISTINCT FROM txid_current()
    OR (SELECT count(*) FROM public.authority_journal_receipts WHERE op=p.op)
        <> jsonb_array_length(p.actions)
    OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(p.actions) WITH ORDINALITY AS a(action,ordinality)
      LEFT JOIN public.authority_journal_receipts r ON r.op=p.op AND r.action_index=a.ordinality-1
      WHERE r.finalized IS DISTINCT FROM true OR r.writer_xid IS DISTINCT FROM p.writer_xid
        OR r.action IS DISTINCT FROM a.action
        OR (r.action->>'kind'<>'user-delete' AND
          (r.resulting_generation IS NULL OR r.resulting_generation <= (r.action->>'generation')::bigint))
    )
  THEN RAISE EXCEPTION 'Incomplete authority receipt set'; END IF;
  RETURN NULL;
END
$complete$;

REVOKE ALL ON FUNCTION public.guard_authority_permit(),
  public.record_authority_receipt(), public.check_authority_receipt_set() FROM PUBLIC;
CREATE TRIGGER a20_authority_permit BEFORE UPDATE OR DELETE ON public.project_members
  FOR EACH ROW EXECUTE FUNCTION public.guard_authority_permit();
CREATE TRIGGER a20_authority_permit BEFORE UPDATE OR DELETE ON public.users
  FOR EACH ROW EXECUTE FUNCTION public.guard_authority_permit();
CREATE TRIGGER a20_authority_permit BEFORE DELETE ON public.projects
  FOR EACH ROW EXECUTE FUNCTION public.guard_authority_permit();
CREATE TRIGGER a40_authority_receipt AFTER UPDATE OR DELETE ON public.project_members
  FOR EACH ROW EXECUTE FUNCTION public.record_authority_receipt();
CREATE TRIGGER a40_authority_receipt AFTER UPDATE OR DELETE ON public.users
  FOR EACH ROW EXECUTE FUNCTION public.record_authority_receipt();
CREATE CONSTRAINT TRIGGER a50_authority_receipt_set AFTER INSERT OR UPDATE
  ON public.authority_journal_receipts DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.check_authority_receipt_set();
$ddl$, 'public.', pg_catalog.quote_ident(catalog_schema) || '.');
END
$install_authority$;
