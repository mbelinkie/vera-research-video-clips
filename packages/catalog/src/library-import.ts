import { createHash, randomUUID } from "node:crypto";
import {
  canonicalImportSelection,
  canonicalDialogSelection,
  DialogImportRequestSchema,
  DialogImportReceiptSchema,
  type DialogImportRequest,
  type DialogImportReceipt,
  type DialogImportStatus,
  LibraryImportReceiptSchema,
  LibraryImportRequestSchema,
  type AuthenticatedActor,
  type ClipCandidate,
  type LibraryImportReceipt,
  type LibraryImportRequest,
} from "@research-video/contracts";
import type { SqlDatabase } from "@research-video/db-cloud";
import {
  CatalogConflictError,
  CatalogNotFoundError,
  CatalogProjectArchivedError,
} from "./catalog-errors.ts";
import { findArticle, lockSourceIdentity } from "./library-web-source.ts";
import { addTopics } from "./topics.ts";
import {
  sourceEvidenceMatches,
  copySourceEvidence,
  preparePdfQuoteCopy,
  copyItemEvidence,
  type CaptureCopyBudget,
} from "./library-import-evidence.ts";
import { readLibraryItemRow } from "./library-queries.ts";
import {
  CatalogIdempotencyConflictError,
  CatalogInvalidRequestError,
} from "./index.ts";

// A batch can copy up to 500 selected items, plus this many historical
// capture receipts and their asset rows across all selected sources and items.
const maxCaptureRowsPerImport = 500;

type Session = Pick<SqlDatabase, "query">;
type Row = Record<string, unknown>;
/** Queues the keyword scan every newly active transcript gets. */
type KeywordScan = (
  projectId: string,
  videoId: string,
  transcriptVersionId: string,
) => Promise<void>;
type ItemRow = {
  id: string;
  version: number;
  sourceId: string;
  legacy: boolean;
};

// Read and lock the physical row, not the UNION view. Editorial writes and
// deletes cannot change the selected version while its copy is being made.
async function lockItem(
  tx: Session,
  projectId: string,
  id: string,
): Promise<ItemRow | undefined> {
  const modern = (
    await tx.query<{ id: string; version: number; source_id: string }>(
      "SELECT id,version,source_id FROM library_items WHERE project_id=$1 AND id=$2 AND kind<>'page' FOR SHARE",
      [projectId, id],
    )
  ).rows[0];
  if (modern)
    return {
      id: modern.id,
      version: Number(modern.version),
      sourceId: modern.source_id,
      legacy: false,
    };
  const legacy = (
    await tx.query<{ id: string; version: number; video_id: string }>(
      "SELECT id,version,video_id FROM clip_candidates WHERE project_id=$1 AND id=$2 FOR SHARE",
      [projectId, id],
    )
  ).rows[0];
  if (legacy)
    return {
      id: legacy.id,
      version: Number(legacy.version),
      sourceId: legacy.video_id,
      legacy: true,
    };
}

