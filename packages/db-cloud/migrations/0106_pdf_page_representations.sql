-- New qualified native-PDF observations only. No backfill of old PNG captures.
CREATE TABLE library_pdf_page_representations (
  project_id uuid NOT NULL,
  source_id uuid NOT NULL,
  page_number integer NOT NULL,
  capture_id uuid NOT NULL UNIQUE,
  raster_artifact_id uuid NOT NULL UNIQUE,
  pdf_artifact_id uuid NOT NULL UNIQUE,
  document_version_id text NOT NULL CHECK (document_version_id <> ''),
  picture_version_id text NOT NULL CHECK (picture_version_id <> ''),
  document_sha256 text NOT NULL CHECK (document_sha256 ~ '^[0-9a-f]{64}$'),
  picture_sha256 text NOT NULL CHECK (picture_sha256 ~ '^[0-9a-f]{64}$'),
  geometry jsonb NOT NULL CHECK (jsonb_typeof(geometry) = 'object'),
  profile jsonb NOT NULL CHECK (jsonb_typeof(profile) = 'object'),
  PRIMARY KEY (project_id, source_id, page_number),
  FOREIGN KEY (project_id, source_id, page_number)
    REFERENCES library_pdf_pages(project_id, source_id, page_number) ON DELETE CASCADE
);
-- A selectable quote is its own immutable Page-revision read identity.
-- The existing editable web Page history and legacy PDF quote are unchanged.
CREATE TABLE library_pdf_quote_revisions (
  project_id uuid NOT NULL,
  source_id uuid NOT NULL,
  quote_id uuid NOT NULL,
  kind text NOT NULL DEFAULT 'quote' CHECK (kind = 'quote'),
  page_number integer NOT NULL,
  revision jsonb NOT NULL CHECK (jsonb_typeof(revision) = 'object'),
  manifest jsonb NOT NULL CHECK (jsonb_typeof(manifest) = 'object'),
  manifest_digest text NOT NULL CHECK (manifest_digest ~ '^sha256:[0-9a-f]{64}$'),
  PRIMARY KEY (project_id, quote_id),
  FOREIGN KEY (project_id, quote_id, source_id, kind)
    REFERENCES library_items(project_id, id, source_id, kind) ON DELETE CASCADE,
  FOREIGN KEY (project_id, source_id, page_number)
    REFERENCES library_pdf_page_representations(project_id, source_id, page_number) ON DELETE CASCADE
);
