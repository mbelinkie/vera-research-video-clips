-- A project member can hide a source from the Sources list for the whole team
-- (r14 design "Hide" / "Show hidden"). Hiding keeps the source and its items;
-- NULL hidden_at means shown.
ALTER TABLE library_sources
  ADD COLUMN hidden_at timestamptz,
  ADD COLUMN hidden_by uuid REFERENCES users(id),
  ADD CONSTRAINT library_sources_hidden_pair
    CHECK ((hidden_at IS NULL) = (hidden_by IS NULL));
