-- Older operations did not record their rate. Leave those snapshots unknown.
ALTER TABLE cloud_provider_operations ADD COLUMN pricing_snapshot jsonb;
