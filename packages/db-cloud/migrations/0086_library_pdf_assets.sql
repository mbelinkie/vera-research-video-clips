CREATE TABLE library_pdf_documents (
  project_id uuid NOT NULL,
  source_id uuid NOT NULL,
  page_count integer NOT NULL CHECK (page_count BETWEEN 1 AND 1000),
  object_key text NOT NULL CHECK (object_key <> ''),
  object_version_id text NOT NULL CHECK (object_version_id <> ''),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  byte_size integer NOT NULL CHECK (byte_size BETWEEN 1 AND 20971520),
  PRIMARY KEY (project_id, source_id),
  FOREIGN KEY (project_id, source_id) REFERENCES library_sources(project_id, id) ON DELETE CASCADE
);

CREATE TABLE library_pdf_pages (
  project_id uuid NOT NULL,
  source_id uuid NOT NULL,
  page_number integer NOT NULL CHECK (page_number BETWEEN 1 AND 1000),
  object_key text NOT NULL CHECK (object_key <> ''),
  object_version_id text NOT NULL CHECK (object_version_id <> ''),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  byte_size integer NOT NULL CHECK (byte_size BETWEEN 1 AND 20971520),
  PRIMARY KEY (project_id, source_id, page_number),
  FOREIGN KEY (project_id, source_id) REFERENCES library_pdf_documents(project_id, source_id) ON DELETE CASCADE
);

ALTER TABLE library_items ADD COLUMN pdf_page_number integer;
ALTER TABLE library_items ADD FOREIGN KEY (project_id, source_id, pdf_page_number)
  REFERENCES library_pdf_pages(project_id, source_id, page_number);
ALTER TABLE library_items ADD CHECK (pdf_page_number IS NULL OR (
  kind = 'quote' AND COALESCE(content #>> '{highlight,page}' = pdf_page_number::text, false)
));
