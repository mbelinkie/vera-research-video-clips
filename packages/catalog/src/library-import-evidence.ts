import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { PdfQuoteRequestSchema } from "@research-video/contracts";
import type { SqlDatabase } from "@research-video/db-cloud";
import { CatalogConflictError } from "./catalog-errors.ts";
import {
  publishPdfQuoteRevision,
  readPdfDocumentRow,
} from "./library-pdf-assets.ts";

type Session = Pick<SqlDatabase, "query">;

export type CaptureCopyBudget = {
  remaining: number;
  chargeWrites: ((records: number) => void) | undefined;
};

// Compare content identities, not mutable citation metadata or storage-owner
// IDs. Existing source evidence is never overwritten. All queries are scoped
// to the two already-authorized, locked projects.
export async function sourceEvidenceMatches(
  tx: Session,
  origin: string,
  originId: string,
  target: string,
  targetId: string,
) {
  const signature = async (project: string, source: string) => {
    const { rows } = await tx.query<{ evidence: unknown }>(
      `SELECT jsonb_build_object(
        'localOriginal', (SELECT details->'localFile' FROM library_sources WHERE project_id=$1 AND id=$2),
        'audio', (SELECT jsonb_build_array(playback_sha256,byte_size,mime_type,speech_transcript,CASE WHEN speech_state='no_speech' THEN speech_identity END) FROM library_audio_assets WHERE project_id=$1 AND source_id=$2),
        'localDerivatives', (SELECT jsonb_agg(jsonb_build_array(role,sha256,byte_size) ORDER BY role) FROM library_local_file_assets WHERE project_id=$1 AND source_id=$2),
        'localTranscript', (SELECT transcript FROM library_local_video_transcripts WHERE project_id=$1 AND source_id=$2),
        'pdf', (SELECT jsonb_build_array(sha256,page_count,byte_size) FROM library_pdf_documents WHERE project_id=$1 AND source_id=$2),
        'pictures', (SELECT jsonb_agg(jsonb_build_array(role,revision_id,sha256,byte_size,mime_type,width,height) ORDER BY role) FROM library_reference_pictures WHERE project_id=$1 AND source_id=$2),
        'captures', (SELECT jsonb_agg(jsonb_build_array(role,sha256,byte_size,width,height,normalized_rectangles,pixel_rectangles) ORDER BY role,sha256,normalized_rectangles,pixel_rectangles) FROM extension_capture_assets WHERE project_id=$1 AND source_id=$2 AND item_id IS NULL)
      ) AS evidence`,
      [project, source],
    );
    return rows[0]?.evidence;
  };
  if (
    !isDeepStrictEqual(
      await signature(origin, originId),
      await signature(target, targetId),
    )
  )
    return false;
  const { rows } = await tx.query<{ conflict: boolean }>(
    `SELECT EXISTS(
      SELECT 1 FROM library_pdf_pages a JOIN library_pdf_pages b ON b.project_id=$3 AND b.source_id=$4 AND a.page_number=b.page_number
      WHERE a.project_id=$1 AND a.source_id=$2 AND (a.sha256<>b.sha256 OR a.byte_size<>b.byte_size)
    ) AS conflict`,
    [origin, originId, target, targetId],
  );
  return !rows[0]?.conflict;
}

export async function copySourceEvidence(
  tx: Session,
  origin: string,
  originId: string,
  target: string,
  targetId: string,
  actorId: string,
  captures: CaptureCopyBudget,
) {
  const args = [target, targetId, origin, originId];
  // Copy completed evidence, not another project's transient recognition lease
  // or failure. Empty verified recognition is a result just like words.
  await tx.query(
    `INSERT INTO library_audio_assets(project_id,source_id,object_version_id,playback_sha256,byte_size,mime_type,manifest,waveform_detail,speech_transcript,speech_state,speech_identity,published_project_id,published_owner_id)
    SELECT $1,$2,object_version_id,playback_sha256,byte_size,mime_type,manifest,waveform_detail,speech_transcript,
      CASE WHEN speech_state='no_speech' THEN 'no_speech' ELSE 'pending' END,
      CASE WHEN speech_state='no_speech' THEN speech_identity END,
      coalesce(published_project_id,project_id),coalesce(published_owner_id,source_id)
    FROM library_audio_assets WHERE project_id=$3 AND source_id=$4`,
    args,
  );
  await tx.query(
    `INSERT INTO library_local_file_assets(project_id,source_id,role,sha256,object_version_id,byte_size,published_project_id,published_owner_id)
    SELECT $1,$2,role,sha256,object_version_id,byte_size,coalesce(published_project_id,project_id),coalesce(published_owner_id,source_id)
    FROM library_local_file_assets WHERE project_id=$3 AND source_id=$4`,
    args,
  );
  await tx.query(
    `INSERT INTO library_local_video_transcripts(project_id,source_id,transcript)
    SELECT $1,$2,transcript FROM library_local_video_transcripts WHERE project_id=$3 AND source_id=$4`,
    args,
  );
  await tx.query(
    `INSERT INTO library_pdf_documents(project_id,source_id,page_count,object_key,object_version_id,sha256,byte_size,published_project_id,published_owner_id)
    SELECT $1,$2,page_count,object_key,object_version_id,sha256,byte_size,coalesce(published_project_id,project_id),coalesce(published_owner_id,source_id)
    FROM library_pdf_documents WHERE project_id=$3 AND source_id=$4`,
    args,
  );
  await copyReferencePictures(tx, origin, originId, target, targetId, "source");
  await copyExtensionCaptures(
    tx,
    origin,
    originId,
    target,
    targetId,
    null,
    null,
    actorId,
    captures,
  );
}

