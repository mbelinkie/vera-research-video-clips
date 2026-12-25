-- #286: a project is active, archived (read-only, any Producer brings it back) or
-- closed (deleted for good; its rows stay). See docs/design/286-one-project.md, 4 to 7.
-- Nothing is erased here and no existing row is rewritten.
ALTER TABLE projects ADD COLUMN state text NOT NULL DEFAULT 'active'
  CONSTRAINT projects_state_check CHECK (state IN ('active', 'archived', 'closed'));

ALTER TABLE project_governance_audit_events
  DROP CONSTRAINT project_governance_audit_events_event_type_check,
  ADD CONSTRAINT project_governance_audit_events_event_type_check CHECK (
    event_type IN (
      'project_converted', 'visibility_changed', 'invitation_created',
      'invitation_accepted', 'invitation_rejected', 'invitation_revoked',
      'open_joined', 'member_role_changed', 'member_removed',
      'ownership_transferred', 'project_renamed', 'project_archived',
      'project_restored', 'project_closed'
    )
  );

-- A shared video belongs to every project that uses it. Changing it for one must
-- never run into another project that is archived or closed.
CREATE OR REPLACE FUNCTION library_video_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE library_sources s SET version=s.version+1 FROM projects p
    WHERE s.legacy_video_id=NEW.id AND p.id=s.project_id AND p.state='active';
  RETURN NEW;
END $$;

