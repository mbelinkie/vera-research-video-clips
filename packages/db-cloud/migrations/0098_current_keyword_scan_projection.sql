-- Counts and source filtering must select the same completed scan. Prefer the
-- exact active identity, even if an obsolete scan completes afterwards. When
-- that identity has no completed scan, retain the most recently completed
-- historical scan until the current one completes.
CREATE FUNCTION project_keyword_selected_scans(
  requested_project_id uuid,
  requested_scanner_schema_version integer
)
RETURNS TABLE (
  project_id uuid,
  video_id uuid,
  scan_id uuid,
  keyword_set_version integer,
  keyword_counts jsonb,
  completed_at timestamptz
)
LANGUAGE sql STABLE AS $$
  SELECT DISTINCT ON (s.project_id, s.video_id)
    s.project_id, s.video_id, s.id, s.keyword_set_version,
    s.keyword_counts, s.completed_at
  FROM project_keyword_scans s
  JOIN projects p ON p.id = s.project_id
  LEFT JOIN project_videos pv
    ON pv.project_id = s.project_id AND pv.video_id = s.video_id
  WHERE s.project_id = requested_project_id AND s.state = 'completed'
  ORDER BY s.project_id, s.video_id,
    COALESCE(s.transcript_version_id = pv.active_transcript_version_id
      AND s.keyword_set_version = p.keyword_set_version
      AND s.scanner_schema_version = requested_scanner_schema_version, false) DESC,
    s.completed_at DESC, s.id DESC
$$;
