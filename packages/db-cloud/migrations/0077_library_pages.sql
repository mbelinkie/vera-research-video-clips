-- Pages use the shared item UUID namespace but separate, immutable revisions.
ALTER TABLE library_items DROP CONSTRAINT library_items_kind_check;
ALTER TABLE library_items ADD CHECK (kind IN ('clip','quote','still','audio','page'));
ALTER TABLE library_items ADD UNIQUE(project_id,id,source_id,kind);
CREATE UNIQUE INDEX library_one_page_per_source ON library_items(project_id,source_id) WHERE kind='page';

CREATE TABLE library_page_captures (
  project_id uuid NOT NULL,
  source_id uuid NOT NULL,
  capture_id uuid NOT NULL,
  source_version integer NOT NULL CHECK (source_version > 0),
  raster_digest text NOT NULL CHECK (raster_digest ~ '^sha256:[0-9a-f]{64}$'),
  width integer NOT NULL CHECK (width > 0),
  height integer NOT NULL CHECK (height > 0),
  byte_size integer NOT NULL CHECK (byte_size > 0),
  object_key text NOT NULL,
  object_version_id text NOT NULL CHECK (object_version_id <> ''),
  confirmed_by uuid NOT NULL REFERENCES users(id),
  confirmed_at timestamptz NOT NULL,
  PRIMARY KEY(project_id,source_id,capture_id),
  UNIQUE(project_id,source_id,capture_id,raster_digest,width,height),
  UNIQUE(object_key,object_version_id),
  FOREIGN KEY(project_id,source_id) REFERENCES library_sources(project_id,id) ON DELETE CASCADE
);
CREATE TABLE library_page_revisions (
  project_id uuid NOT NULL,
  page_id uuid NOT NULL,
  source_id uuid NOT NULL,
  kind text NOT NULL DEFAULT 'page' CHECK (kind='page'),
  revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  revision_hash text NOT NULL CHECK (revision_hash ~ '^sha256:[0-9a-f]{64}$'),
  parent_revision bigint,
  parent_hash text,
  capture_id uuid NOT NULL,
  raster_digest text NOT NULL,
  width integer NOT NULL,
  height integer NOT NULL,
  body jsonb NOT NULL,
  PRIMARY KEY(project_id,page_id,revision),
  UNIQUE(project_id,page_id,revision,revision_hash),
  FOREIGN KEY(project_id,page_id,source_id,kind) REFERENCES library_items(project_id,id,source_id,kind) ON DELETE CASCADE,
  FOREIGN KEY(project_id,source_id,capture_id,raster_digest,width,height)
    REFERENCES library_page_captures(project_id,source_id,capture_id,raster_digest,width,height),
  FOREIGN KEY(project_id,page_id,parent_revision,parent_hash)
    REFERENCES library_page_revisions(project_id,page_id,revision,revision_hash),
  CHECK ((revision=1 AND parent_revision IS NULL AND parent_hash IS NULL)
      OR (revision>1 AND parent_revision IS NOT NULL AND parent_revision=revision-1 AND parent_hash IS NOT NULL)),
  CHECK (jsonb_typeof(body)='object')
);
CREATE TABLE library_page_heads (
  project_id uuid NOT NULL,
  page_id uuid NOT NULL,
  revision bigint NOT NULL,
  revision_hash text NOT NULL,
  PRIMARY KEY(project_id,page_id),
  FOREIGN KEY(project_id,page_id,revision,revision_hash)
    REFERENCES library_page_revisions(project_id,page_id,revision,revision_hash) ON DELETE CASCADE
);
CREATE TABLE library_page_receipts (
  project_id uuid NOT NULL,
  actor_id uuid NOT NULL REFERENCES users(id),
  operation text NOT NULL CHECK (operation IN ('create','edit','refresh')),
  retry_key text NOT NULL,
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  page_id uuid NOT NULL,
  revision bigint NOT NULL,
  revision_hash text NOT NULL,
  PRIMARY KEY(project_id,actor_id,operation,retry_key),
  FOREIGN KEY(project_id,page_id,revision,revision_hash)
    REFERENCES library_page_revisions(project_id,page_id,revision,revision_hash) ON DELETE CASCADE
);
