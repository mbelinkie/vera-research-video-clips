-- Synthetic, deterministic fixture. Run only after migrating an empty disposable DB.
CREATE FUNCTION pg_temp.fixture_id(n integer) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
$$;
INSERT INTO users(id, external_subject, display_name, handle, normalized_handle)
SELECT pg_temp.fixture_id(n), 'fixture:697:' || n, 'Fixture ' || n, 'fixture_' || n, 'fixture_' || n
FROM generate_series(1,5) n;
INSERT INTO projects(id, name, created_by) VALUES
  (pg_temp.fixture_id(10), 'Synthetic catalog', pg_temp.fixture_id(1)),
  (pg_temp.fixture_id(11), 'Foreign catalog', pg_temp.fixture_id(5));
INSERT INTO project_members(project_id,user_id,role)
SELECT pg_temp.fixture_id(10),pg_temp.fixture_id(n),
  CASE n WHEN 1 THEN 'owner' WHEN 3 THEN 'viewer' ELSE 'researcher' END
FROM generate_series(1,4) n;
INSERT INTO project_members(project_id,user_id,role)
VALUES (pg_temp.fixture_id(11),pg_temp.fixture_id(5),'owner');
INSERT INTO videos(id,youtube_video_id,provider_media_id,source_provider,canonical_url,title,channel)
SELECT pg_temp.fixture_id(100000+n), 'v'||lpad(n::text,10,'0'), 'v'||lpad(n::text,10,'0'),
  'youtube','https://www.youtube.com/watch?v=v'||lpad(n::text,10,'0'),'Video '||n,'Fixture channel'
FROM generate_series(1,100) n;
INSERT INTO project_videos(project_id,video_id,created_at,added_by)
SELECT pg_temp.fixture_id(10),id,'2026-01-01T00:00:00Z'::timestamptz,pg_temp.fixture_id(1) FROM videos;
INSERT INTO library_sources(project_id,id,kind,bibliography,details,created_at,recent_sort_at,added_by)
SELECT pg_temp.fixture_id(10),pg_temp.fixture_id(100000+n),'offline',
  jsonb_build_object('title',jsonb_build_object('value','Archive '||n,'state','confirmed'),
    'authors',jsonb_build_object('value',jsonb_build_array('Fixture author '||(n%7)),'state','confirmed')),
  '{"subtype":"book"}','2026-01-01T00:00:00Z'::timestamptz,
  '2026-01-01T00:00:00Z'::timestamptz + (n/3)*interval '1 second',pg_temp.fixture_id(1+n%2)
FROM generate_series(101,2000) n;
UPDATE library_sources SET hidden_at='2026-02-01T00:00:00Z',hidden_by=pg_temp.fixture_id(1)
WHERE project_id=pg_temp.fixture_id(10) AND right(id::text,12)::integer%20=0;
-- Same source UUID in another project is intentional: the join must use the compound key.
INSERT INTO library_sources(project_id,id,kind,bibliography,details,created_at,recent_sort_at,added_by)
VALUES(pg_temp.fixture_id(11),pg_temp.fixture_id(100101),'offline',
  '{"title":{"value":"Foreign-only title","state":"confirmed"}}','{"subtype":"book"}',
  '2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',pg_temp.fixture_id(5));
INSERT INTO clip_tags(id,project_id,name,normalized_name)
VALUES(pg_temp.fixture_id(20),pg_temp.fixture_id(10),'Archive','archive'),
      (pg_temp.fixture_id(21),pg_temp.fixture_id(10),'Zebra','zebra'),
      (pg_temp.fixture_id(22),pg_temp.fixture_id(11),'Archive','archive');
-- 9,500 native rows plus 500 legacy clips. Source 1 holds 2,000 native rows
-- and five legacy clips. Timestamp ties exercise stable ID ordering.
WITH generated AS (
  SELECT n,CASE WHEN n<=2000 THEN 1 ELSE 2+(n-2001)%1999 END AS source_n,
    '2026-01-02T00:00:00Z'::timestamptz+(n/4)*interval '1 second' AS at
  FROM generate_series(1,9500) n
)
INSERT INTO library_items(id,project_id,source_id,kind,content,notes,created_by,created_at,updated_at)
SELECT pg_temp.fixture_id(200000+n),pg_temp.fixture_id(10),pg_temp.fixture_id(100000+source_n),
  CASE WHEN source_n<=100 AND n%2=0 THEN 'clip' ELSE 'quote' END,
  CASE WHEN source_n<=100 AND n%2=0
    THEN jsonb_build_object('startMs',1000,'endMs',2000,'text','Fixture clip '||n)
    ELSE jsonb_build_object('text','Fixture quote '||n) END,
  CASE WHEN n%11=0 THEN 'needle 100%_literal' ELSE '' END,
  pg_temp.fixture_id(1+n%2),at,at FROM generated;