-- Like 0092, resolve the catalog schema once; the installed functions never read
-- the caller's search_path.
DO $install_project_state$
DECLARE catalog_schema text := pg_catalog.current_schema();
DECLARE guarded text;
BEGIN
  IF catalog_schema IS NULL THEN RAISE EXCEPTION 'Catalog schema is unavailable'; END IF;
  EXECUTE pg_catalog.replace($ddl$
-- One rule for every table. It takes no lock: each statement sees the state as it is
-- then. VP409 is answered as 409 project_archived by the API.
CREATE FUNCTION public.require_active_project(p_project uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $require$
DECLARE found_state text;
BEGIN
  SELECT p.state INTO found_state FROM public.projects p WHERE p.id=p_project;
  IF found_state IS NULL OR found_state='active' THEN RETURN; END IF;
  -- An export a computer already accepted can never be claimed again, so its start,
  -- heartbeat and result still land while archived. Never once closed.
  IF found_state='archived' AND current_setting('vera.finish_export',true)='on' THEN RETURN; END IF;
  RAISE EXCEPTION 'This project is archived or deleted and cannot be changed.' USING ERRCODE='VP409';
END
$require$;

CREATE FUNCTION public.guard_project_content() RETURNS trigger
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $guard$
BEGIN
  IF TG_OP='DELETE' THEN
    PERFORM public.require_active_project(OLD.project_id);
    RETURN OLD;
  END IF;
  PERFORM public.require_active_project(NEW.project_id);
  RETURN NEW;
END
$guard$;

-- For a table that reaches its project through a parent: (parent table, own column).
CREATE FUNCTION public.guard_project_child() RETURNS trigger
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $child$
DECLARE target uuid;
BEGIN
  EXECUTE format('SELECT project_id FROM public.%I WHERE id=($1).%I', TG_ARGV[0], TG_ARGV[1])
    INTO target USING CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END;
  PERFORM public.require_active_project(target);
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END
$child$;

CREATE FUNCTION public.guard_project_state() RETURNS trigger
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $state$
BEGIN
  IF OLD.state='closed' THEN
    RAISE EXCEPTION 'A deleted project cannot be changed.' USING ERRCODE='VP409';
  END IF;
  -- Governance and restores still move the version and visibility.
  IF OLD.state='archived' AND NEW.state='archived' AND
    (NEW.name, NEW.description, NEW.kind, NEW.keyword_set_version, NEW.local_processing_state,
      NEW.local_processing_version, NEW.source_captions_preferred, NEW.source_captions_version)
    IS DISTINCT FROM
    (OLD.name, OLD.description, OLD.kind, OLD.keyword_set_version, OLD.local_processing_state,
      OLD.local_processing_version, OLD.source_captions_preferred, OLD.source_captions_version)
  THEN PERFORM public.require_active_project(OLD.id); END IF;
  RETURN NEW;
END
$state$;
CREATE TRIGGER a10_project_state BEFORE UPDATE ON public.projects
  FOR EACH ROW EXECUTE FUNCTION public.guard_project_state();

CREATE FUNCTION public.guard_closed_project_access() RETURNS trigger
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $access$
BEGIN
  IF EXISTS (SELECT 1 FROM public.projects p WHERE p.id=NEW.project_id AND p.state='closed') THEN
    RAISE EXCEPTION 'A deleted project cannot be joined.' USING ERRCODE='VP409';
  END IF;
  RETURN NEW;
END
$access$;
CREATE TRIGGER a05_closed_project BEFORE INSERT ON public.project_members
  FOR EACH ROW EXECUTE FUNCTION public.guard_closed_project_access();
CREATE TRIGGER a05_closed_project BEFORE INSERT ON public.project_invitations
  FOR EACH ROW EXECUTE FUNCTION public.guard_closed_project_access();

-- It runs at commit, when a restore has already moved on to another owner's role.
CREATE FUNCTION public.check_project_closure() RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $closure$
BEGIN
  IF EXISTS (SELECT 1 FROM public.projects p WHERE p.id=NEW.id AND p.state='closed') AND (
    EXISTS (SELECT 1 FROM public.project_members m WHERE m.project_id=NEW.id)
    OR EXISTS (SELECT 1 FROM public.project_invitations i WHERE i.project_id=NEW.id AND i.state='pending'))
  THEN RAISE EXCEPTION 'A deleted project still has members or invitations'; END IF;
  RETURN NULL;
END
$closure$;
REVOKE ALL ON FUNCTION public.check_project_closure() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER a50_project_closure AFTER UPDATE OF state ON public.projects
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.check_project_closure();

CREATE OR REPLACE FUNCTION public.register_authority_permit(
  p_op uuid, p_sequence bigint, p_hash text, p_actions jsonb,
  p_epoch bigint, p_expiry timestamptz
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $register$
DECLARE e public.authority_enforcement_state%ROWTYPE;
DECLARE a jsonb;
DECLARE k text;
DECLARE identities text[] := ARRAY[]::text[];
DECLARE identity_key text;
BEGIN
  SELECT * INTO STRICT e FROM public.authority_enforcement_state WHERE singleton;
  IF NOT e.enabled OR p_epoch IS DISTINCT FROM e.epoch OR p_op IS NULL
    OR nullif(current_setting('vera.authority_deployment',true),'')::uuid IS DISTINCT FROM e.deployment
    OR p_sequence IS NULL OR p_sequence <= 0 OR p_hash IS NULL
    OR p_hash !~ '^[0-9a-f]{64}$' OR p_expiry IS NULL
    OR p_expiry <= clock_timestamp() OR p_expiry > clock_timestamp() + interval '5 minutes'
    OR jsonb_typeof(p_actions) IS DISTINCT FROM 'array'
  THEN RAISE EXCEPTION 'Invalid authority permit'; END IF;
  IF jsonb_array_length(p_actions) NOT BETWEEN 1 AND 10000 THEN
    RAISE EXCEPTION 'Invalid authority action count';
  END IF;
  FOR a IN SELECT value FROM jsonb_array_elements(p_actions) LOOP
    k := a->>'kind';
    IF jsonb_typeof(a) IS DISTINCT FROM 'object' OR k IS NULL THEN
      RAISE EXCEPTION 'Invalid authority action';
    END IF;
    IF k IN ('member-remove','member-role') THEN
      IF a->>'project' IS NULL OR (a->>'project')::uuid::text <> a->>'project'
        OR a->>'user' IS NULL OR (a->>'user')::uuid::text <> a->>'user'
        OR jsonb_typeof(a->'generation') IS DISTINCT FROM 'number'
        OR (a->>'generation')::integer <= 0
        OR a->>'priorRole' IS NULL
        OR a->>'priorRole' NOT IN ('owner','administrator','editor','researcher','viewer')
      THEN RAISE EXCEPTION 'Invalid membership authority action'; END IF;
      IF k = 'member-role' THEN
        IF a->>'nextRole' IS NULL OR a->>'nextRole' = a->>'priorRole'
          OR a->>'nextRole' NOT IN ('owner','administrator','editor','researcher','viewer')
          OR a IS DISTINCT FROM jsonb_build_object('kind',k,'project',a->>'project',
            'user',a->>'user','generation',(a->>'generation')::integer,
            'priorRole',a->>'priorRole','nextRole',a->>'nextRole')
        THEN RAISE EXCEPTION 'Invalid role authority action'; END IF;
      ELSIF a IS DISTINCT FROM jsonb_build_object('kind',k,'project',a->>'project',
        'user',a->>'user','generation',(a->>'generation')::integer,'priorRole',a->>'priorRole')
      THEN RAISE EXCEPTION 'Invalid removal authority action'; END IF;
      identity_key := 'member:' || (a->>'project') || ':' || (a->>'user');
    ELSIF k IN ('user-disable','user-delete') THEN
      IF a->>'user' IS NULL OR (a->>'user')::uuid::text <> a->>'user'
        OR jsonb_typeof(a->'generation') IS DISTINCT FROM 'number'
        OR (a->>'generation')::bigint < 0
        OR jsonb_typeof(a->'priorDisabled') IS DISTINCT FROM 'boolean'
        OR a IS DISTINCT FROM jsonb_build_object('kind',k,'user',a->>'user',
          'generation',(a->>'generation')::bigint,'priorDisabled',(a->>'priorDisabled')::boolean)
      THEN RAISE EXCEPTION 'Invalid account authority action'; END IF;
      identity_key := 'user:' || (a->>'user');
    ELSE
      RAISE EXCEPTION 'Unsupported authority action';
    END IF;
    IF identity_key = ANY(identities) THEN RAISE EXCEPTION 'Duplicate authority action'; END IF;
    identities := array_append(identities, identity_key);
  END LOOP;
  -- Owner changes are indivisible pairs within the same project. Removing the
  -- owner closes the project for good (#286), so nothing else may share its permit.
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_actions) AS x(a)
    WHERE x.a->>'priorRole' = 'owner' AND x.a->>'kind' = 'member-remove'
      AND EXISTS (SELECT 1 FROM jsonb_array_elements(p_actions) AS y(a)
        WHERE y.a->>'kind' <> 'member-remove'
          OR y.a->>'project' IS DISTINCT FROM x.a->>'project')
  ) OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_actions) AS x(a)
    WHERE x.a->>'kind' = 'member-role'
      AND (x.a->>'priorRole' = 'owner' OR x.a->>'nextRole' = 'owner')
      AND 1 <> (SELECT count(*) FROM jsonb_array_elements(p_actions) AS y(a)
        WHERE y.a->>'project' = x.a->>'project' AND y.a->>'kind' = 'member-role'
          AND ((x.a->>'priorRole' = 'owner' AND y.a->>'nextRole' = 'owner')
            OR (x.a->>'nextRole' = 'owner' AND y.a->>'priorRole' = 'owner')))
  ) THEN RAISE EXCEPTION 'Incomplete ownership transfer'; END IF;
  INSERT INTO public.authority_journal_permits(op,deployment,anchored_sequence,anchored_hash,actions,epoch,expires_at)
  VALUES (p_op,e.deployment,p_sequence,p_hash,p_actions,p_epoch,p_expiry);
