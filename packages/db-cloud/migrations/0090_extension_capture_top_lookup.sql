-- Passage-only capture history must not grow the top-picture lookup index.
CREATE INDEX extension_capture_assets_top_source
  ON extension_capture_assets(project_id, source_id, capture_id)
  WHERE role = 'top';
