-- The migration runner also supports isolated catalog schemas for integration
-- tests. Resolve the catalog schema once at migration time and qualify every
-- reference in the installed functions; never consult the caller's search_path
-- at runtime. Production installs the reviewed public.* definitions.
DO $install_authority$
DECLARE catalog_schema text := pg_catalog.current_schema();
BEGIN
  IF catalog_schema IS NULL THEN
    RAISE EXCEPTION 'Catalog schema is unavailable';
  END IF;
  EXECUTE pg_catalog.replace($authority_ddl$
-- TL#1256: lock-only authority entry point. Shared-mode role provisioning
-- must install the reviewed owner and column ACLs before granting EXECUTE.
-- Standalone Research migrations never create cluster roles or expose it.
CREATE FUNCTION public.lock_authoring_membership(p_project uuid, p_user uuid)
RETURNS TABLE(stored_role text, generation integer, admission_generation bigint)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $lock$
DECLARE
  a_disabled boolean;
  a_gen bigint;
BEGIN
  SELECT u.admission_disabled, u.admission_generation INTO a_disabled, a_gen
    FROM public.users AS u WHERE u.id = p_user FOR SHARE OF u;
  IF NOT FOUND OR a_disabled IS DISTINCT FROM false THEN
    RETURN;
  END IF;
  RETURN QUERY SELECT m.role, m.version, a_gen
    FROM public.project_members AS m
    JOIN public.projects AS p ON p.id = m.project_id
    WHERE m.project_id = p_project AND m.user_id = p_user FOR SHARE OF m;
END;
$lock$;
REVOKE ALL ON FUNCTION public.lock_authoring_membership(uuid, uuid) FROM PUBLIC;

-- Preserve existing credentials' stamps on upgrade. The singleton is the
-- high-water mark even if a parent deletion cascades away its tombstones.
-- Serialize the high-water scan with pre-upgrade writers until the trigger is installed.
LOCK TABLE public.project_members, public.revoked_project_member_versions IN ACCESS EXCLUSIVE MODE;
CREATE TABLE public.authoring_membership_clock (
  singleton boolean PRIMARY KEY CHECK (singleton),
  generation integer NOT NULL,
  ceiling integer NOT NULL,
  CHECK (0 <= generation AND generation <= ceiling)
);
INSERT INTO public.authoring_membership_clock(singleton, generation, ceiling)
SELECT true, GREATEST(
  COALESCE((SELECT max(version) FROM public.project_members), 0),
  COALESCE((SELECT max(last_version) FROM public.revoked_project_member_versions), 0)
), 2147483647;
REVOKE ALL ON public.authoring_membership_clock FROM PUBLIC;

-- Forward-only replacement of 0073; SHARE conflicts with disable UPDATE
-- without upgrading a lock already held by a canonical catalog writer.
CREATE OR REPLACE FUNCTION public.guard_pilot_member_admission()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE blocked boolean;
BEGIN
  SELECT admission_disabled INTO blocked FROM public.users WHERE id = NEW.user_id FOR SHARE;
  IF blocked THEN
    RAISE EXCEPTION 'Account admission is disabled' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION public.guard_pilot_invitation_admission()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE blocked boolean;
BEGIN
  SELECT admission_disabled INTO blocked FROM public.users WHERE id = NEW.invitee_user_id FOR SHARE;
  IF blocked AND NEW.state = 'pending' THEN
    RAISE EXCEPTION 'Account admission is disabled' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_pilot_member_admission() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.guard_pilot_invitation_admission() FROM PUBLIC;
ALTER TRIGGER pilot_member_admission ON public.project_members RENAME TO a10_pilot_member_admission;
ALTER TRIGGER pilot_invitation_admission ON public.project_invitations RENAME TO a10_pilot_invitation_admission;

CREATE FUNCTION public.allocate_authoring_membership_generation()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE stamp integer;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.project_id IS DISTINCT FROM OLD.project_id OR NEW.user_id IS DISTINCT FROM OLD.user_id THEN
      RAISE EXCEPTION 'Membership identity cannot change' USING ERRCODE = '23514';
    END IF;
    IF NEW.role IS NOT DISTINCT FROM OLD.role THEN
      IF NEW.version IS DISTINCT FROM OLD.version THEN
        RAISE EXCEPTION 'Membership version is allocated by the catalog' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END IF;
  END IF;
  UPDATE public.authoring_membership_clock SET generation = generation + 1
    WHERE singleton AND generation < ceiling RETURNING generation INTO stamp;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Membership generation exhausted or unavailable' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN
    -- A parent cascade can already have removed the referenced row. Its
    -- pair tombstone cannot survive the FK; the singleton still advances.
    IF EXISTS (SELECT 1 FROM public.projects WHERE id = OLD.project_id)
       AND EXISTS (SELECT 1 FROM public.users WHERE id = OLD.user_id) THEN
      INSERT INTO public.revoked_project_member_versions(project_id, user_id, last_version)
      VALUES (OLD.project_id, OLD.user_id, stamp)
      ON CONFLICT (project_id, user_id) DO UPDATE
        SET last_version = GREATEST(public.revoked_project_member_versions.last_version, EXCLUDED.last_version);
    END IF;
    RETURN OLD;
  END IF;
  NEW.version := stamp;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.allocate_authoring_membership_generation() FROM PUBLIC;
CREATE TRIGGER a30_authority_allocator
BEFORE INSERT OR UPDATE OR DELETE ON public.project_members
FOR EACH ROW EXECUTE FUNCTION public.allocate_authoring_membership_generation();

CREATE FUNCTION public.refuse_membership_truncate()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'Membership truncation bypasses the allocator' USING ERRCODE = '23514';
END $$;
REVOKE ALL ON FUNCTION public.refuse_membership_truncate() FROM PUBLIC;
CREATE TRIGGER refuse_membership_truncate BEFORE TRUNCATE ON public.project_members
FOR EACH STATEMENT EXECUTE FUNCTION public.refuse_membership_truncate();
$authority_ddl$, 'public.', pg_catalog.quote_ident(catalog_schema) || '.');
END;
$install_authority$;
