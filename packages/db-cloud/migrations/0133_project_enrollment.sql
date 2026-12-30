-- #1048: separate enrollment from existing account requests and project
-- invitations. Existing rows, password links, and mail delivery are unchanged.
CREATE TABLE project_enrollment_policy (
  singleton boolean PRIMARY KEY CHECK (singleton),
  policy text NOT NULL DEFAULT 'owner' CHECK (policy IN ('owner', 'producer')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0)
);
INSERT INTO project_enrollment_policy(singleton) VALUES (true);

CREATE TABLE project_enrollment_invitations (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  inviter_user_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  role text NOT NULL CHECK (role IN ('administrator', 'editor', 'researcher', 'viewer')),
  target_kind text NOT NULL CHECK (target_kind IN ('email', 'discord')),
  target text NOT NULL,
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 512),
  state text NOT NULL CHECK (state IN ('awaiting_approval', 'approved', 'consumed', 'cancelled', 'expired')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  token_hash text UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  discord_subject text CHECK (
    discord_subject IS NULL OR CASE WHEN discord_subject ~ '^discord:[1-9][0-9]{0,19}$'
      THEN substring(discord_subject FROM 9)::numeric <= 18446744073709551615
      ELSE false END
  ),
  -- The trusted OAuth observation binds the immutable subject before admission.
  proof_at timestamptz,
  approved_at timestamptz,
  consumed_user_id uuid REFERENCES users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (inviter_user_id, idempotency_key),
  CHECK (
    (target_kind = 'email' AND target = lower(target) AND target = btrim(target)
      AND length(target) BETWEEN 3 AND 254 AND position('@' IN target) > 1
      AND discord_subject IS NULL AND proof_at IS NULL)
    OR
    (target_kind = 'discord' AND target ~ '^[a-z0-9_.]{2,32}$'
      AND position('..' IN target) = 0 AND token_hash IS NOT NULL
      AND (discord_subject IS NULL) = (proof_at IS NULL))
  ),
  CHECK (expires_at = created_at + interval '168 hours'),
  CHECK (updated_at >= created_at),
  CHECK (proof_at IS NULL OR (proof_at >= created_at AND proof_at < expires_at)),
  CHECK (approved_at IS NULL OR (approved_at >= created_at AND approved_at < expires_at)),
  CHECK (state <> 'awaiting_approval' OR approved_at IS NULL),
  CHECK (state NOT IN ('approved', 'consumed') OR approved_at IS NOT NULL),
  CHECK ((state = 'consumed') = (consumed_user_id IS NOT NULL)),
  CHECK (state <> 'consumed' OR (token_hash IS NOT NULL AND updated_at < expires_at
    AND (target_kind <> 'discord' OR discord_subject IS NOT NULL)))
);
CREATE UNIQUE INDEX project_enrollment_one_active_target
  ON project_enrollment_invitations(project_id, target_kind, target)
  WHERE state IN ('awaiting_approval', 'approved');
CREATE UNIQUE INDEX project_enrollment_one_active_discord_subject
  ON project_enrollment_invitations(project_id, discord_subject)
  WHERE discord_subject IS NOT NULL AND state IN ('awaiting_approval', 'approved');

-- Protect fixed intent and terminal states even if a future caller omits a
-- lifecycle guard. Application code still owns live authorization and time.
CREATE FUNCTION guard_project_enrollment_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state IN ('consumed', 'cancelled', 'expired')
    OR NEW.id IS DISTINCT FROM OLD.id
    OR NEW.project_id IS DISTINCT FROM OLD.project_id
    OR NEW.inviter_user_id IS DISTINCT FROM OLD.inviter_user_id
    OR NEW.role IS DISTINCT FROM OLD.role
    OR NEW.target_kind IS DISTINCT FROM OLD.target_kind
    OR NEW.target IS DISTINCT FROM OLD.target
    OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
    OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
    OR NEW.version <> OLD.version + 1
    OR NEW.updated_at < OLD.updated_at
    OR (OLD.token_hash IS NOT NULL AND NEW.token_hash IS DISTINCT FROM OLD.token_hash)
    OR (OLD.discord_subject IS NOT NULL AND
      (NEW.discord_subject IS DISTINCT FROM OLD.discord_subject OR NEW.proof_at IS DISTINCT FROM OLD.proof_at))
    OR (OLD.approved_at IS NOT NULL AND NEW.approved_at IS DISTINCT FROM OLD.approved_at)
    OR (OLD.state = 'approved' AND NEW.state = 'awaiting_approval')
    OR (OLD.state = 'awaiting_approval' AND NEW.state = 'consumed')
    OR (NEW.state IN ('awaiting_approval', 'approved') AND NEW.updated_at >= OLD.expires_at)
  THEN
    RAISE EXCEPTION 'Invalid project enrollment transition' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER project_enrollment_transition
  BEFORE UPDATE ON project_enrollment_invitations
  FOR EACH ROW EXECUTE FUNCTION guard_project_enrollment_transition();

