-- A note belongs to the page capture, not the shared canonical source.
-- Reusing a source must never replace a different researcher’s note.
ALTER TABLE extension_captures ADD COLUMN page_note text
  CHECK (page_note IS NULL OR (kind = 'page' AND char_length(page_note) <= 20000));
