import { createHash, randomUUID } from "node:crypto";
import {
  canonicalImportSelection,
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
} from "./catalog-errors.ts";
import { findArticle, lockSourceIdentity } from "./library-web-source.ts";
import { addTopics } from "./topics.ts";
import { readLibraryItemRow } from "./library-queries.ts";
import {
  CatalogIdempotencyConflictError,
  CatalogInvalidRequestError,
} from "./index.ts";

type Session = Pick<SqlDatabase, "query">;
type Row = Record<string, unknown>;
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

// Phase 3 replaces these fail-closed checks with the approved immutable
// publication-copy adapters in this same transaction. Do not create a record
// whose retained evidence would silently disappear.
async function sourceHasPinnedEvidence(
  tx: Session,
  projectId: string,
  sourceId: string,
) {
  const { rows } = await tx.query<{ present: boolean }>(
    `SELECT (
    EXISTS(SELECT 1 FROM library_audio_assets WHERE project_id=$1 AND source_id=$2)
    OR EXISTS(SELECT 1 FROM library_local_file_assets WHERE project_id=$1 AND source_id=$2)
    OR EXISTS(SELECT 1 FROM library_local_video_transcripts WHERE project_id=$1 AND source_id=$2)
    OR EXISTS(SELECT 1 FROM library_pdf_documents WHERE project_id=$1 AND source_id=$2)
    OR EXISTS(SELECT 1 FROM library_reference_pictures WHERE project_id=$1 AND source_id=$2)
    OR EXISTS(SELECT 1 FROM extension_capture_assets WHERE project_id=$1 AND source_id=$2 AND item_id IS NULL)
  ) AS present`,
    [projectId, sourceId],
  );
  return rows[0]?.present === true;
}
async function requireRecordOnlyItem(
  tx: Session,
  projectId: string,
  itemId: string,
) {
  const { rows } = await tx.query<{ present: boolean }>(
    `SELECT (
    EXISTS(SELECT 1 FROM library_still_assets WHERE project_id=$1 AND item_id=$2)
    OR EXISTS(SELECT 1 FROM library_reference_pictures WHERE project_id=$1 AND item_id=$2)
    OR EXISTS(SELECT 1 FROM extension_capture_assets WHERE project_id=$1 AND item_id=$2)
    OR EXISTS(SELECT 1 FROM library_saved_page_quotes WHERE project_id=$1 AND item_id=$2)
    OR EXISTS(SELECT 1 FROM library_items WHERE project_id=$1 AND id=$2 AND pdf_page_number IS NOT NULL)
  ) AS present`,
    [projectId, itemId],
  );
  if (rows[0]?.present)
    throw new CatalogConflictError(
      "Import of retained item evidence is not yet available.",
    );
}

async function attachSource(
  tx: Session,
  origin: string,
  target: string,
  sourceId: string,
  actorId: string,
  now: string,
  legacy: boolean,
): Promise<string> {
  const source = (
    await tx.query<Row>(
      "SELECT * FROM library_sources WHERE project_id=$1 AND id=$2 FOR SHARE",
      [origin, sourceId],
    )
  ).rows[0];
  if (!source) throw new CatalogNotFoundError("Library source not found.");
  if (await sourceHasPinnedEvidence(tx, origin, sourceId))
    throw new CatalogConflictError(
      "Import of retained source evidence is not yet available.",
    );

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
    // A record-only source can be reused if its citation and details match and
    // neither source has retained evidence. Evidence-bearing reuse is phase 3.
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
      if (!(await sourceHasPinnedEvidence(tx, target, match.id))) {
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
  if (targetId && (await sourceHasPinnedEvidence(tx, target, targetId)))
    throw new CatalogConflictError(
      "The matching source has different retained evidence.",
    );

  if (!targetId) {
    targetId = video || source.kind === "youtube" ? sourceId : randomUUID();
    await tx.query(
      `INSERT INTO library_sources
      (project_id,id,kind,legacy_video_id,source_identity,bibliography,details,
       created_at,recent_sort_at,added_by,web_url_raw,web_url_canonical,web_url_sha256)
      SELECT $1,$2,kind,$3,source_identity,bibliography,details,$4,$4,$5,
             web_url_raw,web_url_canonical,web_url_sha256
      FROM library_sources WHERE project_id=$6 AND id=$7`,
      [target, targetId, video ?? null, now, actorId, origin, sourceId],
    );
  }
  if (video) {
    if (targetId !== video)
      throw new CatalogConflictError(
        "Video source identity conflicts with the target attachment.",
      );
    const { rows } = await tx.query<{ present: boolean }>(
      `SELECT (
      EXISTS(SELECT 1 FROM project_videos WHERE project_id=$1 AND video_id=$3 AND active_transcript_version_id IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM project_videos WHERE project_id=$2 AND video_id=$3 AND active_transcript_version_id IS NOT NULL)
    ) AS present`,
      [origin, target, video],
    );
    if (rows[0]?.present)
      throw new CatalogConflictError(
        "Import of retained transcripts is not yet available.",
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
  }
  return targetId;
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
    await requireRecordOnlyItem(tx, origin, item.id);
    await tx.query(
      `INSERT INTO library_items(id,project_id,source_id,kind,content,notes,created_by,version,created_at,updated_at)
      SELECT $1,$2,$3,kind,content,notes,$4,1,$5,$5 FROM library_items WHERE project_id=$6 AND id=$7`,
      [targetId, target, sourceId, actor.userId, now, origin, item.id],
    );
  }
  await addTopics(tx, item.legacy, target, targetId, original.topics, now);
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
    let sourceId = attached.get(item.sourceId);
    if (!sourceId) {
      sourceId = await attachSource(
        tx,
        origin,
        target,
        item.sourceId,
        actor.userId,
        now,
        item.legacy,
      );
      attached.set(item.sourceId, sourceId);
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
    );
    await tx.query(
      `INSERT INTO library_import_provenance(project_id,origin_project_id,origin_project_name,origin_item_id,origin_version,target_item_id,imported_by,imported_at,operation_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT(project_id,origin_project_id,origin_item_id,origin_version) DO UPDATE SET
      origin_project_name=excluded.origin_project_name,target_item_id=excluded.target_item_id,imported_by=excluded.imported_by,
      imported_at=excluded.imported_at,operation_id=excluded.operation_id`,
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
      ],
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
