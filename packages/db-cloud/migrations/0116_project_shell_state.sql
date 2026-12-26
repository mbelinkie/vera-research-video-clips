-- #306: personal shell metadata is not project content. Removing membership
-- removes its shell state, so a later admission starts without old preferences.
CREATE TABLE project_member_shell_state (
  project_id uuid NOT NULL,
  user_id uuid NOT NULL,
  last_mode text NOT NULL CHECK (last_mode IN ('research', 'authoring')),
  research_seen_revision bigint CHECK (research_seen_revision >= 0),
  authoring_seen_revision bigint CHECK (authoring_seen_revision >= 0),
  PRIMARY KEY (project_id, user_id),
  FOREIGN KEY (project_id, user_id) REFERENCES project_members(project_id, user_id) ON DELETE CASCADE
);

CREATE TABLE account_downtime_dismissals (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  revision uuid NOT NULL,
  PRIMARY KEY (user_id, revision)
);

-- Serialize name changes by creator, including a rename by another Producer.
-- A non-unique index deliberately preserves all pre-existing duplicate names.
-- Closed projects permanently release their names. Archived ones do not.
CREATE TABLE project_creator_name_locks (
  creator_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX projects_creator_normalized_name
  ON projects (created_by, lower(btrim(name))) WHERE state <> 'closed';
