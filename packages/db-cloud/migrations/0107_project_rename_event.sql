-- #286: a rename is recorded in the project's audit trail. No row is rewritten.
ALTER TABLE project_governance_audit_events
  DROP CONSTRAINT project_governance_audit_events_event_type_check,
  ADD CONSTRAINT project_governance_audit_events_event_type_check CHECK (
    event_type IN (
      'project_converted', 'visibility_changed', 'invitation_created',
      'invitation_accepted', 'invitation_rejected', 'invitation_revoked',
      'open_joined', 'member_role_changed', 'member_removed',
      'ownership_transferred', 'project_renamed'
    )
  );