async function copyReferencePictures(
  tx: Session,
  origin: string,
  originId: string,
  target: string,
  targetId: string,
  kind: "source" | "quote",
) {
  await tx.query(
    `INSERT INTO library_reference_pictures(project_id,owner_kind,owner_id,source_id,item_id,role,revision_id,object_key,object_version_id,sha256,byte_size,mime_type,width,height,published_project_id,published_owner_id)
    SELECT $1,owner_kind,$2,CASE WHEN owner_kind='source' THEN $2::uuid END,CASE WHEN owner_kind='quote' THEN $2::uuid END,role,revision_id,object_key,object_version_id,sha256,byte_size,mime_type,width,height,coalesce(published_project_id,project_id),coalesce(published_owner_id,owner_id)
    FROM library_reference_pictures WHERE project_id=$3 AND owner_id=$4 AND owner_kind=$5`,
    [target, targetId, origin, originId, kind],
  );
}

async function copyExtensionCaptures(
  tx: Session,
  origin: string,
  originSource: string,
  target: string,
  targetSource: string,
  originItem: string | null,
  targetItem: string | null,
  actorId: string,
  budget: CaptureCopyBudget,
) {
  // Start with assets so old receipts without pictures do not add copy work.
  // Copy exactly these roles, even if a repair adds an asset concurrently.
  const { rows } = await tx.query<{ capture_id: string; role: string }>(
    `SELECT a.capture_id,a.role FROM extension_capture_assets a
      JOIN extension_captures c USING (project_id,capture_id)
      WHERE a.project_id=$1 AND a.source_id=$2 AND a.item_id IS NOT DISTINCT FROM $3::uuid
      LIMIT $4 FOR SHARE OF c,a`,
    [origin, originSource, originItem, budget.remaining + 1],
  );
  const rolesByCapture = new Map<string, string[]>();
  for (const { capture_id, role } of rows) {
    const roles = rolesByCapture.get(capture_id) ?? [];
    roles.push(role);
    rolesByCapture.set(capture_id, roles);
  }
  const records = rows.length + rolesByCapture.size;
  if (records > budget.remaining)
    throw new CatalogConflictError(
      "This Library copy includes too many saved pictures.",
    );
  if (records > 0) budget.chargeWrites?.(records);
  budget.remaining -= records;
  // Copies keep the time they were captured, because the newest page picture is
  // the one shown for an article.
  for (const [captureId, roles] of rolesByCapture) {
    const capture = randomUUID();
    await tx.query(
      `INSERT INTO extension_captures(project_id,capture_id,actor_id,kind,request_fingerprint,source_id,item_id,page_url,created_at,page_note)
      SELECT $1,$2,$3,kind,request_fingerprint,$4,$5,page_url,created_at,page_note FROM extension_captures WHERE project_id=$6 AND capture_id=$7`,
      [target, capture, actorId, targetSource, targetItem, origin, captureId],
    );
    await tx.query(
      `INSERT INTO extension_capture_assets(project_id,capture_id,role,source_id,item_id,revision_id,object_key,object_version_id,sha256,byte_size,mime_type,width,height,normalized_rectangles,pixel_rectangles,provenance,published_project_id,published_owner_id)
      SELECT $1,$2,role,$3,$4,gen_random_uuid(),object_key,object_version_id,sha256,byte_size,mime_type,width,height,normalized_rectangles,pixel_rectangles,provenance,coalesce(published_project_id,project_id),coalesce(published_owner_id,capture_id)
      FROM extension_capture_assets WHERE project_id=$5 AND capture_id=$6 AND role=ANY($7::text[])`,
      [target, capture, targetSource, targetItem, origin, captureId, roles],
    );
  }
}