async function attachSource(
  tx: Session,
  origin: string,
  target: string,
  sourceId: string,
  actorId: string,
  now: string,
  legacy: boolean,
  scanKeywords: KeywordScan,
  captures: CaptureCopyBudget,
): Promise<string> {
  const source = (
    await tx.query<Row>(
      "SELECT * FROM library_sources WHERE project_id=$1 AND id=$2 FOR SHARE",
      [origin, sourceId],
    )
  ).rows[0];
  if (!source) throw new CatalogNotFoundError("Library source not found.");

  // Global video registry IDs are already stable across projects. Attaching a
  // video never refreshes global metadata or changes an existing target head.
  const video =
    source.legacy_video_id ||
    legacy ||
    source.kind === "youtube" ||
    source.kind === "provider_video"
      ? (
          await tx.query<{ id: string }>("SELECT id FROM videos WHERE id=$1", [
            sourceId,
          ])
        ).rows[0]?.id
      : undefined;
  if (legacy && !video)
    throw new CatalogConflictError(
      "The selected clip has no retained video identity.",
    );
  let targetId: string | undefined;
  if (video || source.kind === "youtube") {
    targetId = (
      await tx.query<{ id: string }>(
        "SELECT id FROM library_sources WHERE project_id=$1 AND id=$2 FOR SHARE",
        [target, sourceId],
      )
    ).rows[0]?.id;
  } else if (
    source.kind === "web_page" &&
    typeof source.web_url_canonical === "string"
  ) {
    targetId = await findArticle(tx, target, source.web_url_canonical);
  } else if (source.source_identity) {
    targetId = (
      await tx.query<{ id: string }>(
        `SELECT id FROM library_sources WHERE project_id=$1
      AND source_identity->>'provider'=$2::jsonb->>'provider'
      AND source_identity->>'providerMediaId'=$2::jsonb->>'providerMediaId' FOR SHARE`,
        [target, JSON.stringify(source.source_identity)],
      )
    ).rows[0]?.id;
  } else {
    // Non-unique sources may be reused only if both metadata and retained
    // content identities match.
    const matches = await tx.query<{ id: string }>(
      `SELECT id FROM library_sources
      WHERE project_id=$1 AND kind=$2 AND source_identity IS NULL
      AND bibliography IS NOT DISTINCT FROM $3::jsonb AND details IS NOT DISTINCT FROM $4::jsonb
      ORDER BY id FOR SHARE`,
      [
        target,
        source.kind,
        source.bibliography === null
          ? null
          : JSON.stringify(source.bibliography),
        source.details === null ? null : JSON.stringify(source.details),
      ],
    );
    for (const match of matches.rows) {
      if (await sourceEvidenceMatches(tx, origin, sourceId, target, match.id)) {
        targetId = match.id;
        break;
      }
    }
  }
  if (targetId) {
    const locked = await tx.query(
      "SELECT id FROM library_sources WHERE project_id=$1 AND id=$2 FOR SHARE",
      [target, targetId],
    );
    if (!locked.rows.length)
      throw new CatalogConflictError(
        "The matching source has changed; reload before importing.",
      );
  }
  if (
    targetId &&
    // A canonical article can have different captures in each project.
    // Keep the target's page pictures; copy the selected item's evidence
    // separately below, rather than requiring matching source-wide captures.
    !(
      source.kind === "web_page" && typeof source.web_url_canonical === "string"
    ) &&
    !(await sourceEvidenceMatches(tx, origin, sourceId, target, targetId))
  )
    throw new CatalogConflictError(
      "The matching source has different retained evidence.",
    );

  if (!targetId) {
    targetId = video || source.kind === "youtube" ? sourceId : randomUUID();
    // Adding a video by link does not take the source identity lock, so the
    // same video can be attached between the lookup above and this insert. Its
    // source is then reused; it has the video's own ID.
    const inserted = await tx.query(
      `INSERT INTO library_sources
      (project_id,id,kind,legacy_video_id,source_identity,bibliography,details,
       created_at,recent_sort_at,added_by,web_url_raw,web_url_canonical,web_url_sha256)
      SELECT $1,$2,kind,$3,source_identity,bibliography,details,$4,$4,$5,
             web_url_raw,web_url_canonical,web_url_sha256
      FROM library_sources WHERE project_id=$6 AND id=$7
      ON CONFLICT(project_id,id) DO NOTHING RETURNING id`,
      [target, targetId, video ?? null, now, actorId, origin, sourceId],
    );
    if (inserted.rows.length)
      await copySourceEvidence(
        tx,
        origin,
        sourceId,
        target,
        targetId,
        actorId,
        captures,
      );
  }
  if (video) {
    if (targetId !== video)
      throw new CatalogConflictError(
        "Video source identity conflicts with the target attachment.",
      );
    await tx.query(
      `INSERT INTO project_videos(project_id,video_id,version,created_at,updated_at,added_by)
      VALUES($1,$2,1,$3,$3,$4) ON CONFLICT(project_id,video_id) DO NOTHING`,
      [target, video, now, actorId],
    );
    await tx.query(
      `INSERT INTO project_video_review_cycles(id,project_id,video_id,cycle_number,status,version,opened_by,opened_at,updated_at)
      VALUES($1,$2,$3,1,'open',1,$4,$5,$5) ON CONFLICT(project_id,video_id,cycle_number) DO NOTHING`,
      [randomUUID(), target, video, actorId, now],
    );
    await copyActiveTranscript(tx, origin, target, video, now, scanKeywords);
  }
  return targetId;
}

