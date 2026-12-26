-- #1020: the project server can refuse an accepted export's report for good,
-- because the project was deleted or this person was removed from it. That is
-- not a reconciled result, so it is recorded apart from the terminal outcome.
ALTER TABLE export_requests ADD COLUMN cloud_report_refused_reason TEXT
  CHECK (cloud_report_refused_reason IS NULL OR
    cloud_report_refused_reason = 'project_access_ended');
ALTER TABLE export_requests ADD COLUMN cloud_report_refused_at TEXT
  CHECK ((cloud_report_refused_at IS NULL) = (cloud_report_refused_reason IS NULL));
