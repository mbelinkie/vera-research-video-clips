-- One project-shared pointer beside the immutable Page revision history.
-- Capture metadata and confirmation time remain in the retained receipt.
CREATE TABLE library_page_pending_captures (
  project_id uuid NOT NULL,
  page_id uuid NOT NULL,
  source_id uuid NOT NULL,
  kind text NOT NULL DEFAULT 'page' CHECK (kind='page'),
  capture_id uuid NOT NULL,
  base_revision bigint NOT NULL,
  base_hash text NOT NULL,
  PRIMARY KEY(project_id,page_id),
  FOREIGN KEY(project_id,page_id,source_id,kind)
    REFERENCES library_items(project_id,id,source_id,kind) ON DELETE CASCADE,
  FOREIGN KEY(project_id,source_id,capture_id)
    REFERENCES library_page_captures(project_id,source_id,capture_id),
  FOREIGN KEY(project_id,page_id,base_revision,base_hash)
    REFERENCES library_page_revisions(project_id,page_id,revision,revision_hash) ON DELETE CASCADE
);
