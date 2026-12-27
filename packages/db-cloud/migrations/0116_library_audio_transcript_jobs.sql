-- Old verified speech_transcript values are authoritative; other old assets
-- begin pending. Never regenerate an already completed transcript.
-- A rolled-back server saves a transcript without clearing these columns, so
-- no check may require one to be absent; a saved transcript always wins.
ALTER TABLE library_audio_assets
  -- Optional fine waveform peaks (16,384 bytes as base64). Kept out of the
  -- strict manifest so installed apps and a rolled-back server still read it.
  ADD COLUMN waveform_detail text CHECK (length(waveform_detail) = 21848),
  ADD COLUMN speech_state text NOT NULL DEFAULT 'pending'
    CHECK (speech_state IN ('pending', 'no_speech', 'unavailable')),
  ADD COLUMN speech_attempt integer NOT NULL DEFAULT 0 CHECK (speech_attempt >= 0),
  ADD COLUMN speech_token uuid,
  ADD COLUMN speech_owner uuid,
  ADD COLUMN speech_lease_until timestamptz,
  ADD COLUMN speech_identity jsonb,
  ADD CONSTRAINT library_audio_speech_lease CHECK (
    (speech_token IS NULL AND speech_owner IS NULL AND speech_lease_until IS NULL)
    OR (speech_token IS NOT NULL AND speech_owner IS NOT NULL AND speech_lease_until IS NOT NULL
        AND speech_identity IS NOT NULL AND speech_state = 'pending')
  ),
  ADD CONSTRAINT library_audio_speech_terminal CHECK (
    speech_state <> 'no_speech' OR speech_identity IS NOT NULL
  );
