-- A long web page saved from Chrome: words and picture strips, stored together
-- or not at all (#904). No existing table or row changes.
--
-- A saved page belongs to its source, not to the quote it was first saved for:
-- deleting that quote must not remove words that other highlights use. So
-- capture_id is a plain identity, without a foreign key.
CREATE TABLE library_saved_pages (
  project_id uuid NOT NULL,
  saved_page_id uuid NOT NULL,
  source_id uuid NOT NULL,
  capture_id uuid NOT NULL,
  contract_version integer NOT NULL CHECK (contract_version = 1),
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  viewport_width double precision NOT NULL CHECK (viewport_width > 0),
  document_height double precision NOT NULL CHECK (document_height > 0),
  scale double precision NOT NULL CHECK (scale > 0 AND scale <= 16),
  raster_width integer NOT NULL CHECK (raster_width BETWEEN 1 AND 16384),
  raster_height integer NOT NULL CHECK (raster_height > 0),
  strip_count integer NOT NULL CHECK (strip_count BETWEEN 1 AND 40),
  word_count integer NOT NULL CHECK (word_count BETWEEN 0 AND 100000),
  warnings jsonb NOT NULL CHECK (jsonb_typeof(warnings) = 'array'),
  -- The words file. Page text stays in the private object store.
  object_key text NOT NULL CHECK (object_key <> ''),
  object_version_id text NOT NULL CHECK (object_version_id <> ''),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  byte_size integer NOT NULL CHECK (byte_size BETWEEN 1 AND 8388608),
  saved_by uuid NOT NULL REFERENCES users(id),
  saved_at timestamptz NOT NULL,
  PRIMARY KEY (project_id, saved_page_id),
  UNIQUE (project_id, capture_id),
  CHECK (raster_width::bigint * raster_height <= 200000000),
  FOREIGN KEY (project_id, source_id)
    REFERENCES library_sources(project_id, id) ON DELETE CASCADE
);

CREATE INDEX library_saved_pages_source
  ON library_saved_pages(project_id, source_id, saved_at DESC, saved_page_id);

CREATE TABLE library_saved_page_strips (
  project_id uuid NOT NULL,
  saved_page_id uuid NOT NULL,
  strip_index integer NOT NULL CHECK (strip_index BETWEEN 0 AND 39),
  top integer NOT NULL CHECK (top >= 0),
  width integer NOT NULL CHECK (width BETWEEN 1 AND 16384),
  height integer NOT NULL CHECK (height BETWEEN 1 AND 16384),
  mime_type text NOT NULL CHECK (mime_type IN ('image/png','image/jpeg')),
  object_key text NOT NULL CHECK (object_key <> ''),
  object_version_id text NOT NULL CHECK (object_version_id <> ''),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  byte_size integer NOT NULL CHECK (byte_size BETWEEN 1 AND 20971520),
  PRIMARY KEY (project_id, saved_page_id, strip_index),
  CHECK (width::bigint * height <= 25000000),
  FOREIGN KEY (project_id, saved_page_id)
    REFERENCES library_saved_pages(project_id, saved_page_id) ON DELETE CASCADE
);

CREATE FUNCTION library_saved_pages_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'saved pages never change';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER library_saved_pages_immutable
  BEFORE UPDATE ON library_saved_pages
  FOR EACH ROW EXECUTE FUNCTION library_saved_pages_immutable();
CREATE TRIGGER library_saved_page_strips_immutable
  BEFORE UPDATE ON library_saved_page_strips
  FOR EACH ROW EXECUTE FUNCTION library_saved_pages_immutable();