-- Standalone Discord requests do not masquerade as email requests. The legacy
-- email table and its unique indexes continue to serve existing clients.
CREATE TABLE discord_registration_requests (
  id uuid PRIMARY KEY,
  discord_subject text NOT NULL CHECK (
    CASE WHEN discord_subject ~ '^discord:[1-9][0-9]{0,19}$'
      THEN substring(discord_subject FROM 9)::numeric <= 18446744073709551615
      ELSE false END
  ),
  username text NOT NULL CHECK (length(username) BETWEEN 1 AND 160 AND username = btrim(username)),
  observed_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'approving', 'approved', 'declined')),
  created_at timestamptz NOT NULL,
  decided_at timestamptz,
  approval jsonb,
  admitted_user_id uuid REFERENCES users(id) ON DELETE RESTRICT,
  CHECK ((state IN ('approving', 'approved')) = (approval IS NOT NULL)),
  CHECK ((state = 'approved') = (admitted_user_id IS NOT NULL)),
  CHECK ((state IN ('approved', 'declined')) = (decided_at IS NOT NULL))
);
CREATE UNIQUE INDEX discord_registration_one_open_subject
  ON discord_registration_requests(discord_subject) WHERE state <> 'declined';
CREATE UNIQUE INDEX discord_registration_one_admitted_user
  ON discord_registration_requests(admitted_user_id) WHERE admitted_user_id IS NOT NULL;

CREATE FUNCTION guard_discord_registration_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state IN ('approved', 'declined')
    OR NEW.id IS DISTINCT FROM OLD.id
    OR NEW.discord_subject IS DISTINCT FROM OLD.discord_subject
    OR NEW.username IS DISTINCT FROM OLD.username
    OR NEW.observed_at IS DISTINCT FROM OLD.observed_at
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
    OR (OLD.state = 'pending' AND NEW.state = 'approved')
    OR (OLD.state = 'approving' AND NEW.state = 'declined')
    OR (OLD.state = 'approving' AND NEW.state IN ('approving', 'approved')
      AND NEW.approval IS DISTINCT FROM OLD.approval)
  THEN
    RAISE EXCEPTION 'Invalid Discord registration transition' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER discord_registration_transition
  BEFORE UPDATE ON discord_registration_requests
  FOR EACH ROW EXECUTE FUNCTION guard_discord_registration_transition();

-- New enrollment mail is not part of the legacy password mail queue. The
-- owner-alert recipient comes from private owner configuration, never from
-- the applicant. No password or plaintext invitation token is persisted.
CREATE TABLE project_enrollment_mail (
  id uuid PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('invitation', 'owner_alert', 'email_ready', 'member_granted')),
  invitation_id uuid REFERENCES project_enrollment_invitations(id) ON DELETE CASCADE,
  discord_request_id uuid REFERENCES discord_registration_requests(id) ON DELETE CASCADE,
  -- Direct existing-member grants have a governance command receipt, not an
  -- unregistered-person invitation. Keep their delivery identity separate.
  command_actor_id uuid,
  command_key text,
  recipient_email text CHECK (recipient_email = lower(recipient_email)
    AND length(recipient_email) BETWEEN 3 AND 254 AND position('@' IN recipient_email) > 1),
  created_at timestamptz NOT NULL,
  sent_at timestamptz,
  FOREIGN KEY (command_actor_id, command_key)
    REFERENCES project_governance_commands(actor_user_id, idempotency_key) ON DELETE CASCADE,
  CHECK (
    (kind = 'owner_alert' AND recipient_email IS NULL AND command_actor_id IS NULL AND command_key IS NULL
      AND ((invitation_id IS NULL) <> (discord_request_id IS NULL)))
    OR
    (kind IN ('invitation', 'email_ready') AND invitation_id IS NOT NULL AND discord_request_id IS NULL
      AND command_actor_id IS NULL AND command_key IS NULL AND recipient_email IS NOT NULL)
    OR
    (kind = 'member_granted' AND invitation_id IS NULL AND discord_request_id IS NULL
      AND command_actor_id IS NOT NULL AND command_key IS NOT NULL AND recipient_email IS NOT NULL)
  )
);
CREATE UNIQUE INDEX project_enrollment_one_invite_mail
  ON project_enrollment_mail(invitation_id, kind) WHERE invitation_id IS NOT NULL;
CREATE UNIQUE INDEX project_enrollment_one_discord_mail
  ON project_enrollment_mail(discord_request_id, kind) WHERE discord_request_id IS NOT NULL;
CREATE UNIQUE INDEX project_enrollment_one_grant_mail
  ON project_enrollment_mail(command_actor_id, command_key) WHERE command_actor_id IS NOT NULL;
