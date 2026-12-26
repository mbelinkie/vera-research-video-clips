-- Keep only one-way session key digests, never cookies or provider tokens.
-- A stale readable session vault must not revive an explicitly ended session.
CREATE TABLE browser_session_revocations (
    session_key_digest text PRIMARY KEY CHECK (session_key_digest ~ '^[0-9a-f]{64}$')
);
