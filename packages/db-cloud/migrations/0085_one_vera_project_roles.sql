-- Forward-only widening: preserve all existing memberships, invitation states,
-- versions, receipts, foreign keys, and the one-owner/pending-target indexes.
ALTER TABLE project_members
  DROP CONSTRAINT project_members_role_check,
  ADD CONSTRAINT project_members_role_check
    CHECK (role IN ('owner', 'administrator', 'editor', 'researcher', 'viewer'));

ALTER TABLE project_invitations
  DROP CONSTRAINT project_invitations_role_check,
  ADD CONSTRAINT project_invitations_role_check
    CHECK (role IN ('administrator', 'editor', 'researcher', 'viewer'));