END
$register$;

CREATE OR REPLACE FUNCTION public.check_authority_receipt_set()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $complete$
DECLARE p public.authority_journal_permits%ROWTYPE;
BEGIN
  SELECT * INTO STRICT p FROM public.authority_journal_permits WHERE op=NEW.op;
  IF p.state <> 'consumed' OR p.writer_xid IS DISTINCT FROM txid_current()
    OR (SELECT count(*) FROM public.authority_journal_receipts WHERE op=p.op)
        <> jsonb_array_length(p.actions)
    OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(p.actions) WITH ORDINALITY AS a(action,ordinality)
      LEFT JOIN public.authority_journal_receipts r ON r.op=p.op AND r.action_index=a.ordinality-1
      WHERE r.finalized IS DISTINCT FROM true OR r.writer_xid IS DISTINCT FROM p.writer_xid
        OR r.action IS DISTINCT FROM a.action
        OR (r.action->>'kind'<>'user-delete' AND
          (r.resulting_generation IS NULL OR r.resulting_generation <= (r.action->>'generation')::bigint))
    )
    -- The journal records a closure as its owner's removal (#286).
    OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(p.actions) AS a(action)
      JOIN public.projects t ON t.id=(a.action->>'project')::uuid
      WHERE a.action->>'kind'='member-remove' AND a.action->>'priorRole'='owner'
        AND t.state<>'closed'
    )
  THEN RAISE EXCEPTION 'Incomplete authority receipt set'; END IF;
  RETURN NULL;
