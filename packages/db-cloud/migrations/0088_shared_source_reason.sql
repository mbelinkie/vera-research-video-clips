-- Retain the historical reason columns, text/attribution checks and version
-- values. Only broaden the source-kind constraint to allow web-page Why.
-- The original anonymous check's name can depend on preceding constraints.
DO $$
DECLARE old_check text;
BEGIN
  SELECT conname INTO STRICT old_check
    FROM pg_constraint
    WHERE conrelid = 'library_sources'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%kind%youtube%youtube_reason_updated_by IS NULL%';
  EXECUTE format('ALTER TABLE library_sources DROP CONSTRAINT %I', old_check);
END $$;
ALTER TABLE library_sources ADD CONSTRAINT library_sources_shared_reason_kind_check
  CHECK (kind IN ('youtube', 'web_page') OR youtube_reason_updated_by IS NULL);
