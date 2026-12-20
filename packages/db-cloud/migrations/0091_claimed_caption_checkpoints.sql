-- Two immutable publications can belong to one claimed job. Existing grants
-- remain standard and have no checkpoint metadata.
ALTER TABLE transcript_uploads
  DROP CONSTRAINT transcript_uploads_job_id_key,
  ADD COLUMN publication_phase text NOT NULL DEFAULT 'standard',
  ADD COLUMN publication_attempt integer,
  ADD COLUMN base_transcript_version_id uuid REFERENCES transcript_versions(id),
  ADD COLUMN finalized_transcript_version_id uuid REFERENCES transcript_versions(id),
  ADD CONSTRAINT transcript_uploads_job_phase_key UNIQUE (job_id, publication_phase),
  ADD CONSTRAINT transcript_uploads_phase_checkpoint CHECK (
    (publication_phase = 'standard' AND publication_attempt IS NULL
      AND base_transcript_version_id IS NULL AND finalized_transcript_version_id IS NULL)
    OR
    (publication_phase IN ('caption_base', 'timing_upgrade')
      AND publication_attempt IS NOT NULL AND publication_attempt > 0
      AND ((publication_phase = 'timing_upgrade') = (base_transcript_version_id IS NOT NULL))
      AND ((state = 'finalized') = (finalized_transcript_version_id IS NOT NULL)))
  );

CREATE UNIQUE INDEX transcript_uploads_finalized_caption_idx
  ON transcript_uploads(finalized_transcript_version_id)
  WHERE finalized_transcript_version_id IS NOT NULL;
