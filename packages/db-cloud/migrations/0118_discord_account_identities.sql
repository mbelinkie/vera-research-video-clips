-- Explicit provisioning or authenticated linking only; OAuth proof does not
-- create an account or grant project membership.
CREATE TABLE discord_account_identities (
  discord_id text PRIMARY KEY CHECK (
    CASE WHEN discord_id ~ '^[1-9][0-9]{0,19}$'
      THEN discord_id::numeric <= 18446744073709551615
      ELSE false END
  ),
  user_id uuid NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  username text NOT NULL CHECK (length(username) BETWEEN 1 AND 160 AND username = btrim(username)),
  observed_at timestamptz NOT NULL
);

CREATE FUNCTION prevent_discord_identity_reassignment() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.discord_id IS DISTINCT FROM OLD.discord_id OR NEW.user_id IS DISTINCT FROM OLD.user_id THEN
    RAISE EXCEPTION 'Discord identity ownership cannot change';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER discord_identity_immutable
  BEFORE UPDATE ON discord_account_identities
  FOR EACH ROW EXECUTE FUNCTION prevent_discord_identity_reassignment();

-- Preserve all historical handles while accepting Discord's modern shape.
ALTER TABLE users
  DROP CONSTRAINT users_handle_shape,
  DROP CONSTRAINT users_normalized_handle_shape,
  ADD CONSTRAINT users_handle_shape CHECK (handle ~ '^[a-z0-9_.]{2,32}$' AND position('..' in handle) = 0),
  ADD CONSTRAINT users_normalized_handle_shape CHECK (normalized_handle ~ '^[a-z0-9_.]{2,32}$' AND position('..' in normalized_handle) = 0);
