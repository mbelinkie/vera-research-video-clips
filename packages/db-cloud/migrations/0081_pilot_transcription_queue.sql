-- Current admission for each distinct executable local job. NULL submitter
-- means historical provenance could not be verified; never use it to grant
-- invited-worker eligibility. It still counts toward the project cap.
CREATE TABLE pilot_transcription_admissions (
  job_id uuid PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  submitter_id uuid REFERENCES users(id),
  generation integer NOT NULL CHECK (generation > 0),
  admitted_at timestamptz NOT NULL
);

CREATE INDEX pilot_transcription_admissions_person
  ON pilot_transcription_admissions(submitter_id, job_id);
CREATE INDEX pilot_transcription_admissions_project
  ON pilot_transcription_admissions(project_id, job_id);

-- Append-only events; intentionally retain daily charges if a job is removed.
-- Generation advances only for an actual new admission or explicit retry.
CREATE TABLE pilot_transcription_admission_events (
  job_id uuid NOT NULL,
  generation integer NOT NULL CHECK (generation > 0),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  submitter_id uuid REFERENCES users(id),
  admitted_at timestamptz NOT NULL,
  PRIMARY KEY (job_id, generation)
);
CREATE INDEX pilot_transcription_events_person_day
  ON pilot_transcription_admission_events(submitter_id, admitted_at);
CREATE INDEX pilot_transcription_events_project_day
  ON pilot_transcription_admission_events(project_id, admitted_at);

-- Lock this singleton first in all enabled admission/claim/cancel transactions.
CREATE TABLE pilot_transcription_scheduler (
  singleton boolean PRIMARY KEY CHECK (singleton),
  service_ordinal bigint NOT NULL DEFAULT 0 CHECK (service_ordinal >= 0)
);
INSERT INTO pilot_transcription_scheduler(singleton) VALUES (true);

CREATE TABLE pilot_transcription_last_served (
  submitter_id uuid PRIMARY KEY REFERENCES users(id),
  service_ordinal bigint NOT NULL UNIQUE CHECK (service_ordinal > 0)
);

-- Use the originating batch in the immutable job payload, not arbitrary
-- attached siblings. Automatic batches are shared: their creator is NOT
-- evidence of who submitted an individual video. Missing provenance stays
-- NULL; do not guess from the project owner. Upload-only and hosted jobs
-- have no matching executable local batch dependency and are excluded.
INSERT INTO pilot_transcription_admissions
  (job_id, project_id, submitter_id, generation, admitted_at)
SELECT j.id, j.project_id,
       CASE b.processing_origin
         WHEN 'project_local' THEN pv.added_by
         WHEN 'manual' THEN b.created_by
         ELSE NULL
       END,
       1, j.created_at
FROM jobs j
JOIN project_videos pv ON pv.project_id = j.project_id
  AND pv.video_id::text = j.payload->>'catalogVideoId'
JOIN videos v ON v.id = pv.video_id AND v.source_provider = 'youtube'
LEFT JOIN transcription_batches b ON b.id::text = j.payload->>'batchId'
  AND b.project_id = j.project_id AND b.execution_location = 'local'
  AND EXISTS (
    SELECT 1 FROM transcription_batch_items item
    WHERE item.batch_id = b.id AND item.job_id = j.id
      AND item.catalog_video_id = pv.video_id
  )
WHERE j.kind = 'transcription'
  AND j.payload->>'executionLocation' = 'local'
  AND EXISTS (
    SELECT 1 FROM transcription_batch_items item
    JOIN transcription_batches dependency ON dependency.id = item.batch_id
    WHERE item.job_id = j.id AND item.catalog_video_id = pv.video_id
      AND dependency.project_id = j.project_id
      AND dependency.execution_location = 'local'
  );

-- Only the known initial event can be reconstructed; no invented retries.
INSERT INTO pilot_transcription_admission_events
  (job_id, generation, project_id, submitter_id, admitted_at)
SELECT job_id, generation, project_id, submitter_id, admitted_at
FROM pilot_transcription_admissions;
