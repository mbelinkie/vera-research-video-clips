ALTER TABLE transcription_batches
  ADD COLUMN submission_id uuid,
  ADD COLUMN submission_fingerprint text,
  ADD CONSTRAINT transcription_batches_submission_complete CHECK (
    (submission_id IS NULL) = (submission_fingerprint IS NULL)
  );

CREATE UNIQUE INDEX transcription_batches_submission_unique
  ON transcription_batches (project_id, created_by, submission_id)
  WHERE submission_id IS NOT NULL;
