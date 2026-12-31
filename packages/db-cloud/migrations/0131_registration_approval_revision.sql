-- Fence completion and recovery against a newer approval of the same request.
ALTER TABLE account_registration_requests
  ADD COLUMN approval_revision uuid NOT NULL DEFAULT gen_random_uuid();
