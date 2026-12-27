-- Preserve existing account-issued grants and their operation/receipt lineage.
-- Project-issued grants have a distinct, explicit scope and consent record.
-- No existing grant is backfilled into a project, and no new grant is issued
-- by this migration. Existing account authority readers remain unchanged.
ALTER TABLE cloud_provider_launch_grants
  ADD COLUMN project_id uuid REFERENCES projects(id),
  ADD COLUMN project_disclosure_version integer,
  ADD COLUMN project_consent_accepted_at timestamptz,
  ALTER COLUMN access_request_id DROP NOT NULL;

ALTER TABLE cloud_provider_launch_grants
  ADD CONSTRAINT cloud_provider_launch_grants_authority_scope CHECK (
    (access_request_id IS NOT NULL
      AND project_id IS NULL
      AND project_disclosure_version IS NULL
      AND project_consent_accepted_at IS NULL)
    OR
    (access_request_id IS NULL
      AND project_id IS NOT NULL
      AND project_disclosure_version IS NOT NULL
      AND project_disclosure_version > 0
      AND project_consent_accepted_at IS NOT NULL
      AND project_consent_accepted_at <= issued_at)
  );

CREATE INDEX cloud_provider_launch_grants_project_scope
  ON cloud_provider_launch_grants(project_id, account_id, provider_id, service)
  WHERE project_id IS NOT NULL;

-- A preference is a choice, not authority or consent. Historical references
-- remain intact; only the later integrated preference writer uses NULL.
ALTER TABLE cloud_provider_account_preferences
  ALTER COLUMN access_request_id DROP NOT NULL;

-- Existing account-issued cloud batches retain their access references.
-- New project-issued cloud batches instead carry the launch grant itself;
-- a cloud batch with neither authority reference is still invalid.
ALTER TABLE transcription_batches
  DROP CONSTRAINT transcription_batches_provider_policy_authority,
  ADD CONSTRAINT transcription_batches_provider_policy_authority CHECK (
    (transcription_execution_policy->>'execution' = 'local'
      AND transcription_access_request_id IS NULL)
    OR
    (transcription_execution_policy->>'execution' = 'cloud'
      AND (transcription_access_request_id IS NOT NULL
        OR transcription_grant_id IS NOT NULL))
  );

-- An archived or deleted project gets no new authority (#286, see 0108). Older
-- account-issued grants name no project, so this leaves them alone.
CREATE TRIGGER a05_project_active BEFORE INSERT OR UPDATE OR DELETE ON cloud_provider_launch_grants
  FOR EACH ROW EXECUTE FUNCTION guard_project_content();
