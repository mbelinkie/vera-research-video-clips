ALTER TABLE projects
  ADD COLUMN source_captions_preferred boolean NOT NULL DEFAULT true,
  ADD COLUMN source_captions_version integer NOT NULL DEFAULT 1
    CHECK (source_captions_version > 0),
  ADD COLUMN source_captions_updated_by uuid REFERENCES users(id),
  ADD COLUMN source_captions_updated_at timestamptz,
  ADD CONSTRAINT projects_source_captions_evidence_check CHECK (
    (source_captions_updated_by IS NULL AND source_captions_updated_at IS NULL)
    OR
    (source_captions_updated_by IS NOT NULL AND source_captions_updated_at IS NOT NULL)
  );

CREATE TABLE project_settings_commands (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  actor_id uuid NOT NULL REFERENCES users(id),
  setting text NOT NULL CHECK (setting IN ('source_captions')),
  idempotency_key text NOT NULL,
  request_sha256 text NOT NULL CHECK (length(request_sha256) = 64),
  response_json jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, actor_id, idempotency_key)
);

DROP INDEX transcription_batches_one_project_local;
CREATE UNIQUE INDEX transcription_batches_one_project_local_policy
  ON transcription_batches(project_id, source_policy)
  WHERE processing_origin = 'project_local';
