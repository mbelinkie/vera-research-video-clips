-- Older operations did not record their rate. Leave those snapshots unknown.
ALTER TABLE cloud_provider_operations ADD COLUMN pricing_snapshot jsonb;

-- A reused transcription is stored under the job that bought it.
ALTER TABLE cloud_provider_operations ADD COLUMN reused_from_work_id uuid
  CHECK (reused_from_work_id IS NULL OR (service = 'transcription' AND state = 'succeeded'));
