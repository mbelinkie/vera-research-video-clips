CREATE TABLE project_paid_service_limits (
  project_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  limit_micros bigint CHECK (limit_micros IS NULL OR limit_micros >= 0),
  currency text NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Historical operations have no trustworthy estimate to backfill.
ALTER TABLE cloud_provider_operations
  ADD COLUMN hold_micros bigint CHECK (hold_micros IS NULL OR hold_micros >= 0);

CREATE INDEX IF NOT EXISTS cloud_provider_usage_operation
  ON cloud_provider_usage(operation_id);
