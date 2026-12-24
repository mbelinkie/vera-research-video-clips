-- A Chrome pairing belongs to one admission of its account. Removal and
-- re-admission each advance users.admission_generation, so a pairing made
-- before a removal can never match the account again (#278, M3).
ALTER TABLE chrome_capture_connections ADD COLUMN admission_generation bigint;
-- Nothing records which admission an existing pairing was made under. Keep it
-- only when the account has had a single admission; the rest must pair again.
DELETE FROM chrome_capture_connections c USING users u
  WHERE u.id = c.user_id AND (u.admission_generation <> 0 OR u.admission_disabled);
UPDATE chrome_capture_connections SET admission_generation = 0;
ALTER TABLE chrome_capture_connections ALTER COLUMN admission_generation SET NOT NULL;