// A copied catalog version has its own lifetime and points to the original
// finalized publication, not to another project's live rows.
async function copyActiveTranscript(
  tx: Session,
  origin: string,
  target: string,
  video: string,
  now: string,
  scanKeywords: KeywordScan,
) {
  const heads = await tx.query<{
    project_id: string;
    active_transcript_version_id: string | null;
  }>(
    `SELECT project_id,active_transcript_version_id FROM project_videos
     WHERE project_id IN ($1,$2) AND video_id=$3 ORDER BY project_id FOR UPDATE`,
    [origin, target, video],
  );
  if (
    heads.rows.find((row) => row.project_id === target)
      ?.active_transcript_version_id
  )
    return;
  const original = heads.rows.find(
    (row) => row.project_id === origin,
  )?.active_transcript_version_id;
  if (!original) return;
  const id = await copyTranscriptVersion(
    tx,
    origin,
    target,
    video,
    original,
    now,
  );
  await tx.query(
    `UPDATE project_videos SET active_transcript_version_id=$1,version=version+1,updated_at=$2
     WHERE project_id=$3 AND video_id=$4 AND active_transcript_version_id IS NULL`,
    [id, now, target, video],
  );
  await scanKeywords(target, video, id);
  await tx.query(
    `INSERT INTO sync_events(project_id,event_type,entity_id,server_version,payload,created_at)
     VALUES($1,'transcript.activated',$2,1,$3,$4)`,
    [target, id, JSON.stringify({ videoId: video }), now],
  );
}

async function copyTranscriptVersion(
  tx: Session,
  origin: string,
  target: string,
  video: string,
  original: string,
  now: string,
  /** Its own lineage, unless the target already uses the number there. */
  lineageId: string | null = null,
): Promise<string> {
  const version = await tx.query<{ id: string }>(
    `SELECT id FROM transcript_versions WHERE project_id=$1 AND video_id=$2 AND id=$3 AND finalized_at IS NOT NULL FOR SHARE`,
    [origin, video, original],
  );
  if (!version.rows.length)
    throw new CatalogConflictError(
      "The active transcript publication could not be retained.",
    );
  let id: string = randomUUID();
  const inserted = await tx.query<{ id: string }>(
    `INSERT INTO transcript_versions(id,project_id,video_id,lineage_id,version,schema_version,source_language,target_language,timing_precision,manifest_object_key,manifest_object_version_id,manifest_sha256,idempotency_key,finalized_at,created_at,published_project_id,published_version_id)
     SELECT $1,$2,video_id,coalesce($7::uuid,lineage_id),version,schema_version,source_language,target_language,timing_precision,manifest_object_key,manifest_object_version_id,manifest_sha256,NULL,finalized_at,$3,coalesce(published_project_id,project_id),coalesce(published_version_id,id)
     FROM transcript_versions WHERE project_id=$4 AND video_id=$5 AND id=$6
     ON CONFLICT(project_id,video_id,lineage_id,version) DO NOTHING RETURNING id`,
    [id, target, now, origin, video, original, lineageId],
  );
  if (inserted.rows.length) {
    await tx.query(
      `INSERT INTO transcript_artifacts(transcript_version_id,artifact_type,object_key,object_version_id,byte_size,sha256)
       SELECT $1,artifact_type,object_key,object_version_id,byte_size,sha256 FROM transcript_artifacts WHERE transcript_version_id=$2`,
      [id, original],
    );
  } else {
    const existing = await tx.query<{ id: string }>(
      `SELECT b.id FROM transcript_versions a JOIN transcript_versions b
       ON b.project_id=$1 AND b.video_id=a.video_id AND b.lineage_id=a.lineage_id AND b.version=a.version
       WHERE a.id=$2 AND coalesce(b.published_project_id,b.project_id)=coalesce(a.published_project_id,a.project_id)
       AND coalesce(b.published_version_id,b.id)=coalesce(a.published_version_id,a.id)
       AND b.manifest_object_key=a.manifest_object_key AND b.manifest_object_version_id=a.manifest_object_version_id AND b.manifest_sha256=a.manifest_sha256
       FOR SHARE OF b`,
      [target, original],
    );
    if (!existing.rows[0])
      throw new CatalogConflictError(
        "The matching transcript version has different retained evidence.",
      );
    id = existing.rows[0].id;
  }
  const manifest = await tx.query(
    `SELECT 1 FROM transcript_artifacts a JOIN transcript_versions v ON v.id=a.transcript_version_id
     WHERE v.id=$1 AND a.artifact_type='manifest' AND a.object_key=v.manifest_object_key
       AND a.object_version_id=v.manifest_object_version_id AND a.sha256=v.manifest_sha256`,
    [id],
  );
  if (!manifest.rows.length)
    throw new CatalogConflictError(
      "The active transcript has no retained manifest.",
    );
  return id;
}

