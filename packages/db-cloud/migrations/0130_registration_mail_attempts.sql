ALTER TABLE account_registration_mail
  ADD COLUMN attempt_count integer NOT NULL DEFAULT 0,
  ADD COLUMN attempted_at timestamptz,
  ADD COLUMN next_attempt_at timestamptz,
  ADD COLUMN outcome_unknown boolean NOT NULL DEFAULT false;

CREATE INDEX account_registration_mail_due
  ON account_registration_mail(created_at, id)
  WHERE sent_at IS NULL AND attempted_at IS NULL;
