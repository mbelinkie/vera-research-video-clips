-- #1189: who confirmed they may use a clip's source when its footage was made,
-- and for which saved range. That permission also covers making the footage once
-- more after the clip's words are timed, and nothing else. Nothing is backfilled:
-- footage made before this has no record, so a person is asked once.
CREATE TABLE clip_footage_confirmations (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  clip_id uuid NOT NULL,
  range_revision integer NOT NULL CHECK (range_revision > 0),
  source_media_id text NOT NULL,
  made_by text NOT NULL CHECK (made_by IN ('library_export', 'authoring_cut')),
  confirmed_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  confirmed_at timestamptz NOT NULL,
  rights_basis_version integer NOT NULL CHECK (rights_basis_version > 0),
  FOREIGN KEY (project_id, clip_id)
    REFERENCES clip_candidates(project_id, id) ON DELETE CASCADE
);

CREATE INDEX clip_footage_confirmations_by_range
  ON clip_footage_confirmations (clip_id, range_revision);

CREATE FUNCTION clip_footage_confirmations_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'clip footage confirmations are immutable history';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER clip_footage_confirmations_immutable
  BEFORE UPDATE ON clip_footage_confirmations
  FOR EACH ROW EXECUTE FUNCTION clip_footage_confirmations_immutable();

CREATE TRIGGER a05_project_active BEFORE INSERT ON clip_footage_confirmations
  FOR EACH ROW EXECUTE FUNCTION guard_project_content();

-- One row per timed range whose footage is made again, so a failed night is
-- tried again and a finished one is not repeated.
CREATE TABLE clip_footage_remakes (
  clip_id uuid NOT NULL,
  range_revision integer NOT NULL CHECK (range_revision > 1),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  confirmation_id uuid NOT NULL
    REFERENCES clip_footage_confirmations(id) ON DELETE CASCADE,
  attempt integer NOT NULL CHECK (attempt > 0),
  attempted_at timestamptz NOT NULL,
  made_at timestamptz,
  PRIMARY KEY (clip_id, range_revision),
  FOREIGN KEY (project_id, clip_id)
    REFERENCES clip_candidates(project_id, id) ON DELETE CASCADE
);

CREATE TRIGGER a05_project_active
  BEFORE INSERT OR UPDATE ON clip_footage_remakes
  FOR EACH ROW EXECUTE FUNCTION guard_project_content();