/** A clip whose words were timed names its own transcript version, which is
 * never the current one, so it has to come along for the clip to be cut. */
async function copyClipTranscript(
  tx: Session,
  origin: string,
  target: string,
  clipId: string,
  now: string,
) {
  const timed = await tx.query<{
    id: string;
    video_id: string;
    taken: boolean;
  }>(
    // The target may have used this number for its own timing already. Readers
    // tell versions with one number apart by their track.
    `SELECT tv.id, tv.video_id, EXISTS (SELECT 1 FROM transcript_versions own
         WHERE own.project_id=$3 AND own.video_id=tv.video_id
           AND own.lineage_id=tv.lineage_id AND own.version=tv.version) AS taken
     FROM clip_candidates c
     JOIN transcript_versions tv ON tv.project_id=c.project_id AND tv.video_id=c.video_id
       AND tv.version=COALESCE(c.transcript_version,
         (c.selection_snapshot->'transcriptAttachment'->>'transcriptVersion')::integer)
     JOIN project_videos pv ON pv.project_id=tv.project_id AND pv.video_id=tv.video_id
     WHERE c.project_id=$1 AND c.id=$2
       AND tv.id IS DISTINCT FROM pv.active_transcript_version_id
       -- Another clip, or an earlier import, may have brought it already.
       AND NOT EXISTS (SELECT 1 FROM transcript_versions own
         WHERE own.project_id=$3 AND own.video_id=tv.video_id
           AND coalesce(own.published_project_id,own.project_id)=coalesce(tv.published_project_id,tv.project_id)
           AND coalesce(own.published_version_id,own.id)=coalesce(tv.published_version_id,tv.id))`,
    [origin, clipId, target],
  );
  for (const { id, video_id, taken } of timed.rows)
    await copyTranscriptVersion(
      tx,
      origin,
      target,
      video_id,
      id,
      now,
      taken ? randomUUID() : null,
    );
}

