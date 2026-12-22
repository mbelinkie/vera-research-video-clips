-- TL#1256: acquire the complete comment participant set in canonical order.
-- Runtime receives EXECUTE only during reviewed shared provisioning.
DO $install_authority$
DECLARE catalog_schema text := pg_catalog.current_schema();
BEGIN
  IF catalog_schema IS NULL THEN RAISE EXCEPTION 'Catalog schema is unavailable'; END IF;
  EXECUTE pg_catalog.replace($ddl$
CREATE FUNCTION public.lock_authoring_memberships(p_project uuid, p_users uuid[])
RETURNS TABLE(user_id uuid, stored_role text, generation integer, admission_generation bigint)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $lock$
BEGIN
  IF p_project IS NULL OR p_users IS NULL OR cardinality(p_users) < 1
      OR cardinality(p_users) > 101 OR array_position(p_users, NULL::uuid) IS NOT NULL
      OR (SELECT count(DISTINCT id) FROM unnest(p_users) AS t(id)) <> cardinality(p_users) THEN
    RAISE EXCEPTION 'Invalid authority participant set';
  END IF;
  -- Lock every requested user before any membership, including disabled ones.
  PERFORM u.id FROM public.users u WHERE u.id=ANY(p_users)
    ORDER BY u.id FOR SHARE OF u;
  RETURN QUERY SELECT m.user_id, m.role, m.version, u.admission_generation
    FROM public.project_members m
    JOIN public.users u ON u.id=m.user_id
    JOIN public.projects p ON p.id=m.project_id
    WHERE m.project_id=p_project AND m.user_id=ANY(p_users) AND u.admission_disabled=false
    ORDER BY m.user_id FOR SHARE OF m;
END;
$lock$;
REVOKE ALL ON FUNCTION public.lock_authoring_memberships(uuid, uuid[]) FROM PUBLIC;
$ddl$, 'public.', pg_catalog.quote_ident(catalog_schema) || '.');
END
$install_authority$;
