-- One paid job a person asks a Producer to approve (#334). An approval past
-- expires_at is expired without a stored state, so no timer has to free it.
CREATE TABLE project_paid_service_requests (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL,
  source_id uuid NOT NULL,
  service text NOT NULL CHECK (service IN ('transcription', 'translation')),
  provider_id text NOT NULL,
  disclosure_version integer NOT NULL CHECK (disclosure_version > 0),
  target_language text NOT NULL,
  fallback text NOT NULL CHECK (fallback IN ('local', 'none')),
  -- Audio seconds or characters: what the estimate was worked out from.
  quantity bigint NOT NULL CHECK (quantity > 0),
  estimate_micros bigint NOT NULL CHECK (estimate_micros >= 0),
  maximum_micros bigint NOT NULL CHECK (maximum_micros >= 0),
  requested_by uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- The membership that asked. Leaving and rejoining does not revive it.
  member_since timestamptz NOT NULL,
  message text CHECK (length(message) <= 500),
  idempotency_key text NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN (
    'pending', 'withdrawn', 'declined', 'approved', 'released', 'revoked',
    'estimate_rose', 'started'
  )),
  decided_by uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_at timestamptz,
  decision_message text CHECK (length(decision_message) <= 500),
  expires_at timestamptz,
  batch_id uuid UNIQUE REFERENCES transcription_batches(id) ON DELETE CASCADE,
  -- Set once by the first paid operation, so one approval pays once.
  operation_id uuid UNIQUE,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (project_id, requested_by, idempotency_key),
  FOREIGN KEY (project_id, source_id)
    REFERENCES project_videos(project_id, video_id) ON DELETE CASCADE,
  FOREIGN KEY (provider_id, service)
    REFERENCES language_service_providers(id, service),
  CHECK (state <> 'approved' OR expires_at IS NOT NULL),
  CHECK (state <> 'started' OR (batch_id IS NOT NULL AND expires_at IS NOT NULL)),
  CHECK (operation_id IS NULL OR state = 'started')
);

CREATE UNIQUE INDEX project_paid_service_requests_one_pending
  ON project_paid_service_requests(project_id, source_id, service, requested_by)
  WHERE state = 'pending';
CREATE INDEX project_paid_service_requests_open
  ON project_paid_service_requests(project_id, state)
  WHERE state IN ('pending', 'approved', 'started');

-- Lets a newly approved job try audio that failed for an earlier job.
ALTER TABLE amazon_transcribe_operations ADD COLUMN work_id text;
