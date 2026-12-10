CREATE TABLE project_paid_service_policies (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  service text NOT NULL CHECK (service IN ('transcription', 'translation', 'narration')),
  policy text NOT NULL CHECK (policy IN (
    'off', 'approval_required', 'producers', 'producers_and_editors', 'everyone_except_viewers'
  )),
  version integer NOT NULL CHECK (version > 0),
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, service)
);

-- Preserve existing Producer access per project and service, without enabling
-- other services, creating grants, or materializing default policy rows.
INSERT INTO project_paid_service_policies
  (project_id, service, policy, version, updated_by)
SELECT DISTINCT pm.project_id, access.service, 'producers', 1, NULL::uuid
FROM project_members pm
JOIN cloud_provider_access_requests access ON access.account_id = pm.user_id
WHERE pm.role IN ('owner', 'administrator')
  AND access.state = 'approved'
  AND access.service IN ('transcription', 'translation');

-- Historical operations cannot be attributed to a project retroactively.
ALTER TABLE cloud_provider_operations
  ADD COLUMN project_id uuid REFERENCES projects(id) ON DELETE SET NULL;

CREATE INDEX cloud_provider_operations_project_service
  ON cloud_provider_operations(project_id, service)
  WHERE project_id IS NOT NULL;
