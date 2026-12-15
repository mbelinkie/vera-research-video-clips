-- The local pilot's durable admission fence survives BFF restarts.
ALTER TABLE users ADD COLUMN admission_generation bigint NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN admission_disabled boolean NOT NULL DEFAULT false;
CREATE TABLE pilot_admission_clock (
  singleton boolean PRIMARY KEY CHECK (singleton),
  generation bigint NOT NULL CHECK (generation >= 0)
);
INSERT INTO pilot_admission_clock VALUES (true, 0);

-- Serialize all grant paths (including open join, invitation accept and
-- project creation) with account-wide disable on the canonical user row.
CREATE FUNCTION guard_pilot_member_admission() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE blocked boolean;
BEGIN
  SELECT admission_disabled INTO blocked FROM users WHERE id = NEW.user_id FOR UPDATE;
  IF blocked THEN
    RAISE EXCEPTION 'Account admission is disabled' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER pilot_member_admission BEFORE INSERT ON project_members
FOR EACH ROW EXECUTE FUNCTION guard_pilot_member_admission();

CREATE FUNCTION guard_pilot_invitation_admission() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE blocked boolean;
BEGIN
  SELECT admission_disabled INTO blocked FROM users WHERE id = NEW.invitee_user_id FOR UPDATE;
  IF blocked AND NEW.state = 'pending' THEN
    RAISE EXCEPTION 'Account admission is disabled' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER pilot_invitation_admission BEFORE INSERT ON project_invitations
FOR EACH ROW EXECUTE FUNCTION guard_pilot_invitation_admission();
