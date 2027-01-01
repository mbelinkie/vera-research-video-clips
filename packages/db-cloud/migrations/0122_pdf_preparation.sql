-- Derivative preparation is deliberately separate from qualified page evidence.
ALTER TABLE library_pdf_documents ADD UNIQUE
  (project_id, source_id, sha256, object_key, object_version_id, page_count);

CREATE TABLE library_pdf_preparation (
  project_id uuid NOT NULL,
  source_id uuid NOT NULL,
  document_sha256 text NOT NULL,
  document_key text NOT NULL,
  document_version text NOT NULL,
  page_count integer NOT NULL,
  page_number integer NOT NULL CHECK (page_number BETWEEN 1 AND page_count),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN
    ('queued','running','ready-text','ready-no-text','failed','skipped')),
  claim_token uuid,
  lease_until timestamptz,
  queued_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  ready_at timestamptz,
  printed_label text CHECK (char_length(printed_label) <= 256),
  thumbnail bytea CHECK (octet_length(thumbnail) BETWEEN 1 AND 262144),
  thumbnail_sha256 text CHECK (thumbnail_sha256 ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (project_id, source_id, page_number),
  FOREIGN KEY (project_id, source_id, document_sha256, document_key, document_version, page_count)
    REFERENCES library_pdf_documents(project_id, source_id, sha256, object_key, object_version_id, page_count)
    ON DELETE CASCADE,
  CHECK ((state = 'running') = (claim_token IS NOT NULL AND lease_until IS NOT NULL)),
  CHECK ((claim_token IS NULL) = (lease_until IS NULL)),
  CHECK ((state IN ('ready-text','ready-no-text')) = (ready_at IS NOT NULL)),
  CHECK ((thumbnail IS NULL) = (thumbnail_sha256 IS NULL)),
  CHECK (thumbnail IS NULL OR (page_number = 1 AND state IN ('ready-text','ready-no-text'))),
  CHECK (page_number <> 1 OR state NOT IN ('ready-text','ready-no-text') OR thumbnail IS NOT NULL)
);
CREATE UNIQUE INDEX library_pdf_one_active_page ON library_pdf_preparation(project_id, source_id)
  WHERE state = 'running';
CREATE INDEX library_pdf_preparation_fairness ON library_pdf_preparation(project_id, source_id, updated_at DESC);
CREATE INDEX library_pdf_preparation_queue ON library_pdf_preparation(updated_at, project_id, source_id, page_number)
  WHERE state IN ('queued','running');

-- Serialize short claim transactions across API processes. Rendering never holds this lock.
CREATE TABLE library_pdf_preparation_slot (singleton boolean PRIMARY KEY CHECK (singleton));
INSERT INTO library_pdf_preparation_slot VALUES (true);

-- Backfill even archived sources, without rewriting existing retained evidence.
INSERT INTO library_pdf_preparation(project_id, source_id, document_sha256, document_key, document_version, page_count, page_number)
  SELECT d.project_id, d.source_id, d.sha256, d.object_key, d.object_version_id, d.page_count, n
  FROM library_pdf_documents d CROSS JOIN LATERAL generate_series(1, d.page_count) n;

-- Every publication path, including source transfer, gets the same durable queue.
DO $install$
DECLARE catalog_schema text := pg_catalog.current_schema();
BEGIN
  EXECUTE pg_catalog.replace($ddl$
    CREATE FUNCTION public.enqueue_pdf_preparation() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $enqueue$
    BEGIN
      INSERT INTO public.library_pdf_preparation(project_id, source_id, document_sha256, document_key, document_version, page_count, page_number)
        SELECT NEW.project_id, NEW.source_id, NEW.sha256, NEW.object_key, NEW.object_version_id, NEW.page_count, n
        FROM generate_series(1, NEW.page_count) n;
      RETURN NEW;
    END
    $enqueue$;
  $ddl$, 'public.', pg_catalog.quote_ident(catalog_schema) || '.');
END
$install$;
CREATE TRIGGER enqueue_pdf_preparation AFTER INSERT ON library_pdf_documents
  FOR EACH ROW EXECUTE FUNCTION enqueue_pdf_preparation();
CREATE TRIGGER a05_project_active BEFORE INSERT OR UPDATE OR DELETE ON library_pdf_preparation
  FOR EACH ROW EXECUTE FUNCTION guard_project_content();
