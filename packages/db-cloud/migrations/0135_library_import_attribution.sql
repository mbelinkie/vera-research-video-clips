-- Historical snapshots, never foreign keys or a live access decision.
-- Existing copies have no reliable original attribution: leave them NULL.
ALTER TABLE library_import_provenance
  ADD COLUMN importer_display_name text CHECK (length(btrim(importer_display_name)) > 0),
  ADD COLUMN original_logger_display_name text CHECK (length(btrim(original_logger_display_name)) > 0),
  ADD COLUMN original_logged_at timestamptz,
  ADD CHECK ((original_logger_display_name IS NULL) = (original_logged_at IS NULL));
