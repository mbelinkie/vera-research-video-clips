-- The project's Owner or a Producer can hide a Library item for the whole team
-- (r14 design "Hide" in an item's ⋯ menu, "Show hidden" in Library). Hiding
-- keeps the item and its source. Library items and the clips logged before the
-- Library (clip_candidates) share one id space through project_library_items,
-- so the hide is its own row keyed by item id: no row means shown. The item's
-- own version is not touched, so hiding never conflicts with an edit.
CREATE TABLE library_item_hides (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  item_id uuid NOT NULL,
  hidden_at timestamptz NOT NULL,
  hidden_by uuid NOT NULL REFERENCES users(id),
  PRIMARY KEY (project_id, item_id)
);
