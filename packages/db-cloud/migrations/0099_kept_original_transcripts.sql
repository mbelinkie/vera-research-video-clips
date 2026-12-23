-- A foreign video's own transcript, kept while it has no English one (#817).
-- Published transcript versions always include English, so this is not one.
CREATE TABLE kept_original_transcripts (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  video_id uuid NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  job_id uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  translatable boolean NOT NULL,
  transcript jsonb NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (project_id, video_id)
);
