ALTER TABLE project_keyword_commands
  DROP CONSTRAINT project_keyword_commands_command_kind_check,
  ADD CONSTRAINT project_keyword_commands_command_kind_check
    CHECK (command_kind IN (
      'suggest', 'review', 'withdraw', 'keyword_update', 'alias_update',
      'keyword_create', 'keyword_rescan'
    ));

CREATE INDEX project_keyword_aliases_phrase_owner
  ON project_keyword_aliases(project_id, normalized_phrase, keyword_id);

CREATE OR REPLACE FUNCTION project_keyword_alias_single_owner()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.project_id IS NOT DISTINCT FROM OLD.project_id
       AND NEW.keyword_id IS NOT DISTINCT FROM OLD.keyword_id
       AND NEW.normalized_phrase IS NOT DISTINCT FROM OLD.normalized_phrase THEN
      RETURN NEW;
    END IF;
  END IF;

  -- All catalog keyword mutations already hold this project lock.
  -- Exercise this defensive trigger under independent PostgreSQL sessions.
  PERFORM 1 FROM projects WHERE id = NEW.project_id FOR UPDATE;
  IF EXISTS (
    SELECT 1 FROM project_keyword_aliases a
    WHERE a.project_id = NEW.project_id
      AND a.normalized_phrase = NEW.normalized_phrase
      AND a.keyword_id <> NEW.keyword_id
      AND a.id <> NEW.id
  ) THEN
    RAISE EXCEPTION 'Project keyword phrase has another owner'
      USING ERRCODE = '23505',
            CONSTRAINT = 'project_keyword_aliases_single_owner';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER project_keyword_alias_single_owner
  BEFORE INSERT OR UPDATE OF project_id, normalized_phrase, keyword_id
  ON project_keyword_aliases
  FOR EACH ROW EXECUTE FUNCTION project_keyword_alias_single_owner();

CREATE VIEW project_keyword_latest_scans AS
SELECT DISTINCT ON (project_id, video_id)
  project_id, video_id, id AS scan_id, keyword_set_version,
  keyword_counts, completed_at
FROM project_keyword_scans
WHERE state = 'completed'
ORDER BY project_id, video_id, completed_at DESC, id DESC;

CREATE INDEX project_keyword_scans_latest_completed
  ON project_keyword_scans(project_id, video_id, completed_at DESC, id DESC)
  WHERE state = 'completed';
