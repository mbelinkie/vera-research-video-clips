-- Keep inventory, exact WHATWG backfill and constraints atomic. Quiesce
-- retained-catalog writers before rollout; review the read-only inventory first.
LOCK TABLE videos, library_sources IN ACCESS EXCLUSIVE MODE;
ALTER TABLE library_sources
  ADD COLUMN web_url_raw text,
  ADD COLUMN web_url_canonical text,
  ADD COLUMN web_url_sha256 text;

-- VERA_0083_EXACT_WEB_BACKFILL

-- The raw citation is bound to the stored key, including URL edits/removals.
-- SHA256 bounds index size even for maximum-size (4096-character) URLs.
-- Application writes derive the canonical text using the shared WHATWG helper.
ALTER TABLE library_sources ADD CONSTRAINT library_web_url_key_binding CHECK (
  (kind <> 'web_page' OR legacy_video_id IS NULL)
  AND CASE WHEN kind = 'web_page' AND bibliography #>> '{url,value}' IS NOT NULL THEN
    web_url_raw IS NOT NULL
    AND web_url_raw = bibliography #>> '{url,value}'
    AND web_url_canonical IS NOT NULL
    AND web_url_sha256 IS NOT NULL
    AND web_url_sha256 = encode(sha256(convert_to(web_url_canonical,'UTF8')),'hex')
  ELSE
    web_url_raw IS NULL AND web_url_canonical IS NULL AND web_url_sha256 IS NULL
  END
);
CREATE UNIQUE INDEX library_web_url_identity
  ON library_sources(project_id,web_url_sha256)
  WHERE kind = 'web_page' AND web_url_sha256 IS NOT NULL;

-- The existing registry and linked-source PK already enforce ordinary video
-- adds. An explicit standalone identity could otherwise name the same video
-- under a different UUID, bypassing the linked row's NULL JSON identity.
-- Bind explicit YouTube identities to that registry UUID, without rewriting
-- any historical IDs or changing the project-video trigger.
ALTER TABLE videos ADD CONSTRAINT videos_registry_identity_binding
  UNIQUE (id, source_provider, provider_media_id);
ALTER TABLE library_sources
  ADD COLUMN explicit_youtube_provider text GENERATED ALWAYS AS
    (CASE WHEN source_identity->>'provider' = 'youtube' THEN 'youtube' END) STORED,
  ADD COLUMN explicit_youtube_media_id text GENERATED ALWAYS AS
    (CASE WHEN source_identity->>'provider' = 'youtube' THEN source_identity->>'providerMediaId' END) STORED,
  ADD CONSTRAINT library_explicit_youtube_identity_shape CHECK (
    (kind <> 'youtube' OR source_identity IS NULL OR (
      explicit_youtube_provider IS NOT NULL AND
      explicit_youtube_media_id IS NOT NULL AND explicit_youtube_media_id <> ''
    )) AND (explicit_youtube_provider IS NULL OR (
      kind = 'youtube' AND explicit_youtube_media_id IS NOT NULL AND explicit_youtube_media_id <> ''
    ))
  ),
  ADD CONSTRAINT library_explicit_youtube_registry_fk
    FOREIGN KEY (id, explicit_youtube_provider, explicit_youtube_media_id)
    REFERENCES videos(id, source_provider, provider_media_id);
