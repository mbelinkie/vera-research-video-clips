-- A missing or retired worker must never make a Desktop request dispatchable
-- to another machine. Retain the original worker ID with the request.
ALTER TABLE export_requests ADD COLUMN target_worker_id uuid;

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
      AND NEW.target_worker_id IS NOT DISTINCT FROM parent.target_worker_id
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
  request_origin, rights_basis_version, target_worker_id
ON export_requests
FOR EACH ROW EXECUTE FUNCTION reject_logged_export_request_identity_update();
