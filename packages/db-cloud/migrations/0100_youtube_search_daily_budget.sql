CREATE TABLE youtube_search_daily_budget (
  key_namespace text NOT NULL CHECK (length(key_namespace) = 64),
  quota_day date NOT NULL,
  used integer NOT NULL DEFAULT 0 CHECK (used >= 0),
  upstream_exhausted boolean NOT NULL DEFAULT false,
  PRIMARY KEY (key_namespace, quota_day)
);
