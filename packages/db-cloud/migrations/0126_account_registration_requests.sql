-- Account requests are not accounts and carry no project authority.
CREATE TABLE account_registration_requests (
  id uuid PRIMARY KEY,
  email text NOT NULL CHECK (email = lower(email) AND length(email) <= 254),
  display_name text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 160),
  note text NOT NULL DEFAULT '' CHECK (length(note) <= 2000),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'approving', 'approved', 'declined')),
  created_at timestamptz NOT NULL,
  decided_at timestamptz,
  approval jsonb,
  admitted_subject text,
  approval_mail_sent boolean NOT NULL DEFAULT false,
  first_visit_finished_at timestamptz,
  CHECK (NOT approval_mail_sent OR state = 'approved'),
  -- Reserved for a later, separately authorized Producer invitation (#1048).
  invited_by uuid REFERENCES users(id) ON DELETE SET NULL,
  invited_project_id uuid REFERENCES projects(id) ON DELETE SET NULL,
  invited_role text CHECK (invited_role IN ('administrator', 'editor', 'researcher', 'viewer')),
  CHECK ((state IN ('approving', 'approved')) = (approval IS NOT NULL)),
  CHECK ((state = 'approved') = (admitted_subject IS NOT NULL)),
  CHECK ((state IN ('approved', 'declined')) = (decided_at IS NOT NULL))
);
CREATE UNIQUE INDEX account_registration_one_open_email
  ON account_registration_requests(email) WHERE state <> 'declined';
CREATE UNIQUE INDEX account_registration_one_admitted_subject
  ON account_registration_requests(admitted_subject) WHERE admitted_subject IS NOT NULL;

-- Short-lived hashed abuse counters, serialized even between API processes.
CREATE TABLE account_registration_rate_lock (
  singleton boolean PRIMARY KEY CHECK (singleton)
);
INSERT INTO account_registration_rate_lock VALUES (true);
CREATE TABLE account_registration_attempts (
  email_key text NOT NULL,
  source_key text NOT NULL,
  attempted_at timestamptz NOT NULL
);
CREATE INDEX account_registration_attempt_time
  ON account_registration_attempts(attempted_at);


-- Durable delivery intents. Neither an HTTP response nor a decline is a mail
-- delivery operation. The private sender uses id as its deduplication key.
CREATE TABLE account_registration_mail (
  id uuid PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('acknowledgement', 'owner_alert', 'approval')),
  request_id uuid REFERENCES account_registration_requests(id) ON DELETE CASCADE,
  email text NOT NULL,
  created_at timestamptz NOT NULL,
  sent_at timestamptz,
  CHECK (kind = 'acknowledgement' OR request_id IS NOT NULL)
);
CREATE UNIQUE INDEX account_registration_one_decision_mail
  ON account_registration_mail(request_id, kind) WHERE kind <> 'acknowledgement';

-- The bearer token itself exists only in the private mail delivery process.
CREATE TABLE account_registration_password_links (
  request_id uuid PRIMARY KEY REFERENCES account_registration_requests(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE CHECK (length(token_hash) = 64),
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);
