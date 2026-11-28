-- 0065_research_source_recent_order.sql
-- 0063's transaction timestamp is not historical source creation.
-- Keep created_at unchanged; recent_sort_at stores actual new source
-- creation or the earliest surviving project-local evidence for old sources.
-- NULL means unknown, never a fabricated date.
ALTER TABLE library_sources ADD COLUMN recent_sort_at timestamptz;

-- runCloudMigrations records 0063 in the same transaction as its ALTER.
-- Refuse an abnormal schema without the expected migration receipt.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM schema_migrations
    WHERE version = '0063_research_source_workspace'
  ) THEN
    RAISE EXCEPTION 'Missing 0063 source chronology migration receipt';
  END IF;
END $$;

WITH marker AS (
  SELECT applied_at
  FROM schema_migrations
  WHERE version = '0063_research_source_workspace'
),
historical AS (
  SELECT s.project_id, s.id, s.legacy_video_id, s.youtube_reason_updated_at, m.applied_at
  FROM library_sources s CROSS JOIN marker m
  WHERE s.created_at = m.applied_at
),
evidence AS (
  SELECT h.project_id, h.id AS source_id, pv.created_at AS observed_at
  FROM historical h
  JOIN project_videos pv
    ON pv.project_id = h.project_id AND pv.video_id = h.legacy_video_id
  WHERE pv.created_at < h.applied_at
  UNION ALL
  SELECT h.project_id, h.id, i.created_at
  FROM historical h
  JOIN project_library_items i
    ON i.project_id = h.project_id AND i.source_id = h.id
  WHERE i.created_at < h.applied_at
  UNION ALL
  SELECT h.project_id, h.id, c.created_at
  FROM historical h
  JOIN extension_captures c
    ON c.project_id = h.project_id AND c.source_id = h.id
  WHERE c.created_at < h.applied_at
  UNION ALL
  SELECT h.project_id, h.id, v.created_at
  FROM historical h
  JOIN chrome_video_submissions v
    ON v.project_id = h.project_id AND v.source_id = h.id
  WHERE v.created_at < h.applied_at
  UNION ALL
  SELECT h.project_id, h.id, m.created_at
  FROM historical h
  JOIN youtube_source_moments m
    ON m.project_id = h.project_id AND m.source_id = h.id
  WHERE m.created_at < h.applied_at
  UNION ALL
  -- The reason receipt is server-authored by clock_timestamp(), not media time.
  SELECT h.project_id, h.id, h.youtube_reason_updated_at
  FROM historical h
  WHERE h.youtube_reason_updated_at < h.applied_at
),
earliest AS (
  SELECT project_id, source_id, min(observed_at) AS observed_at
  FROM evidence GROUP BY project_id, source_id
),
ranked AS (
  SELECT s.project_id, s.id,
    CASE WHEN s.created_at = m.applied_at
      THEN e.observed_at ELSE s.created_at END AS sort_at
  FROM library_sources s
  CROSS JOIN marker m
  LEFT JOIN earliest e
    ON e.project_id = s.project_id AND e.source_id = s.id
)
UPDATE library_sources s SET recent_sort_at = r.sort_at
FROM ranked r
WHERE s.project_id = r.project_id AND s.id = r.id
  AND s.recent_sort_at IS DISTINCT FROM r.sort_at;

-- Do not default the column until historical rows have been classified.
ALTER TABLE library_sources ALTER COLUMN recent_sort_at SET DEFAULT now();
CREATE INDEX library_sources_recent_sort
  ON library_sources(project_id, recent_sort_at DESC NULLS LAST, id);
