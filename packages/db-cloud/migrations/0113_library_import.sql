-- Historical identities are plain values, not dependencies on origin rows.
CREATE TABLE library_import_receipts (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  operation_id uuid NOT NULL,
  request_fingerprint text NOT NULL,
  receipt jsonb NOT NULL CHECK (jsonb_typeof(receipt) = 'object'),
  PRIMARY KEY (project_id, operation_id)
);

CREATE TABLE library_import_provenance (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  origin_project_id uuid NOT NULL,
  origin_project_name text NOT NULL CHECK (length(btrim(origin_project_name)) > 0),
  origin_item_id uuid NOT NULL,
  origin_version integer NOT NULL CHECK (origin_version > 0),
  target_item_id uuid NOT NULL,
  imported_by uuid NOT NULL,
  imported_at timestamptz NOT NULL,
  operation_id uuid NOT NULL,
  PRIMARY KEY (project_id, origin_project_id, origin_item_id, origin_version),
  UNIQUE (project_id, target_item_id),
  CHECK (project_id <> origin_project_id)
);

ALTER TABLE library_still_assets
  ADD COLUMN published_project_id uuid,
  ADD COLUMN published_owner_id uuid,
  ADD CHECK ((published_project_id IS NULL) = (published_owner_id IS NULL));

ALTER TABLE library_reference_pictures
  ADD COLUMN published_project_id uuid,
  ADD COLUMN published_owner_id uuid,
  ADD CHECK ((published_project_id IS NULL) = (published_owner_id IS NULL));

ALTER TABLE library_audio_assets
  ADD COLUMN published_project_id uuid,
  ADD COLUMN published_owner_id uuid,
  ADD CHECK ((published_project_id IS NULL) = (published_owner_id IS NULL));

ALTER TABLE library_local_file_assets
  ADD COLUMN published_project_id uuid,
  ADD COLUMN published_owner_id uuid,
  ADD CHECK ((published_project_id IS NULL) = (published_owner_id IS NULL));

ALTER TABLE library_pdf_documents
  ADD COLUMN published_project_id uuid,
  ADD COLUMN published_owner_id uuid,
  ADD CHECK ((published_project_id IS NULL) = (published_owner_id IS NULL));

ALTER TABLE library_pdf_pages
  ADD COLUMN published_project_id uuid,
  ADD COLUMN published_owner_id uuid,
  ADD CHECK ((published_project_id IS NULL) = (published_owner_id IS NULL));

ALTER TABLE extension_capture_assets
  ADD COLUMN published_project_id uuid,
  ADD COLUMN published_owner_id uuid,
  ADD CHECK ((published_project_id IS NULL) = (published_owner_id IS NULL));

ALTER TABLE library_saved_pages
  ADD COLUMN published_project_id uuid,
  ADD COLUMN published_owner_id uuid,
  ADD CHECK ((published_project_id IS NULL) = (published_owner_id IS NULL));

ALTER TABLE library_saved_page_strips
  ADD COLUMN published_project_id uuid,
  ADD COLUMN published_owner_id uuid,
  ADD CHECK ((published_project_id IS NULL) = (published_owner_id IS NULL));

ALTER TABLE transcript_versions
  ADD COLUMN published_project_id uuid,
  ADD COLUMN published_version_id uuid,
  ADD CHECK ((published_project_id IS NULL) = (published_version_id IS NULL));

-- Independent imported owners can share a physical version in one target.
ALTER TABLE extension_capture_assets DROP CONSTRAINT extension_capture_assets_project_id_object_key_object_versi_key;
CREATE UNIQUE INDEX extension_capture_assets_native_object_version
  ON extension_capture_assets(project_id, object_key, object_version_id)
  WHERE published_project_id IS NULL;

-- New target-owned content tables follow the existing project state policy.
CREATE TRIGGER a05_project_active BEFORE INSERT OR UPDATE OR DELETE ON library_import_receipts
  FOR EACH ROW EXECUTE FUNCTION guard_project_content();
CREATE TRIGGER a05_project_active BEFORE INSERT OR UPDATE OR DELETE ON library_import_provenance
  FOR EACH ROW EXECUTE FUNCTION guard_project_content();
