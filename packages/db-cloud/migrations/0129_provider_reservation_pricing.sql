-- Older operations did not record their rate. Leave those snapshots unknown.
ALTER TABLE cloud_provider_operations ADD COLUMN pricing_snapshot jsonb;

-- Keep a reference to the saved provider result, even for jobs predating work IDs.
ALTER TABLE cloud_provider_operations ADD COLUMN reused_result_id text
  CHECK (reused_result_id IS NULL OR (service = 'transcription' AND state = 'succeeded'));
