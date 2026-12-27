-- Bind attribution to the exact role change, even when two share a timestamp.
-- Existing audit events retain their original evidence.
ALTER TABLE project_governance_audit_events ADD COLUMN target_member_version integer;
