-- #944: account-wide project creation permission. Preserve existing owners.
ALTER TABLE users ADD COLUMN can_start_projects boolean NOT NULL DEFAULT false;
UPDATE users u SET can_start_projects = true
WHERE EXISTS (SELECT 1 FROM project_members m WHERE m.user_id = u.id AND m.role = 'owner');
