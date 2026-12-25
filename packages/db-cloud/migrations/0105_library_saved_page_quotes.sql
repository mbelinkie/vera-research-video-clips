-- Which words of a saved web page a quote covers (#865). No existing table or
-- row changes. The quote's text stays in library_items, like every quote's.
-- Deleting the quote or its page removes the link.
CREATE TABLE library_saved_page_quotes (
  project_id uuid NOT NULL,
  item_id uuid NOT NULL,
  saved_page_id uuid NOT NULL,
  word_start integer NOT NULL CHECK (word_start >= 0),
  word_end integer NOT NULL CHECK (word_end < 60000),
  PRIMARY KEY (project_id, item_id),
  CHECK (word_start <= word_end),
  FOREIGN KEY (project_id, item_id)
    REFERENCES library_items(project_id, id) ON DELETE CASCADE,
  FOREIGN KEY (project_id, saved_page_id)
    REFERENCES library_saved_pages(project_id, saved_page_id) ON DELETE CASCADE
);

CREATE INDEX library_saved_page_quotes_page
  ON library_saved_page_quotes(project_id, saved_page_id);
