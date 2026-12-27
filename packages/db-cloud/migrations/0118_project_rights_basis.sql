-- The legal basis a Producer confirms for a whole project (#335). Version 0
-- means not confirmed. Nothing is backfilled: a basis is never inferred, so
-- every existing project starts not confirmed.
CREATE TABLE project_rights_bases (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  version integer NOT NULL CHECK (version > 0),
  basis text NOT NULL CHECK (basis IN (
    'fair_use', 'licensed_or_public_domain', 'permission_on_file'
  )),
  confirmed_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  confirmed_at timestamptz NOT NULL,
  PRIMARY KEY (project_id, version)
);

CREATE TRIGGER a05_project_active BEFORE INSERT ON project_rights_bases
  FOR EACH ROW EXECUTE FUNCTION guard_project_content();

-- History is append-only. Deleting the project still removes its history: the
-- project row is already gone when that cascade reaches this table.
CREATE FUNCTION reject_project_rights_basis_change()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' AND NOT EXISTS (
    SELECT 1 FROM projects WHERE id = OLD.project_id
  ) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'project rights basis history is append-only';
END;
$$;

CREATE TRIGGER project_rights_bases_append_only
BEFORE UPDATE OR DELETE ON project_rights_bases
FOR EACH ROW EXECUTE FUNCTION reject_project_rights_basis_change();

ALTER TABLE projects
  ADD COLUMN rights_basis_version integer NOT NULL DEFAULT 0
    CHECK (rights_basis_version >= 0);

-- NULL only for exports requested before this migration, and their retries.
ALTER TABLE export_requests
  ADD COLUMN rights_basis_version integer
    CHECK (rights_basis_version IS NULL OR rights_basis_version > 0);

CREATE OR REPLACE FUNCTION validate_logged_export_retry_lineage()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.retry_of_request_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM export_requests parent
    WHERE parent.id = NEW.retry_of_request_id
      AND parent.mode = 'logged'
      AND NEW.mode = 'logged'
      AND parent.project_id = NEW.project_id
      AND parent.clip_id = NEW.clip_id
      AND NEW.retry_ordinal = parent.retry_ordinal + 1
      AND NEW.video_snapshot = parent.video_snapshot
      AND NEW.selection_snapshot = parent.selection_snapshot
      AND NEW.source_language_class = parent.source_language_class
      AND NEW.subtitle_tracks_snapshot IS NOT DISTINCT FROM parent.subtitle_tracks_snapshot
      AND NEW.preset_snapshot = parent.preset_snapshot
      AND NEW.source_rights_snapshot IS NOT DISTINCT FROM parent.source_rights_snapshot
      AND NEW.rights_basis_version IS NOT DISTINCT FROM parent.rights_basis_version
      AND NEW.resolved_settings_snapshot = parent.resolved_settings_snapshot
      AND NEW.request_origin IS NOT DISTINCT FROM parent.request_origin
  ) THEN
    RAISE EXCEPTION 'logged export retry lineage or immutable snapshots are inconsistent';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER export_requests_identity_snapshots_immutable ON export_requests;
CREATE TRIGGER export_requests_identity_snapshots_immutable
BEFORE UPDATE OF job_id, clip_id, project_id, mode, video_snapshot,
  selection_snapshot, source_language_class, subtitle_tracks_snapshot,
  preset_snapshot, source_rights_snapshot, resolved_settings_snapshot,
  requested_by, retry_of_request_id, retry_ordinal, retry_idempotency_key,
  request_origin, rights_basis_version
ON export_requests
FOR EACH ROW EXECUTE FUNCTION reject_logged_export_request_identity_update();
