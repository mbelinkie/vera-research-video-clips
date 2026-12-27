-- Prior grants carry consent to transfer text. They cannot establish that
-- the estimate shown to the person included translation.
ALTER TABLE cloud_provider_launch_grants
  ADD COLUMN accepted_estimate_micros bigint
    CHECK (accepted_estimate_micros IS NULL OR (
      accepted_estimate_micros BETWEEN 0 AND 9007199254740991
      AND service = 'translation' AND project_id IS NOT NULL));
