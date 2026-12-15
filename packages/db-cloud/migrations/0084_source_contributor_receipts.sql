CREATE TABLE youtube_source_author_reasons (
  project_id uuid NOT NULL,
  source_id uuid NOT NULL,
  author_id uuid NOT NULL REFERENCES users(id),
  note text CHECK (note IS NULL OR length(note) BETWEEN 1 AND 200),
  version integer NOT NULL CHECK (version > 0),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (project_id,source_id,author_id),
  FOREIGN KEY (project_id,source_id)
    REFERENCES library_sources(project_id,id) ON DELETE CASCADE
);
ALTER TABLE chrome_video_submissions ADD COLUMN source_disposition text
  CHECK (source_disposition IN ('created','reused'));
ALTER TABLE extension_captures ADD COLUMN source_disposition text
  CHECK (source_disposition IN ('created','reused'));
ALTER TABLE transcription_batch_items ADD COLUMN source_disposition text
  CHECK (source_disposition IN ('created','reused'));

CREATE OR REPLACE FUNCTION library_unlink_unused_video() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM library_sources WHERE project_id=OLD.project_id AND id=OLD.video_id FOR UPDATE;
  DELETE FROM library_sources s WHERE s.project_id=OLD.project_id AND s.id=OLD.video_id
    AND s.legacy_video_id=OLD.video_id AND s.bibliography IS NULL AND s.details IS NULL
    AND s.youtube_reason IS NULL
    AND NOT EXISTS (SELECT 1 FROM youtube_source_author_reasons r WHERE r.project_id=s.project_id AND r.source_id=s.id)
    AND NOT EXISTS (SELECT 1 FROM youtube_source_moments m WHERE m.project_id=s.project_id AND m.source_id=s.id)
    AND NOT EXISTS (SELECT 1 FROM library_items i WHERE i.project_id=s.project_id AND i.source_id=s.id)
    AND NOT EXISTS (SELECT 1 FROM clip_candidates c WHERE c.project_id=s.project_id AND c.video_id=s.id);
  RETURN OLD;
END $$;
