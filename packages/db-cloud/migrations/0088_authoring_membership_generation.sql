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
