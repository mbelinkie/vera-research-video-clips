-- A People-panel grant reserves the canonical user and membership before profile creation.
ALTER TABLE users ADD COLUMN profile_pending boolean NOT NULL DEFAULT false;

-- Existing untouched operator-created placeholders must complete onboarding too.
UPDATE users SET profile_pending = true
WHERE admission_generation > 0
  AND display_name = 'Invited member'
  AND handle = 'user_' || substring(replace(id::text, '-', ''), 1, 20)
  AND created_at = updated_at;
