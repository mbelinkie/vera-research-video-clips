-- Attribution is valid only for the exact editorial version written.
ALTER TABLE library_sources
  ADD COLUMN editorial_actor_id uuid REFERENCES users(id),
  ADD COLUMN editorial_version integer,
  ADD COLUMN youtube_reason_version integer NOT NULL DEFAULT 0 CHECK (youtube_reason_version >= 0);
UPDATE library_sources SET youtube_reason_version=1
  WHERE youtube_reason_updated_by IS NOT NULL;
ALTER TABLE library_items
  ADD COLUMN editorial_actor_id uuid REFERENCES users(id),
  ADD COLUMN editorial_version integer;
ALTER TABLE clip_candidates
  ADD COLUMN editorial_actor_id uuid REFERENCES users(id),
  ADD COLUMN editorial_version integer;