async function copyRecord(
  tx: Session,
  origin: string,
  target: string,
  item: ItemRow,
  targetId: string,
  sourceId: string,
  actor: AuthenticatedActor,
  now: string,
  readClip: (projectId: string, id: string) => Promise<ClipCandidate>,
  captures: CaptureCopyBudget,
) {
  const original = (await readLibraryItemRow(tx, origin, item.id)).item;
  if (item.legacy) {
    await tx.query(
      `INSERT INTO clip_candidates
      (id,project_id,video_id,youtube_video_id,canonical_url,video_title,video_channel,source_language,
       idempotency_key,transcript_track_id,transcript_version,first_segment_id,last_segment_id,first_token_id,last_token_id,
       transcript_start_ms,transcript_end_ms,export_start_ms,export_end_ms,timing_precision,end_timing,english_text,original_text,
       selection_text,language_evidence_schema_version,notes,selection_kind,speech_status,selection_snapshot,
       no_speech_attested_by,no_speech_attested_handle,no_speech_attested_display_name,no_speech_attested_at,no_speech_attestation_version,
       research_status,export_status,created_by,version,created_at,updated_at,source_provider,provider_media_id,library_title,library_speaker,
       range_revision,range_revision_first_version)
      SELECT $1,$2,$3,youtube_video_id,canonical_url,video_title,video_channel,source_language,
       $4,transcript_track_id,transcript_version,first_segment_id,last_segment_id,first_token_id,last_token_id,
       transcript_start_ms,transcript_end_ms,export_start_ms,export_end_ms,timing_precision,end_timing,english_text,original_text,
       selection_text,language_evidence_schema_version,notes,selection_kind,speech_status,selection_snapshot,
       no_speech_attested_by,no_speech_attested_handle,no_speech_attested_display_name,no_speech_attested_at,no_speech_attestation_version,
       research_status,'not_requested',$5,1,$6,$6,source_provider,provider_media_id,library_title,library_speaker,1,1
      FROM clip_candidates WHERE project_id=$7 AND id=$8`,
      [
        targetId,
        target,
        sourceId,
        randomUUID(),
        actor.userId,
        now,
        origin,
        item.id,
      ],
    );
    await tx.query(
      `INSERT INTO clip_language_evidence(clip_id,role,language,text,track_id,track_version,source_track_id,timing_precision)
      SELECT $1,role,language,text,track_id,track_version,source_track_id,timing_precision
      FROM clip_language_evidence WHERE clip_id=$2`,
      [targetId, item.id],
    );
    await copyClipTranscript(tx, origin, target, item.id, now);
    await tx.query(
      `INSERT INTO clip_follows(project_id,clip_id,user_id,following,version,updated_at)
      VALUES($1,$2,$3,true,1,$4)`,
      [target, targetId, actor.userId, now],
    );
    const clip = await readClip(target, targetId);
    await tx.query(
      `INSERT INTO sync_events(project_id,event_type,entity_id,server_version,payload,created_at)
      VALUES($1,'clip_candidate.created',$2,1,$3,$4)`,
      [
        target,
        targetId,
        JSON.stringify({
          clipId: targetId,
          exportStatus: "not_requested",
          languageEvidence: clip.languageEvidence,
        }),
        now,
      ],
    );
  } else {
    await preparePdfQuoteCopy(
      tx,
      origin,
      item.sourceId,
      target,
      sourceId,
      item.id,
    );
    await tx.query(
      `INSERT INTO library_items(id,project_id,source_id,kind,content,notes,created_by,version,created_at,updated_at,pdf_page_number,pdf_typed_page_number)
      SELECT $1,$2,$3,kind,content,notes,$4,1,$5,$5,pdf_page_number,pdf_typed_page_number FROM library_items WHERE project_id=$6 AND id=$7`,
      [targetId, target, sourceId, actor.userId, now, origin, item.id],
    );
    await copyItemEvidence(
      tx,
      origin,
      item.sourceId,
      item.id,
      target,
      sourceId,
      targetId,
      actor.userId,
      now,
      captures,
    );
  }
  await addTopics(tx, item.legacy, target, targetId, original.topics, now);
}

/** Shared by all import variants, after copying the exact locked original. */
async function recordImportProvenance(
  tx: Session,
  actor: AuthenticatedActor,
  target: string,
  origin: string,
  name: string,
  item: ItemRow,
  targetId: string,
  now: string,
  operationId: string,
) {
  const original = (await readLibraryItemRow(tx, origin, item.id)).item;
  const {
    rows: [names],
  } = await tx.query<{
    importer: string | null;
    logger: string | null;
  }>(
    `SELECT NULLIF(btrim(importer.display_name), '') AS importer,
      NULLIF(btrim(logger.display_name), '') AS logger
      FROM users importer LEFT JOIN users logger ON logger.id=$2
      WHERE importer.id=$1`,
    [actor.userId, original.createdBy],
  );
  await tx.query(
    `INSERT INTO library_import_provenance(
      project_id,origin_project_id,origin_project_name,origin_item_id,origin_version,target_item_id,
      imported_by,imported_at,operation_id,importer_display_name,original_logger_display_name,original_logged_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
      ON CONFLICT(project_id,origin_project_id,origin_item_id,origin_version) DO UPDATE SET
      origin_project_name=excluded.origin_project_name,target_item_id=excluded.target_item_id,imported_by=excluded.imported_by,
      imported_at=excluded.imported_at,operation_id=excluded.operation_id,
      importer_display_name=excluded.importer_display_name,
      original_logger_display_name=excluded.original_logger_display_name,original_logged_at=excluded.original_logged_at`,
    [
      target,
      origin,
      name,
      item.id,
      item.version,
      targetId,
      actor.userId,
      now,
      operationId,
      names?.importer ?? null,
      names?.logger ?? null,
      names?.logger ? original.createdAt : null,
    ],
  );
}