export async function preparePdfQuoteCopy(
  tx: Session,
  origin: string,
  originSource: string,
  target: string,
  targetSource: string,
  itemId: string,
) {
  const { rows } = await tx.query<{ pdf_page_number: number | null }>(
    `SELECT coalesce(i.pdf_page_number,i.pdf_typed_page_number,
      CASE WHEN a.provenance->>'kind'='pdf_page_crop' THEN (a.provenance #>> '{pdfPage,page}')::integer END) AS pdf_page_number
      FROM library_items i LEFT JOIN library_still_assets a
      ON a.project_id=i.project_id AND a.item_id=i.id AND a.role='original'
      WHERE i.project_id=$1 AND i.id=$2`,
    [origin, itemId],
  );
  const page = rows[0]?.pdf_page_number;
  if (page == null) return;
  await readPdfDocumentRow(tx, target, targetSource, true);
  const args = [target, targetSource, origin, originSource, page];
  await tx.query(
    `INSERT INTO library_pdf_pages(project_id,source_id,page_number,object_key,object_version_id,sha256,byte_size,published_project_id,published_owner_id)
    SELECT $1,$2,page_number,object_key,object_version_id,sha256,byte_size,coalesce(published_project_id,project_id),coalesce(published_owner_id,source_id)
    FROM library_pdf_pages WHERE project_id=$3 AND source_id=$4 AND page_number=$5
    ON CONFLICT(project_id,source_id,page_number) DO NOTHING`,
    args,
  );
  const matched = await tx.query(
    `SELECT 1 FROM library_pdf_pages a JOIN library_pdf_pages b
      ON b.project_id=$1 AND b.source_id=$2 AND b.page_number=a.page_number
      WHERE a.project_id=$3 AND a.source_id=$4 AND a.page_number=$5
        AND a.sha256=b.sha256 AND a.byte_size=b.byte_size`,
    args,
  );
  if (!matched.rows.length)
    throw new CatalogConflictError(
      "The matching PDF page has different retained evidence.",
    );
  // Existing pages may keep their own physical version of the same digest.
  // Qualify the target representation against those exact target pointers.
  await tx.query(
    `INSERT INTO library_pdf_page_representations(project_id,source_id,page_number,capture_id,raster_artifact_id,pdf_artifact_id,document_version_id,picture_version_id,document_sha256,picture_sha256,geometry,profile)
    SELECT $1,$2,a.page_number,gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),d.object_version_id,p.object_version_id,d.sha256,p.sha256,a.geometry,a.profile
    FROM library_pdf_page_representations a
    JOIN library_pdf_documents d ON d.project_id=$1 AND d.source_id=$2 AND d.sha256=a.document_sha256
    JOIN library_pdf_pages p ON p.project_id=$1 AND p.source_id=$2 AND p.page_number=a.page_number AND p.sha256=a.picture_sha256
    WHERE a.project_id=$3 AND a.source_id=$4 AND a.page_number=$5
    ON CONFLICT(project_id,source_id,page_number) DO NOTHING`,
    args,
  );
}

