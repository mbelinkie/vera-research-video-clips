-- #1021: a paid translation is one provider call that nothing can resume. While
-- it runs, its server keeps this time in the future, so a second attempt waits
-- for the first. Once it passes, the call was cut off and counts as spent.
ALTER TABLE cloud_provider_operations ADD COLUMN call_expires_at timestamptz;

-- #1021, #1022: what the translation returned, written in the same step that
-- records its cost. A retry uses it instead of paying again.
ALTER TABLE cloud_provider_operations ADD COLUMN result jsonb
  CHECK (result IS NULL OR (service = 'translation' AND state = 'succeeded'));

-- Every worker asking for work looks for paid work that nobody will finish.
CREATE INDEX cloud_provider_operations_open
  ON cloud_provider_operations(created_at)
  WHERE state IN ('staging', 'submitted', 'running');
