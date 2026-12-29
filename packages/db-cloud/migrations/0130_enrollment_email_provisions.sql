-- Reserve the exact private identity before setting a permanent password.
-- An ambiguous provider success can then be reconciled without adopting a
-- foreign confirmed account. No credential or bearer token is stored.
CREATE TABLE project_enrollment_email_provisions (
  invitation_id uuid PRIMARY KEY REFERENCES project_enrollment_invitations(id) ON DELETE CASCADE,
  provider_subject text NOT NULL UNIQUE CHECK (length(provider_subject) BETWEEN 1 AND 512),
  display_name text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 160),
  created_at timestamptz NOT NULL
);
