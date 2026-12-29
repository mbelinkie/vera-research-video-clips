-- Derived only: never import/export or treat this cache as authority.
CREATE TABLE source_keyword_text_hits (
  project_id uuid NOT NULL,
  source_id uuid NOT NULL,
  content_key text NOT NULL CHECK (content_key ~ '^[a-f0-9]{64}$'),
  keyword_set_version integer NOT NULL CHECK (keyword_set_version > 0),
  matcher_version integer NOT NULL CHECK (matcher_version > 0),
  state text NOT NULL CHECK (state IN ('complete','no_text','error')),
  keyword_counts jsonb NOT NULL CHECK (jsonb_typeof(keyword_counts)='array' AND jsonb_array_length(keyword_counts)<=200),
  retry_after timestamptz,
  PRIMARY KEY (project_id,source_id),
  FOREIGN KEY (project_id,source_id) REFERENCES library_sources(project_id,id) ON DELETE CASCADE,
  CHECK ((state='error')=(retry_after IS NOT NULL)),
  CHECK (state='complete' OR keyword_counts='[]'::jsonb)
);

-- Derived cache writes obey the same archived/closed project boundary as
-- the source and vocabulary they describe.
CREATE TRIGGER a05_project_active BEFORE INSERT OR UPDATE OR DELETE ON source_keyword_text_hits
  FOR EACH ROW EXECUTE FUNCTION guard_project_content();

-- A single canonical representation per source. The full exact identity is
-- computed from retained evidence, not the mutable source editorial version.
CREATE VIEW current_source_keyword_text AS
SELECT i.*, CASE WHEN evidence IS NOT NULL THEN
  encode(sha256(convert_to(jsonb_build_array(text_kind,evidence)::text,'UTF8')),'hex')
  END AS content_key
FROM (
  SELECT s.project_id,s.id AS source_id,s.hidden_at,s.details,
    CASE WHEN s.kind='web_page' AND w.saved_page_id IS NOT NULL THEN 'saved_page'
         ELSE s.kind END AS text_kind,
    w.saved_page_id, d.sha256 AS pdf_sha256,
    CASE
      WHEN s.kind='web_page' AND w.saved_page_id IS NOT NULL THEN
        jsonb_build_array(w.saved_page_id,w.sha256,w.object_version_id,w.object_key,w.byte_size)
      WHEN s.kind='web_page' AND s.details #>> '{extraction,status}'='ready' THEN
        s.details #> '{extraction,text}'
      WHEN s.kind='pdf' AND d.source_id IS NOT NULL THEN
        jsonb_build_array(d.sha256,d.object_version_id,d.object_key,d.byte_size,d.page_count)
      WHEN s.kind='audio' AND s.details->>'role'='speech' AND a.speech_transcript IS NOT NULL THEN
        jsonb_build_array(a.speech_transcript,a.manifest,a.playback_sha256)
      WHEN s.kind='local_video' AND v.transcript IS NOT NULL AND s.details->'localFile' IS NOT NULL THEN
        jsonb_build_array(v.transcript,s.details->'localFile',s.details->'durationMs')
    END AS evidence
  FROM library_sources s
  LEFT JOIN LATERAL (
    SELECT saved_page_id,sha256,object_version_id,object_key,byte_size FROM library_saved_pages w
    WHERE w.project_id=s.project_id AND w.source_id=s.id
    ORDER BY saved_at DESC,saved_page_id LIMIT 1
  ) w ON s.kind='web_page'
  LEFT JOIN library_pdf_documents d ON (d.project_id,d.source_id)=(s.project_id,s.id) AND s.kind='pdf'
  LEFT JOIN library_audio_assets a ON (a.project_id,a.source_id)=(s.project_id,s.id) AND s.kind='audio'
  LEFT JOIN library_local_video_transcripts v ON (v.project_id,v.source_id)=(s.project_id,s.id) AND s.kind='local_video'
  WHERE s.legacy_video_id IS NULL AND s.kind IN ('web_page','pdf','audio','local_video')
) i;
