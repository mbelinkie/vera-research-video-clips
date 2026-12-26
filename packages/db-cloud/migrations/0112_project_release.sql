-- #980: release is separate from project content/version and closure.
-- The unreleased row is a revision tombstone, preventing absence/ABA races.
CREATE TABLE project_releases (
  project_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  revision integer NOT NULL CHECK (revision > 0),
  released boolean NOT NULL,
  mark_id uuid NOT NULL,
  marked_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  marked_at timestamptz NOT NULL,
  video_id text CHECK (video_id ~ '^[A-Za-z0-9_-]{11}$'),
  video_title text CHECK (length(btrim(video_title)) BETWEEN 1 AND 1000),
  video_published_at timestamptz,
  metadata_fetched_at timestamptz,
  undo_actor uuid REFERENCES users(id) ON DELETE RESTRICT,
  undo_key text,
  undo_video_id text CHECK (undo_video_id ~ '^[A-Za-z0-9_-]{11}$'),
  undo_metadata_fetched_at timestamptz,
  CHECK (num_nonnulls(video_id, video_title, video_published_at, metadata_fetched_at) IN (0, 4)),
  CHECK (num_nonnulls(undo_video_id, undo_metadata_fetched_at) IN (0, 2)),
  CHECK (
    (released AND undo_actor IS NULL AND undo_key IS NULL AND undo_video_id IS NULL)
    OR
    (NOT released AND video_id IS NULL AND undo_actor IS NOT NULL AND undo_key IS NOT NULL)
  )
);
CREATE INDEX project_releases_metadata_due ON project_releases(metadata_fetched_at)
  WHERE video_id IS NOT NULL;
CREATE INDEX project_releases_undo_metadata_due ON project_releases(undo_metadata_fetched_at)
  WHERE undo_video_id IS NOT NULL;

ALTER TABLE project_governance_audit_events
  DROP CONSTRAINT project_governance_audit_events_event_type_check,
  ADD CONSTRAINT project_governance_audit_events_event_type_check CHECK (
    event_type IN (
      'project_converted', 'visibility_changed', 'invitation_created',
      'invitation_accepted', 'invitation_rejected', 'invitation_revoked',
      'open_joined', 'member_role_changed', 'member_removed',
      'ownership_transferred', 'project_renamed', 'project_archived',
      'project_restored', 'project_closed', 'project_released',
      'project_release_video_changed', 'project_release_undone', 'project_release_restored'
    )
  );

-- A metadata refresh may run while archived, but no write may revive a closed
-- project. Catalog writers lock the project before the release row.
DO $install_release_guard$
BEGIN
  EXECUTE pg_catalog.replace($ddl$
    CREATE FUNCTION public.guard_project_release_open() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $guard$
    DECLARE project_state text;
    BEGIN
      SELECT state INTO project_state FROM public.projects WHERE id=NEW.project_id FOR SHARE;
      IF project_state='closed' THEN
        RAISE EXCEPTION 'A deleted project cannot be released.' USING ERRCODE='VP409';
      END IF;
      RETURN NEW;
    END
    $guard$;
    CREATE TRIGGER a05_release_open BEFORE INSERT OR UPDATE ON public.project_releases
      FOR EACH ROW EXECUTE FUNCTION public.guard_project_release_open();
  $ddl$, 'public.', pg_catalog.quote_ident(pg_catalog.current_schema()) || '.');
END
$install_release_guard$;
