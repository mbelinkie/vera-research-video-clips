CREATE TABLE library_local_file_assets (
  project_id UUID NOT NULL,
  source_id UUID NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('thumbnail', 'preview')),
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  object_version_id TEXT NOT NULL CHECK (object_version_id <> ''),
  byte_size INTEGER NOT NULL CHECK (byte_size > 0),
  PRIMARY KEY (project_id, source_id, role),
  FOREIGN KEY (project_id, source_id) REFERENCES library_sources (project_id, id)
);

CREATE TABLE library_local_video_transcripts (
  project_id UUID NOT NULL,
  source_id UUID NOT NULL,
  transcript JSONB NOT NULL,
  PRIMARY KEY (project_id, source_id),
  FOREIGN KEY (project_id, source_id) REFERENCES library_sources (project_id, id)
);