END
$complete$;
$ddl$, 'public.', pg_catalog.quote_ident(catalog_schema) || '.');

  FOREACH guarded IN ARRAY ARRAY[
    'authoring_build_snapshots', 'chrome_video_submissions', 'clip_candidates',
    'clip_comment_commands', 'clip_comments', 'clip_follow_commands', 'clip_follows',
    'clip_range_revisions', 'clip_tags', 'export_presets', 'export_requests',
    'extension_capture_assets', 'extension_captures',
    'hosted_transcription_approval_commands', 'jobs', 'kept_original_transcripts',
    'library_audio_assets', 'library_item_hides', 'library_item_topics', 'library_items',
    'library_local_file_assets', 'library_local_video_transcripts',
    'library_page_captures', 'library_page_heads', 'library_page_pending_captures',
    'library_page_receipts', 'library_page_reviews', 'library_page_revisions',
    'library_pdf_documents', 'library_pdf_page_representations', 'library_pdf_pages',
    'library_pdf_quote_revisions', 'library_reference_pictures',
    'library_saved_page_quotes', 'library_saved_page_strips', 'library_saved_pages',
    'library_source_reuse_receipts', 'library_sources', 'library_still_assets',
    'logged_export_batches', 'logged_export_cancel_intents',
    'manual_timed_transcript_activations', 'manual_timed_transcript_candidates',
    'manual_timed_transcript_imports', 'pilot_transcription_admission_events',
    'pilot_transcription_admissions', 'project_bookmark_commands', 'project_bookmarks',
    'project_export_preset_defaults', 'project_keyword_aliases',
    'project_keyword_commands', 'project_keyword_scans', 'project_keyword_suggestions',
    'project_keywords', 'project_local_processing_commands', 'project_paid_service_limits',
    'project_paid_service_policies', 'project_paid_service_requests',
    'project_settings_commands',
    'project_video_activity_events', 'project_video_claim_events', 'project_video_claims',
    'project_video_flags', 'project_video_governance_events',
    'project_video_language_decisions', 'project_video_language_evidence',
    'project_video_priority_commands', 'project_video_review_cycles',
    'project_video_review_events', 'project_video_triage_commands',
    'project_video_triage_events', 'project_videos', 'source_discussion_comments',
    'sync_events', 'transcript_translation_lineages', 'transcript_uploads',
    'transcript_versions', 'transcription_batch_archive_commands',
    'transcription_batch_item_cancel_commands', 'transcription_batch_item_retry_commands',
    'transcription_batches', 'transcription_job_cancel_requests',
    'youtube_source_author_reasons', 'youtube_source_moments'
  ] LOOP
    EXECUTE pg_catalog.format('CREATE TRIGGER a05_project_active BEFORE INSERT OR UPDATE OR DELETE ON %I
      FOR EACH ROW EXECUTE FUNCTION guard_project_content()', guarded);
  END LOOP;
END
$install_project_state$;

CREATE TRIGGER a05_project_active BEFORE INSERT OR UPDATE OR DELETE ON clip_candidate_tags
  FOR EACH ROW EXECUTE FUNCTION guard_project_child('clip_candidates', 'clip_id');
CREATE TRIGGER a05_project_active BEFORE INSERT OR UPDATE OR DELETE ON clip_comment_mentions
  FOR EACH ROW EXECUTE FUNCTION guard_project_child('clip_comments', 'comment_id');
CREATE TRIGGER a05_project_active BEFORE INSERT OR UPDATE OR DELETE ON clip_language_evidence
  FOR EACH ROW EXECUTE FUNCTION guard_project_child('clip_candidates', 'clip_id');
CREATE TRIGGER a05_project_active BEFORE INSERT OR UPDATE OR DELETE ON export_preset_versions
  FOR EACH ROW EXECUTE FUNCTION guard_project_child('export_presets', 'preset_id');
CREATE TRIGGER a05_project_active BEFORE INSERT OR UPDATE OR DELETE ON logged_export_batch_items
  FOR EACH ROW EXECUTE FUNCTION guard_project_child('logged_export_batches', 'batch_id');
CREATE TRIGGER a05_project_active BEFORE INSERT OR UPDATE OR DELETE ON logged_export_canceled_results
  FOR EACH ROW EXECUTE FUNCTION guard_project_child('export_requests', 'export_request_id');
CREATE TRIGGER a05_project_active BEFORE INSERT OR UPDATE OR DELETE ON logged_export_deliveries
  FOR EACH ROW EXECUTE FUNCTION guard_project_child('export_requests', 'export_request_id');
CREATE TRIGGER a05_project_active BEFORE INSERT OR UPDATE OR DELETE ON logged_export_execution_progress
  FOR EACH ROW EXECUTE FUNCTION guard_project_child('export_requests', 'export_request_id');
CREATE TRIGGER a05_project_active BEFORE INSERT OR UPDATE OR DELETE ON logged_export_executions
  FOR EACH ROW EXECUTE FUNCTION guard_project_child('export_requests', 'export_request_id');
CREATE TRIGGER a05_project_active BEFORE INSERT OR UPDATE OR DELETE ON logged_export_failure_results
  FOR EACH ROW EXECUTE FUNCTION guard_project_child('export_requests', 'export_request_id');
CREATE TRIGGER a05_project_active BEFORE INSERT OR UPDATE OR DELETE ON logged_export_success_results
  FOR EACH ROW EXECUTE FUNCTION guard_project_child('export_requests', 'export_request_id');
CREATE TRIGGER a05_project_active BEFORE INSERT OR UPDATE OR DELETE ON manual_timed_transcript_import_targets
  FOR EACH ROW EXECUTE FUNCTION guard_project_child('manual_timed_transcript_imports', 'import_id');
CREATE TRIGGER a05_project_active BEFORE INSERT OR UPDATE OR DELETE ON pilot_transcription_cancel_commands
  FOR EACH ROW EXECUTE FUNCTION guard_project_child('jobs', 'job_id');
CREATE TRIGGER a05_project_active BEFORE INSERT OR UPDATE OR DELETE ON transcript_artifacts
  FOR EACH ROW EXECUTE FUNCTION guard_project_child('transcript_versions', 'transcript_version_id');
CREATE TRIGGER a05_project_active BEFORE INSERT OR UPDATE OR DELETE ON transcript_translation_jobs
  FOR EACH ROW EXECUTE FUNCTION guard_project_child('transcript_translation_lineages', 'lineage_id');
CREATE TRIGGER a05_project_active BEFORE INSERT OR UPDATE OR DELETE ON transcript_translation_versions
  FOR EACH ROW EXECUTE FUNCTION guard_project_child('transcript_translation_lineages', 'lineage_id');
CREATE TRIGGER a05_project_active BEFORE INSERT OR UPDATE OR DELETE ON transcript_upload_targets
  FOR EACH ROW EXECUTE FUNCTION guard_project_child('transcript_uploads', 'upload_id');
CREATE TRIGGER a05_project_active BEFORE INSERT OR UPDATE OR DELETE ON transcription_batch_items
  FOR EACH ROW EXECUTE FUNCTION guard_project_child('transcription_batches', 'batch_id');
CREATE TRIGGER a05_project_active BEFORE INSERT OR UPDATE OR DELETE ON worker_leases
  FOR EACH ROW EXECUTE FUNCTION guard_project_child('jobs', 'job_id');
