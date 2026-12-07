-- 0068_library_video_link_clock.sql
-- A video added through project ingest gets its library source from the
-- project_videos trigger. That insert took the database's now(), so the
-- Sources list's added date and recent order ignored the catalog's clock.
-- Use the project_videos row's own created_at, which the catalog sets.
CREATE OR REPLACE FUNCTION library_link_project_video() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO library_sources(project_id, id, kind, legacy_video_id, created_at, recent_sort_at)
  SELECT NEW.project_id, v.id,
    CASE WHEN COALESCE(to_jsonb(v)->>'source_provider', 'youtube') = 'youtube'
      THEN 'youtube' ELSE 'provider_video' END, v.id,
    NEW.created_at, NEW.created_at
  FROM videos v WHERE v.id = NEW.video_id
  ON CONFLICT (project_id, id) DO UPDATE SET legacy_video_id = excluded.legacy_video_id, version=library_sources.version+1
    WHERE library_sources.legacy_video_id IS NULL;
  RETURN NEW;
END $$;
