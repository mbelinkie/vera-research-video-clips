-- Source provenance is independent of the optional create retry receipt.
-- Existing rows have no reliable creator evidence and remain NULL.
ALTER TABLE library_sources ADD COLUMN added_by uuid REFERENCES users(id);
ALTER TABLE project_videos ADD COLUMN added_by uuid REFERENCES users(id);

CREATE OR REPLACE FUNCTION library_link_project_video() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO library_sources(project_id, id, kind, legacy_video_id, created_at, recent_sort_at, added_by)
  SELECT NEW.project_id, v.id,
    CASE WHEN COALESCE(to_jsonb(v)->>'source_provider', 'youtube') = 'youtube'
      THEN 'youtube' ELSE 'provider_video' END, v.id,
    NEW.created_at, NEW.created_at, NEW.added_by
  FROM videos v WHERE v.id = NEW.video_id
  ON CONFLICT (project_id, id) DO UPDATE SET legacy_video_id = excluded.legacy_video_id, version=library_sources.version+1
    WHERE library_sources.legacy_video_id IS NULL;
  RETURN NEW;
END $$;
