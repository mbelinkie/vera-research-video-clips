-- A review is actor-bound and names the precise immutable base revision.
CREATE TABLE library_page_reviews (
  project_id uuid NOT NULL,
  page_id uuid NOT NULL,
  review_id uuid NOT NULL,
  actor_id uuid NOT NULL REFERENCES users(id),
  base_revision bigint NOT NULL,
  base_hash text NOT NULL,
  source_version integer NOT NULL CHECK (source_version > 0),
  body jsonb NOT NULL CHECK (jsonb_typeof(body)='object'),
  PRIMARY KEY(project_id,page_id,review_id),
  FOREIGN KEY(project_id,page_id,base_revision,base_hash)
    REFERENCES library_page_revisions(project_id,page_id,revision,revision_hash) ON DELETE CASCADE
);
