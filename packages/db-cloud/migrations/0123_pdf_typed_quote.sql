-- Separate from the selected-text binding: never invent a highlight.
ALTER TABLE library_items ADD COLUMN pdf_typed_page_number integer;
ALTER TABLE library_items ADD FOREIGN KEY (project_id, source_id, pdf_typed_page_number)
  REFERENCES library_pdf_pages(project_id, source_id, page_number);
ALTER TABLE library_items ADD CONSTRAINT library_pdf_typed_page_binding CHECK (
  (pdf_typed_page_number IS NULL AND NOT (content ? 'pdfTypedPage'))
  OR (pdf_typed_page_number IS NOT NULL AND kind = 'quote'
    AND pdf_page_number IS NULL AND NOT (content ? 'highlight')
    AND COALESCE(content #>> '{pdfTypedPage,page}' = pdf_typed_page_number::text, false))
);
