-- Bind attribution to the exact role change, even when two share a timestamp.
ALTER TABLE project_governance_audit_events ADD COLUMN target_member_version integer;

-- The latest membership mutation must be a single role change in this
-- admission. Archive and restore also write updated_at, but keep the version.
-- Ownership transfers and removals can invalidate an older role event.
WITH current_role_changes AS (
  SELECT recent.role_event_id, member.version
  FROM project_members member
  CROSS JOIN LATERAL (
    SELECT e.created_at, count(*) AS event_count,
           (array_agg(e.id) FILTER (WHERE e.event_type = 'member_role_changed'))[1] AS role_event_id
    FROM project_governance_audit_events e
    WHERE e.project_id = member.project_id AND e.created_at > member.created_at
      AND (
        (e.event_type IN ('member_role_changed', 'member_removed') AND e.target_user_id = member.user_id)
        OR (e.event_type = 'ownership_transferred' AND member.user_id IN (e.actor_user_id, e.target_user_id))
      )
    GROUP BY e.created_at
    ORDER BY e.created_at DESC
    LIMIT 1
  ) recent
  WHERE recent.event_count = 1 AND recent.role_event_id IS NOT NULL
    AND (
      recent.created_at = member.updated_at
      OR (
        recent.created_at < member.updated_at AND EXISTS (
          SELECT 1 FROM project_governance_audit_events lifecycle
          WHERE lifecycle.project_id = member.project_id
            AND lifecycle.event_type IN ('project_archived', 'project_restored')
            AND lifecycle.created_at = member.updated_at
        )
      )
    )
)
UPDATE project_governance_audit_events e
SET target_member_version = current_role_changes.version
FROM current_role_changes
WHERE e.id = current_role_changes.role_event_id;