export async function copyItemEvidence(
  tx: Session,
  origin: string,
  originSource: string,
  originItem: string,
  target: string,
  targetSource: string,
  targetItem: string,
  actorId: string,
  now: string,
  captures: CaptureCopyBudget,
) {
  await tx.query(
    `INSERT INTO library_still_assets(project_id,item_id,role,object_key,object_version_id,sha256,byte_size,mime_type,width,height,provenance,published_project_id,published_owner_id)
    SELECT $1,$2,role,object_key,object_version_id,sha256,byte_size,mime_type,width,height,provenance,coalesce(published_project_id,project_id),coalesce(published_owner_id,item_id)
    FROM library_still_assets WHERE project_id=$3 AND item_id=$4`,
    [target, targetItem, origin, originItem],
  );
  await copyReferencePictures(
    tx,
    origin,
    originItem,
    target,
    targetItem,
    "quote",
  );
  await copyExtensionCaptures(
    tx,
    origin,
    originSource,
    target,
    targetSource,
    originItem,
    targetItem,
    actorId,
    captures,
  );
  const { rows } = await tx.query<{ content: unknown; notes: string }>(
    `SELECT i.content,i.notes FROM library_pdf_quote_revisions r
     JOIN library_items i ON i.project_id=r.project_id AND i.id=r.quote_id
     WHERE r.project_id=$1 AND r.quote_id=$2`,
    [origin, originItem],
  );
  if (rows[0]) {
    const doc = await readPdfDocumentRow(tx, target, targetSource);
    const quote = PdfQuoteRequestSchema.parse({
      idempotencyKey: randomUUID(),
      documentSha256: doc.sha256,
      content: rows[0].content,
      notes: rows[0].notes,
    });
    await publishPdfQuoteRevision(
      tx,
      target,
      targetSource,
      targetItem,
      quote,
      doc,
      now,
    );
    const result = await tx.query(
      "SELECT 1 FROM library_pdf_quote_revisions WHERE project_id=$1 AND quote_id=$2",
      [target, targetItem],
    );
    if (!result.rows.length)
      throw new CatalogConflictError(
        "The retained PDF quote representation could not be copied.",
      );
  }
  await copySavedPageQuote(
    tx,
    origin,
    originItem,
    target,
    targetSource,
    targetItem,
    actorId,
  );
}

async function copySavedPageQuote(
  tx: Session,
  origin: string,
  originItem: string,
  target: string,
  targetSource: string,
  targetItem: string,
  actorId: string,
) {
  const { rows } = await tx.query<{
    saved_page_id: string;
    published_project_id: string | null;
    published_owner_id: string | null;
    word_start: number;
    word_end: number;
  }>(
    `SELECT p.saved_page_id,p.published_project_id,p.published_owner_id,q.word_start,q.word_end
     FROM library_saved_page_quotes q JOIN library_saved_pages p ON p.project_id=q.project_id AND p.saved_page_id=q.saved_page_id
     WHERE q.project_id=$1 AND q.item_id=$2 FOR SHARE OF p,q`,
    [origin, originItem],
  );
  const page = rows[0];
  if (!page) return;
  // One copy per target source. The target may since have given an earlier
  // copy's article another address, so this quote's article is a different one;
  // that must not refuse the whole request.
  const existing = await tx.query<{ saved_page_id: string }>(
    `SELECT saved_page_id FROM library_saved_pages WHERE project_id=$1 AND source_id=$2 AND coalesce(published_project_id,project_id)=$3 AND coalesce(published_owner_id,saved_page_id)=$4
     ORDER BY saved_page_id LIMIT 1`,
    [
      target,
      targetSource,
      page.published_project_id ?? origin,
      page.published_owner_id ?? page.saved_page_id,
    ],
  );
  let id = existing.rows[0]?.saved_page_id;
  if (!id) {
    id = randomUUID();
    await tx.query(
      `INSERT INTO library_saved_pages(project_id,saved_page_id,source_id,capture_id,contract_version,content_sha256,viewport_width,document_height,scale,raster_width,raster_height,strip_count,word_count,warnings,object_key,object_version_id,sha256,byte_size,saved_by,saved_at,published_project_id,published_owner_id)
      SELECT $1,$2,$3,$4,contract_version,content_sha256,viewport_width,document_height,scale,raster_width,raster_height,strip_count,word_count,warnings,object_key,object_version_id,sha256,byte_size,$5,saved_at,coalesce(published_project_id,project_id),coalesce(published_owner_id,saved_page_id)
      FROM library_saved_pages WHERE project_id=$6 AND saved_page_id=$7`,
      [
        target,
        id,
        targetSource,
        randomUUID(),
        actorId,
        origin,
        page.saved_page_id,
      ],
    );
    await tx.query(
      `INSERT INTO library_saved_page_strips(project_id,saved_page_id,strip_index,top,width,height,mime_type,object_key,object_version_id,sha256,byte_size,published_project_id,published_owner_id)
      SELECT $1,$2,strip_index,top,width,height,mime_type,object_key,object_version_id,sha256,byte_size,coalesce(published_project_id,project_id),coalesce(published_owner_id,saved_page_id)
      FROM library_saved_page_strips WHERE project_id=$3 AND saved_page_id=$4`,
      [target, id, origin, page.saved_page_id],
    );
  }
  await tx.query(
    "INSERT INTO library_saved_page_quotes(project_id,item_id,saved_page_id,word_start,word_end) VALUES($1,$2,$3,$4,$5)",
    [target, targetItem, id, page.word_start, page.word_end],
  );
}