async function copySelectedRecord(
  tx: Session,
  actor: AuthenticatedActor,
  origin: string,
  target: string,
  name: string,
  operationId: string,
  now: string,
  item: ItemRow,
  attached: Map<string, string>,
  readClip: (projectId: string, id: string) => Promise<ClipCandidate>,
  scanKeywords: KeywordScan,
  captures: CaptureCopyBudget,
): Promise<string> {
  let sourceId = attached.get(JSON.stringify([origin, item.sourceId]));
  if (!sourceId) {
    sourceId = await attachSource(
      tx,
      origin,
      target,
      item.sourceId,
      actor.userId,
      now,
      item.legacy,
      scanKeywords,
      captures,
    );
    attached.set(JSON.stringify([origin, item.sourceId]), sourceId);
  }
  const targetId = randomUUID();
  await copyRecord(
    tx,
    origin,
    target,
    item,
    targetId,
    sourceId,
    actor,
    now,
    readClip,
    captures,
  );
  await recordImportProvenance(
    tx,
    actor,
    target,
    origin,
    name,
    item,
    targetId,
    now,
    operationId,
  );
  return targetId;
}

/** Caller owns the connection-affine transaction and both membership locks. */
export async function importLibraryRecords(
  tx: Session,
  actor: AuthenticatedActor,
  targetProjectId: string,
  input: LibraryImportRequest,
  now: string,
  authorizeLocked: (projectId: string) => Promise<void>,
  readClip: (projectId: string, id: string) => Promise<ClipCandidate>,
  scanKeywords: KeywordScan,
  chargeWrites?: (records: number) => void,
): Promise<LibraryImportReceipt> {
  const request = LibraryImportRequestSchema.parse(input);
  const target = targetProjectId.toLowerCase();
  const origin = request.originProjectId.toLowerCase();
  const operationId = request.operationId.toLowerCase();
  const canonical = canonicalImportSelection(request.items);
  if (origin === target)
    throw new CatalogInvalidRequestError("Choose a different origin project.");
  if (!canonical.ok)
    throw new CatalogInvalidRequestError("Choose one version per item.");
  for (const id of [origin, target].sort()) await authorizeLocked(id);
  // Serialize imports and ordinary source identity changes in project order.
  for (const id of [origin, target].sort()) await lockSourceIdentity(tx, id);
  const fingerprint = createHash("sha256")
    .update(JSON.stringify({ origin, items: canonical.items }))
    .digest("hex");
  const replay = (
    await tx.query<Row>(
      "SELECT request_fingerprint,receipt FROM library_import_receipts WHERE project_id=$1 AND operation_id=$2",
      [target, operationId],
    )
  ).rows[0];
  if (replay) {
    if (replay.request_fingerprint !== fingerprint)
      throw new CatalogIdempotencyConflictError(
        "This import operation already belongs to a different selection.",
      );
    return LibraryImportReceiptSchema.parse(replay.receipt);
  }
  chargeWrites?.(canonical.items.length);
  const captures: CaptureCopyBudget = {
    remaining: maxCaptureRowsPerImport,
    chargeWrites,
  };
  const name = (
    await tx.query<{ name: string }>(
      "SELECT name FROM projects WHERE id=$1 FOR SHARE",
      [origin],
    )
  ).rows[0]?.name;
  if (!name) throw new CatalogNotFoundError("Origin project not found.");
  const receipt: LibraryImportReceipt = {
    operationId,
    originProjectId: origin,
    originProjectName: name,
    importedBy: actor.userId,
    importedAt: now,
    imported: 0,
    skipped: 0,
    items: [],
  };
  const attached = new Map<string, string>();
  for (const selection of canonical.items) {
    const previous = (
      await tx.query<{ target_item_id: string }>(
        `SELECT target_item_id FROM library_import_provenance
      WHERE project_id=$1 AND origin_project_id=$2 AND origin_item_id=$3 AND origin_version=$4`,
        [target, origin, selection.itemId, selection.version],
      )
    ).rows[0];
    if (previous) {
      const live = await lockItem(tx, target, previous.target_item_id);
      if (live) {
        receipt.skipped++;
        receipt.items.push({
          originItemId: selection.itemId,
          originVersion: selection.version,
          targetItemId: live.id,
          targetVersion: live.version,
          status: "skipped",
        });
        continue;
      }
    }
    const item = await lockItem(tx, origin, selection.itemId);
    if (!item) throw new CatalogNotFoundError("Library item not found.");
    if (item.version !== selection.version)
      throw new CatalogConflictError(
        "A selected Library item has changed; reload it before importing.",
      );
    const targetId = await copySelectedRecord(
      tx,
      actor,
      origin,
      target,
      name,
      operationId,
      now,
      item,
      attached,
      readClip,
      scanKeywords,
      captures,
    );
    receipt.imported++;
    receipt.items.push({
      originItemId: item.id,
      originVersion: item.version,
      targetItemId: targetId,
      targetVersion: 1,
      status: "imported",
    });
  }
  const validated = LibraryImportReceiptSchema.parse(receipt);
  await tx.query(
    "INSERT INTO library_import_receipts(project_id,operation_id,request_fingerprint,receipt) VALUES($1,$2,$3,$4)",
    [target, operationId, fingerprint, JSON.stringify(validated)],
  );
  return validated;
}