INSERT INTO clip_candidates(id,project_id,video_id,youtube_video_id,canonical_url,video_title,
  source_provider,provider_media_id,idempotency_key,export_start_ms,export_end_ms,
  selection_kind,speech_status,selection_snapshot,language_evidence_schema_version,
  created_by,created_at,updated_at)
SELECT pg_temp.fixture_id(200000+n),pg_temp.fixture_id(10),v.id,v.youtube_video_id,v.canonical_url,v.title,
  'youtube',v.provider_media_id,'fixture-697-'||n,1000,2000,
  'player_time_range','transcript_unavailable',
  '{"selectionType":"player_time_range","sourceStartMs":1000,"sourceEndMs":2000,"exportStartMs":1000,"exportEndMs":2000,"origin":"manual_player","speechStatus":"transcript_unavailable"}',
  3,pg_temp.fixture_id(1+n%2),
  '2026-01-02T00:00:00Z'::timestamptz+(n/4)*interval '1 second',
  '2026-01-02T00:00:00Z'::timestamptz+(n/4)*interval '1 second'
FROM generate_series(9501,10000) n
JOIN videos v ON v.id=pg_temp.fixture_id(100001+(n-9501)%100);
INSERT INTO library_item_topics(project_id,item_id,tag_id)
SELECT project_id,id,pg_temp.fixture_id(20) FROM library_items WHERE right(id::text,12)::integer%3=0
UNION ALL
SELECT project_id,id,pg_temp.fixture_id(21) FROM library_items WHERE right(id::text,12)::integer%7=0;
INSERT INTO clip_candidate_tags(clip_id,tag_id)
SELECT id,pg_temp.fixture_id(20) FROM clip_candidates WHERE right(id::text,12)::integer%3=0;
INSERT INTO library_item_hides(project_id,item_id,hidden_at,hidden_by)
SELECT project_id,id,'2026-02-01T00:00:00Z',pg_temp.fixture_id(1)
FROM project_library_items WHERE right(id::text,12)::integer%25=0;
INSERT INTO library_items(id,project_id,source_id,kind,content,created_by,created_at,updated_at)
VALUES (pg_temp.fixture_id(300001),pg_temp.fixture_id(11),pg_temp.fixture_id(100101),'quote',
  '{"text":"Foreign-only quote"}',pg_temp.fixture_id(5),'2026-01-02T00:00:00Z','2026-01-02T00:00:00Z'),
  (pg_temp.fixture_id(300002),pg_temp.fixture_id(10),pg_temp.fixture_id(100101),'page','{}',
  pg_temp.fixture_id(1),'2026-01-02T00:00:00Z','2026-01-02T00:00:00Z');
INSERT INTO project_keywords(id,project_id,label,normalized_label,created_by,updated_by)
VALUES(pg_temp.fixture_id(30),pg_temp.fixture_id(10),'Fixture keyword','fixture keyword',pg_temp.fixture_id(1),pg_temp.fixture_id(1));
INSERT INTO transcript_versions(id,project_id,video_id,lineage_id,version,schema_version,source_language,
 target_language,timing_precision,manifest_object_key,manifest_object_version_id,manifest_sha256,finalized_at)
SELECT pg_temp.fixture_id(400000+n),pg_temp.fixture_id(10),pg_temp.fixture_id(100000+n),
 pg_temp.fixture_id(500000+n),1,1,'en','en','word','fixtures/697.json','fixture-version',repeat('c',64),'2026-01-01T00:00:00Z'
FROM generate_series(1,100) n;
INSERT INTO project_keyword_scans(id,project_id,video_id,transcript_version_id,keyword_set_version,
 scanner_schema_version,state,attempt,approved_keyword_count,artifact_object_key,artifact_object_version_id,
 artifact_sha256,artifact_size_bytes,artifact_schema_version,occurrence_count,matched_keyword_count,
 duration_ms,terminal_actor_id,completed_at,keyword_counts)
SELECT pg_temp.fixture_id(600000+n*2+v),pg_temp.fixture_id(10),pg_temp.fixture_id(100000+n),
 pg_temp.fixture_id(400000+n),v,1,'completed',1,1,'fixtures/697-scan.json','fixture-version',
 repeat('a',64),1,1,CASE WHEN v=1 THEN 9 ELSE n%2 END,
 CASE WHEN v=1 THEN 1 ELSE n%2 END,60000,pg_temp.fixture_id(1),
 '2026-01-01T00:00:00Z'::timestamptz+v*interval '1 day',
 jsonb_build_array(jsonb_build_object('keywordId',pg_temp.fixture_id(30),'occurrenceCount',CASE WHEN v=1 THEN 9 ELSE n%2 END))
FROM generate_series(1,100) n CROSS JOIN generate_series(1,2) v;
ANALYZE;
