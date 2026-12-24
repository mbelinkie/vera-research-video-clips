-- A separate, durable attempt never replaces the supplied Chrome pictures.
CREATE TABLE extension_public_page_capture_jobs (
  project_id uuid NOT NULL,
  capture_id uuid NOT NULL,
  request jsonb NOT NULL,
  expected_title text,
  article_sample text,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','matched','not_matching')),
  reason text CHECK (reason IN ('blocked_address','timed_out','too_large','page_refused','engine_unavailable','different_page','sign_in_page','quote_not_unique','storage_unavailable','access_revoked','quote_changed')),
  available_at timestamptz NOT NULL DEFAULT now(),
  claim_token uuid,
  lease_until timestamptz,
  pin jsonb,
  quote_anchor jsonb,
  PRIMARY KEY (project_id,capture_id),
  FOREIGN KEY (project_id,capture_id) REFERENCES extension_captures(project_id,capture_id) ON DELETE CASCADE,
  CHECK ((state = 'running') = (claim_token IS NOT NULL AND lease_until IS NOT NULL)),
  CHECK (state <> 'matched' OR pin IS NOT NULL)
);
CREATE INDEX extension_public_page_capture_ready
  ON extension_public_page_capture_jobs(available_at,project_id,capture_id)
  WHERE state IN ('queued','running');
