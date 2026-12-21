CREATE TABLE library_member_seen (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  seen_at timestamptz NOT NULL,
  PRIMARY KEY (project_id, user_id)
);
