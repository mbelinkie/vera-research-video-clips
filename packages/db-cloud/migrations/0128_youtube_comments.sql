-- Shared polling receipts and short-lived comment snapshots. Per-account state
-- serializes claims across tabs and projects, without storing comment text there.
CREATE TABLE youtube_comment_checks (
  video_id text PRIMARY KEY CHECK (video_id ~ '^[A-Za-z0-9_-]{11}$'),
  checked_at timestamptz NOT NULL,
  comments jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- YouTube had more comments than the one page read, all of it still fresh.
  more_unread boolean NOT NULL DEFAULT false
);
CREATE TABLE youtube_comment_daily_budget (
  quota_day date PRIMARY KEY,
  used integer NOT NULL CHECK (used BETWEEN 0 AND 10000),
  exhausted boolean NOT NULL DEFAULT false
);
CREATE TABLE youtube_comment_preferences (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT true,
  last_shown_at timestamptz,
  reservation_id uuid,
  reserved_video_id text,
  reserved_comment_id text,
  reserved_published_at timestamptz,
  guidance_shown boolean NOT NULL DEFAULT false,
  CHECK (num_nonnulls(reservation_id, reserved_video_id, reserved_comment_id, reserved_published_at) IN (0, 4))
);
