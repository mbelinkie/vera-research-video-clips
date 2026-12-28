-- Source and moment topics are independent of logged Library items.
CREATE TABLE library_source_topics (
  project_id uuid NOT NULL,
  source_id uuid NOT NULL,
  tag_id uuid NOT NULL,
  used_at timestamptz NOT NULL,
  PRIMARY KEY (project_id,source_id,tag_id),
  FOREIGN KEY (project_id,source_id) REFERENCES library_sources(project_id,id) ON DELETE CASCADE,
  FOREIGN KEY (project_id,tag_id) REFERENCES clip_tags(project_id,id) ON DELETE CASCADE
);
CREATE INDEX library_source_topics_tag ON library_source_topics(project_id,tag_id,source_id);

ALTER TABLE youtube_source_moments ADD UNIQUE (project_id,id);
CREATE TABLE youtube_source_moment_topics (
  project_id uuid NOT NULL,
  moment_id uuid NOT NULL,
  tag_id uuid NOT NULL,
  used_at timestamptz NOT NULL,
  PRIMARY KEY (project_id,moment_id,tag_id),
  FOREIGN KEY (project_id,moment_id) REFERENCES youtube_source_moments(project_id,id) ON DELETE CASCADE,
  FOREIGN KEY (project_id,tag_id) REFERENCES clip_tags(project_id,id) ON DELETE CASCADE
);
CREATE INDEX youtube_source_moment_topics_tag ON youtube_source_moment_topics(project_id,tag_id,moment_id);

-- Topic associations are project content, including direct updates and deletes.
CREATE TRIGGER a05_project_active BEFORE INSERT OR UPDATE OR DELETE ON library_source_topics
  FOR EACH ROW EXECUTE FUNCTION guard_project_content();
CREATE TRIGGER a05_project_active BEFORE INSERT OR UPDATE OR DELETE ON youtube_source_moment_topics
  FOR EACH ROW EXECUTE FUNCTION guard_project_content();

CREATE OR REPLACE FUNCTION library_unlink_unused_video() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM library_sources WHERE project_id=OLD.project_id AND id=OLD.video_id FOR UPDATE;
  DELETE FROM library_sources s WHERE s.project_id=OLD.project_id AND s.id=OLD.video_id
    AND s.legacy_video_id=OLD.video_id AND s.bibliography IS NULL AND s.details IS NULL
    AND s.youtube_reason IS NULL
    AND NOT EXISTS (SELECT 1 FROM youtube_source_author_reasons r WHERE r.project_id=s.project_id AND r.source_id=s.id)
    AND NOT EXISTS (SELECT 1 FROM library_source_topics t WHERE t.project_id=s.project_id AND t.source_id=s.id)
    AND NOT EXISTS (SELECT 1 FROM youtube_source_moments m WHERE m.project_id=s.project_id AND m.source_id=s.id)
    AND NOT EXISTS (SELECT 1 FROM library_items i WHERE i.project_id=s.project_id AND i.source_id=s.id)
    AND NOT EXISTS (SELECT 1 FROM clip_candidates c WHERE c.project_id=s.project_id AND c.video_id=s.id);
  RETURN OLD;
END $$;