/** All selected origins and the destination share one transaction and budget. */
export async function importDialogRecords(
  tx: Session,
  actor: AuthenticatedActor,
  targetProjectId: string,
  input: DialogImportRequest,
  now: string,
  authorizeLocked: (projectId: string) => Promise<void>,
  readClip: (projectId: string, id: string) => Promise<ClipCandidate>,
  scanKeywords: KeywordScan,
  chargeWrites?: (records: number) => void,
): Promise<DialogImportReceipt> {
  const request = DialogImportRequestSchema.parse(input);
  const target = targetProjectId.toLowerCase();
  const operationId = request.operationId.toLowerCase();
  const canonical = canonicalDialogSelection(request.items);
  if (!canonical.ok)
    throw new CatalogInvalidRequestError("Choose one version per item.");
  const origins = [
    ...new Set(canonical.items.map((item) => item.originProjectId)),
  ];
  if (origins.includes(target))
    throw new CatalogInvalidRequestError("Choose a different origin project.");
  const projects = [...origins, target].sort();
  for (const id of projects) await authorizeLocked(id);
  for (const id of projects) await lockSourceIdentity(tx, id);
  // The membership locks alone do not prevent archiving a project. Hold
  // its state stable for the decision and any copies, including a replay.
  const names = new Map<string, string>();
  for (const id of projects) {
    const project = (
      await tx.query<{ name: string; state: string }>(
        "SELECT name,state FROM projects WHERE id=$1 FOR SHARE",
        [id],
      )
    ).rows[0];
    if (!project || project.state !== "active")
      throw new CatalogProjectArchivedError();
    names.set(id, project.name);
  }

  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        kind: "dialog",
        target,
        actor: actor.userId.toLowerCase(),
        items: canonical.items,
      }),
    )
    .digest("hex");
  const replay = (
    await tx.query<Row>(
      "SELECT request_fingerprint,receipt FROM library_import_receipts WHERE project_id=$1 AND operation_id=$2",
      [target, operationId],
    )
  ).rows[0];
  if (replay) {
    if (replay.request_fingerprint !== fingerprint)
      throw new CatalogIdempotencyConflictError(
        "This import operation already belongs to a different selection.",
      );
    return DialogImportReceiptSchema.parse(replay.receipt);
  }

  chargeWrites?.(canonical.items.length);
  const captures: CaptureCopyBudget = {
    remaining: maxCaptureRowsPerImport,
    chargeWrites,
  };
  const attached = new Map<string, string>();
  const receipt: DialogImportReceipt = {
    kind: "dialog",
    operationId,
    targetProjectId: target,
    importedBy: actor.userId,
    importedAt: now,
    imported: 0,
    already: 0,
    deleted: 0,
    unavailable: 0,
    changed: 0,
    items: [],
  };
  for (const selection of canonical.items) {
    const origin = selection.originProjectId;
    const identity = {
      originProjectId: origin,
      originItemId: selection.itemId,
      requestedVersion: selection.version,
    };
    const item = await lockItem(tx, origin, selection.itemId);
    if (!item) {
      receipt.deleted++;
      receipt.items.push({ ...identity, status: "deleted" });
      continue;
    }
    // The physical item lock protects its version and deletion. Hide changes
    // take the same project identity lock; source edits take its row lock.
    const visibility = (
      await tx.query<{ hidden: boolean; source_hidden: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM library_item_hides WHERE project_id=$1 AND item_id=$2) AS hidden,
          hidden_at IS NOT NULL AS source_hidden
          FROM library_sources WHERE project_id=$1 AND id=$3 FOR SHARE`,
        [origin, item.id, item.sourceId],
      )
    ).rows[0];
    if (!visibility)
      throw new CatalogNotFoundError("Library source not found.");
    if (visibility.hidden || visibility.source_hidden) {
      receipt.unavailable++;
      receipt.items.push({ ...identity, status: "unavailable" });
      continue;
    }
    if (selection.version > item.version)
      throw new CatalogConflictError(
        "A selected Library item has an invalid future version.",
      );
    const previous = (
      await tx.query<{ target_item_id: string }>(
        `SELECT target_item_id FROM library_import_provenance
          WHERE project_id=$1 AND origin_project_id=$2 AND origin_item_id=$3 AND origin_version=$4`,
        [target, origin, item.id, item.version],
      )
    ).rows[0];
    const live =
      previous && (await lockItem(tx, target, previous.target_item_id));
    if (live) {
      receipt.already++;
      receipt.items.push({
        ...identity,
        originVersion: item.version,
        targetItemId: live.id,
        targetVersion: live.version,
        status: "already",
      });
      continue;
    }
    const targetItemId = await copySelectedRecord(
      tx,
      actor,
      origin,
      target,
      names.get(origin)!,
      operationId,
      now,
      item,
      attached,
      readClip,
      scanKeywords,
      captures,
    );
    receipt.imported++;
    if (item.version !== selection.version) receipt.changed++;
    receipt.items.push({
      ...identity,
      originVersion: item.version,
      targetItemId,
      targetVersion: 1,
      status: "imported",
    });
  }
  const validated = DialogImportReceiptSchema.parse(receipt);
  await tx.query(
    "INSERT INTO library_import_receipts(project_id,operation_id,request_fingerprint,receipt) VALUES($1,$2,$3,$4)",
    [target, operationId, fingerprint, JSON.stringify(validated)],
  );
  return validated;
}

/** An absent receipt is not proof of rollback; it may be in flight. The
 * caller supplies an authorization check within one read-only snapshot. */
export async function readDialogImportStatus(
  tx: Session,
  actor: AuthenticatedActor,
  targetProjectId: string,
  operationId: string,
  authorize: (projectId: string) => Promise<void>,
): Promise<DialogImportStatus> {
  const target = targetProjectId.toLowerCase();
  await authorize(target);
  const row = (
    await tx.query<Row>(
      "SELECT receipt FROM library_import_receipts WHERE project_id=$1 AND operation_id=$2",
      [target, operationId],
    )
  ).rows[0];
  // Do not reveal other actors' operations, including old untagged receipts.
  const result = DialogImportReceiptSchema.safeParse(row?.receipt);
  if (
    !result.success ||
    result.data.importedBy.toLowerCase() !== actor.userId.toLowerCase()
  )
    return { status: "unknown" };
  const receipt = result.data;
  if (
    receipt.targetProjectId !== target ||
    receipt.operationId !== operationId.toLowerCase()
  )
    throw new CatalogConflictError("Import receipt identity is inconsistent.");
  for (const origin of [
    ...new Set(receipt.items.map((item) => item.originProjectId)),
  ].sort())
    await authorize(origin);
  return { status: "committed", receipt };
}
