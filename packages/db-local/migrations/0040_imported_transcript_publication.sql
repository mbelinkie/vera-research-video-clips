-- The cache is keyed by the authorized catalog identity, not the original
-- immutable publication. Preserve both for offline identity verification.
ALTER TABLE verified_transcript_cache ADD COLUMN published_project_id TEXT;
ALTER TABLE verified_transcript_cache ADD COLUMN published_version_id TEXT;
