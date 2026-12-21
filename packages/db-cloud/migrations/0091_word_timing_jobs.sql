-- Word timing runs after a transcript is published, as its own job, so a slow
-- or failed alignment never delays or removes readable captions.
ALTER TABLE jobs DROP CONSTRAINT jobs_kind_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_kind_check
  CHECK (kind IN ('transcription', 'export', 'sync', 'word_timing'));

CREATE INDEX word_timing_jobs_by_transcript
  ON jobs ((payload->>'transcriptVersionId'))
  WHERE kind = 'word_timing';
