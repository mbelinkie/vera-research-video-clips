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
