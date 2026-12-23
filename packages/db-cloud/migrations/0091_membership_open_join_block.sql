-- Preserve the version floor and conservatively block historically removed
-- accounts that do not currently have a membership. Active regrants stay active.
ALTER TABLE revoked_project_member_versions
  ADD COLUMN open_join_blocked boolean NOT NULL DEFAULT false;

UPDATE revoked_project_member_versions r
SET open_join_blocked = true
WHERE NOT EXISTS (
  SELECT 1 FROM project_members pm
  WHERE pm.project_id = r.project_id AND pm.user_id = r.user_id
);

-- A historical pending invitation cannot be proven fresh for an inactive floor.
UPDATE project_invitations pi
SET state = 'revoked', version = version + 1, updated_at = now()
WHERE pi.state = 'pending' AND EXISTS (
  SELECT 1 FROM revoked_project_member_versions r
  WHERE r.project_id = pi.project_id AND r.user_id = pi.invitee_user_id
    AND r.open_join_blocked
);
