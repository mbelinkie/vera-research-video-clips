-- A successful private cancellation is replayable without mutating another
-- admission, even after the original worker settles or the job is retried.
CREATE TABLE pilot_transcription_cancel_commands (
  producer_id uuid NOT NULL REFERENCES users(id),
  idempotency_key text NOT NULL,
  job_id uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  request_sha256 text NOT NULL,
  attempt integer NOT NULL CHECK (attempt >= 0),
  admission_generation integer NOT NULL CHECK (admission_generation > 0),
  outcome text NOT NULL CHECK (outcome IN ('canceled', 'canceling')),
  PRIMARY KEY (producer_id, idempotency_key)
);

CREATE INDEX pilot_transcription_cancel_commands_job
  ON pilot_transcription_cancel_commands(job_id, attempt, admission_generation);
