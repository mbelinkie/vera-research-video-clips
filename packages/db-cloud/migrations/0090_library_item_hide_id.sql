ALTER TABLE library_item_hides
  ADD COLUMN hide_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid();
