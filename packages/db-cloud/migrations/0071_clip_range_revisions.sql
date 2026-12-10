-- 0071_clip_range_revisions.sql
-- Additive only. A logged clip keeps one stable id. Saving a new in/out range
-- archives the superseded range, evidence and source snapshot here before the
-- clip row is rewritten, so anything pinned to an earlier clip version can
-- still resolve its original range. The current revision lives on the clip row
-- as before; no existing row, column or constraint changes meaning.
--
-- range_revision counts saved ranges (1 = as first logged). The clip's
-- existing `version` guard still advances once per save; every other write to
-- the clip (notes, export state) advances `version` inside the same revision.
-- range_revision_first_version is the clip version at which the current
-- revision became current (1 for clips never revised).
ALTER TABLE clip_candidates
  ADD COLUMN range_revision integer NOT NULL DEFAULT 1
    CHECK (range_revision > 0),
  ADD COLUMN range_revision_first_version integer NOT NULL DEFAULT 1
    CHECK (range_revision_first_version > 0),
  ADD COLUMN range_revised_by uuid REFERENCES users(id),
  ADD COLUMN range_revised_at timestamptz;

CREATE TABLE clip_range_revisions (
  clip_id uuid NOT NULL,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  range_revision integer NOT NULL CHECK (range_revision > 0),
  -- This revision was current for clip versions first..last inclusive.
  first_clip_version integer NOT NULL CHECK (first_clip_version > 0),
  last_clip_version integer NOT NULL CHECK (last_clip_version >= first_clip_version),
  video_snapshot jsonb NOT NULL,
  selection_snapshot jsonb NOT NULL,
  language_evidence jsonb NOT NULL,
  english_text text,
  original_text text,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL,
  superseded_by uuid NOT NULL REFERENCES users(id),
  superseded_at timestamptz NOT NULL,
  PRIMARY KEY (clip_id, range_revision),
  UNIQUE (clip_id, last_clip_version),
  FOREIGN KEY (project_id, clip_id)
    REFERENCES clip_candidates(project_id, id) ON DELETE CASCADE
);

CREATE FUNCTION clip_range_revisions_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'clip range revisions are immutable history';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER clip_range_revisions_immutable
  BEFORE UPDATE ON clip_range_revisions
  FOR EACH ROW EXECUTE FUNCTION clip_range_revisions_immutable();
