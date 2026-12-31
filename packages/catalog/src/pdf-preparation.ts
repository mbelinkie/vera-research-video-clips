import { randomUUID } from "node:crypto";
import {
  MaxPdfThumbnailBytes,
  MaxPdfThumbnailEdge,
  PdfPreparationActionSchema,
  PdfPreparationStatusSchema,
  type PdfPreparationAction,
  type PdfPreparationState,
} from "@research-video/contracts";
import type { SqlDatabase } from "@research-video/db-cloud";
import {
  CatalogConflictError,
  CatalogNotFoundError,
} from "./catalog-errors.ts";
import { pdfDigest, readPdfDocumentRow } from "./library-pdf-assets.ts";

type Session = Pick<SqlDatabase, "query">;
export type PdfPreparationResult = {
  hasText: boolean;
  label: string | null;
  thumbnail: Uint8Array | null;
};
type Claim = {
  projectId: string;
  sourceId: string;
  page: number;
  token: string;
  document: Awaited<ReturnType<typeof readPdfDocumentRow>>;
};

const LEASE_SECONDS = 60;
const MAX_ACTIVE_PAGES = 2;

export async function claimPdfPreparation(tx: Session): Promise<Claim | null> {
  // Serialize admission across processes, not rendering. An expired running
  // row is eligible again, but no second page of that document can run.
  await tx.query(
    "SELECT singleton FROM library_pdf_preparation_slot FOR UPDATE",
  );
  const active = await tx.query<{ count: number }>(
    `SELECT count(*)::integer AS count FROM library_pdf_preparation
     WHERE state='running' AND lease_until > clock_timestamp()`,
  );
  if (active.rows[0]!.count >= MAX_ACTIVE_PAGES) return null;
  const { rows } = await tx.query<{
    projectId: string;
    sourceId: string;
    page: number;
  }>(
    `SELECT q.project_id AS "projectId", q.source_id AS "sourceId", q.page_number AS page
     FROM library_pdf_preparation q
     JOIN projects p ON p.id=q.project_id AND p.state='active'
     JOIN library_pdf_documents d ON d.project_id=q.project_id AND d.source_id=q.source_id
     WHERE (q.state='running' AND q.lease_until <= clock_timestamp())
       OR (q.state='queued' AND NOT EXISTS (
         SELECT 1 FROM library_pdf_preparation r
         WHERE r.project_id=q.project_id AND r.source_id=q.source_id AND r.state='running'
       ))
     ORDER BY (SELECT r.updated_at FROM library_pdf_preparation r
       WHERE r.project_id=q.project_id AND r.source_id=q.source_id
       ORDER BY r.updated_at DESC LIMIT 1), q.project_id, q.source_id, q.page_number
     LIMIT 1 FOR UPDATE OF q SKIP LOCKED FOR SHARE OF p,d SKIP LOCKED`,
  );
  const next = rows[0];
  if (!next) return null;
  const token = randomUUID();
  const document = await readPdfDocumentRow(tx, next.projectId, next.sourceId);
  await tx.query(
    `UPDATE library_pdf_preparation SET state='running', claim_token=$4,
       lease_until=clock_timestamp()+($5::integer * interval '1 second'), updated_at=clock_timestamp()
     WHERE project_id=$1 AND source_id=$2 AND page_number=$3`,
    [next.projectId, next.sourceId, next.page, token, LEASE_SECONDS],
  );
  return { ...next, token, document };
}

// A delayed object fetch must not start expensive rendering on an obsolete
// lease. Reserve enough time for the worker's 15-second processing deadline.
export async function mayRenderPdfPreparation(tx: Session, claim: Claim) {
  const { rows } = await tx.query(
    `SELECT 1 FROM library_pdf_preparation q JOIN projects p ON p.id=q.project_id
     WHERE q.project_id=$1 AND q.source_id=$2 AND q.page_number=$3 AND q.claim_token=$4
       AND q.state='running' AND p.state='active' AND q.lease_until > clock_timestamp()+interval '16 seconds'
       AND q.document_sha256=$5 AND q.document_key=$6 AND q.document_version=$7`,
    [
      claim.projectId,
      claim.sourceId,
      claim.page,
      claim.token,
      claim.document.sha256,
      claim.document.key,
      claim.document.versionId,
    ],
  );
  return rows.length === 1;
}

function checkedThumbnail(bytes: Uint8Array) {
  const png = Buffer.from(bytes);
  if (
    png.length < 24 ||
    png.length > MaxPdfThumbnailBytes ||
    !png
      .subarray(0, 8)
      .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
    png.readUInt32BE(8) !== 13 ||
    png.toString("ascii", 12, 16) !== "IHDR" ||
    png.readUInt32BE(16) < 1 ||
    png.readUInt32BE(16) > MaxPdfThumbnailEdge ||
    png.readUInt32BE(20) < 1 ||
    png.readUInt32BE(20) > MaxPdfThumbnailEdge
  )
    throw new Error("Invalid prepared PDF thumbnail.");
  return png;
}

export async function finishPdfPreparation(
  tx: Session,
  claim: Claim,
  result: PdfPreparationResult | null,
) {
  // Lock current project and document before committing. Never adopt a result
  // rendered for a different asset, an expired lease or an inactive project.
  const { projectId, sourceId, page, token, document } = claim;
  const current = await tx.query(
    `SELECT 1 FROM projects p JOIN library_pdf_documents d ON d.project_id=p.id
     WHERE p.id=$1 AND d.source_id=$2 AND p.state='active' AND d.sha256=$3
       AND d.object_key=$4 AND d.object_version_id=$5 AND d.byte_size=$6
       AND d.page_count=$7
       AND d.published_project_id IS NOT DISTINCT FROM $8::uuid
       AND d.published_owner_id IS NOT DISTINCT FROM $9::uuid FOR SHARE OF p,d`,
    [
      projectId,
      sourceId,
      document.sha256,
      document.key,
      document.versionId,
      document.byteSize,
      document.pageCount,
      document.published_project_id ?? null,
      document.published_owner_id ?? null,
    ],
  );
  if (!current.rows.length) return false;
  let thumbnail: Buffer | null = null;
  if (result) {
    try {
      if (
        typeof result.hasText !== "boolean" ||
        (result.label !== null &&
          (typeof result.label !== "string" || result.label.length > 256)) ||
        (page === 1) !== (result.thumbnail !== null)
      )
        throw new Error("Invalid prepared PDF page.");
      if (result.thumbnail) thumbnail = checkedThumbnail(result.thumbnail);
    } catch {
      result = null;
    }
  }
  const state = result
    ? result.hasText
      ? "ready-text"
      : "ready-no-text"
    : "failed";
  const done = await tx.query(
    `UPDATE library_pdf_preparation SET state=$5, claim_token=NULL, lease_until=NULL,
       updated_at=clock_timestamp(), ready_at=CASE WHEN $5 IN ('ready-text','ready-no-text') THEN clock_timestamp() ELSE NULL END,
       printed_label=$6, thumbnail=$7, thumbnail_sha256=$8
     WHERE project_id=$1 AND source_id=$2 AND page_number=$3 AND claim_token=$4
       AND state='running' AND lease_until > clock_timestamp()
       AND document_sha256=$9 AND document_key=$10 AND document_version=$11 AND page_count=$12
     RETURNING page_number`,
    [
      projectId,
      sourceId,
      page,
      token,
      state,
      result?.label ?? null,
      thumbnail,
      thumbnail ? pdfDigest(thumbnail) : null,
      document.sha256,
      document.key,
      document.versionId,
      document.pageCount,
    ],
  );
  return done.rows.length === 1;
}

export async function readPdfPreparationStatus(
  tx: Session,
  projectId: string,
  sourceId: string,
) {
  const doc = await readPdfDocumentRow(tx, projectId, sourceId);
  const { rows } = await tx.query<{
    page: number;
    state: PdfPreparationState;
    label: string | null;
    queuedAt: string | Date;
    readyAt: string | Date | null;
    now: string | Date;
    active: boolean;
    thumbnailSha256: string | null;
  }>(
    `SELECT q.page_number AS page,q.state,q.printed_label AS label,
       q.queued_at AS "queuedAt", q.ready_at AS "readyAt", statement_timestamp() AS now,
       p.state='active' AS active,q.thumbnail_sha256 AS "thumbnailSha256"
     FROM library_pdf_preparation q JOIN projects p ON p.id=q.project_id
     WHERE q.project_id=$1 AND q.source_id=$2 AND q.document_sha256=$3
       AND q.document_key=$4 AND q.document_version=$5 AND q.page_count=$6
     ORDER BY q.page_number`,
    [projectId, sourceId, doc.sha256, doc.key, doc.versionId, doc.pageCount],
  );
  if (rows.length !== doc.pageCount)
    throw new CatalogConflictError(
      "PDF preparation changed. Reload the source.",
    );
  const ready = rows.filter(
    (r) => r.state === "ready-text" || r.state === "ready-no-text",
  ).length;
  const skipped = rows.filter((r) => r.state === "skipped").length;
  const failed = rows.filter((r) => r.state === "failed").length;
  const open = ready + skipped === doc.pageCount;
  const lastProgress = Math.max(
    ...rows.map((r) =>
      Math.max(
        new Date(r.queuedAt).getTime(),
        r.readyAt ? new Date(r.readyAt).getTime() : 0,
      ),
    ),
  );
  return PdfPreparationStatusSchema.parse({
    documentSha256: doc.sha256,
    pages: rows.map(({ page, state, label }) => ({ page, state, label })),
    ready,
    skipped,
    failed,
    open,
    stalled:
      rows[0]!.active &&
      !open &&
      !failed &&
      new Date(rows[0]!.now).getTime() - lastProgress >= 60_000,
    thumbnailSha256: rows[0]!.thumbnailSha256,
  });
}

export async function changePdfPreparation(
  tx: Session,
  projectId: string,
  sourceId: string,
  page: number,
  input: PdfPreparationAction,
) {
  const { documentSha256, action } = PdfPreparationActionSchema.parse(input);
  const active = await tx.query(
    "SELECT 1 FROM projects WHERE id=$1 AND state='active' FOR SHARE",
    [projectId],
  );
  if (!active.rows.length)
    throw new CatalogConflictError("This project is read-only.");
  const doc = await readPdfDocumentRow(tx, projectId, sourceId, true);
  if (doc.sha256 !== documentSha256 || page > doc.pageCount)
    throw new CatalogConflictError("PDF changed. Reload the source.");
  const state = action === "retry" ? "queued" : "skipped";
  const result = await tx.query(
    `UPDATE library_pdf_preparation SET state=$4, updated_at=clock_timestamp(),
       queued_at=CASE WHEN $4='queued' THEN clock_timestamp() ELSE queued_at END
     WHERE project_id=$1 AND source_id=$2 AND page_number=$3
       AND (state='failed' OR (state='skipped' AND $4='queued'))
       AND document_sha256=$5 AND document_key=$6 AND document_version=$7
     RETURNING page_number`,
    [projectId, sourceId, page, state, doc.sha256, doc.key, doc.versionId],
  );
  if (!result.rows.length)
    throw new CatalogConflictError(
      "This PDF page is no longer failed or skipped. Reload the source.",
    );
  return readPdfPreparationStatus(tx, projectId, sourceId);
}

export async function readPdfPreparationThumbnail(
  tx: Session,
  projectId: string,
  sourceId: string,
) {
  const doc = await readPdfDocumentRow(tx, projectId, sourceId);
  const { rows } = await tx.query<{ thumbnail: Uint8Array; sha256: string }>(
    `SELECT thumbnail,thumbnail_sha256 AS sha256 FROM library_pdf_preparation
     WHERE project_id=$1 AND source_id=$2 AND page_number=1 AND thumbnail IS NOT NULL
       AND state IN ('ready-text','ready-no-text') AND document_sha256=$3 AND document_key=$4 AND document_version=$5`,
    [projectId, sourceId, doc.sha256, doc.key, doc.versionId],
  );
  const row = rows[0];
  if (!row) throw new CatalogNotFoundError("PDF thumbnail is not ready.");
  const bytes = checkedThumbnail(row.thumbnail);
  if (pdfDigest(bytes) !== row.sha256)
    throw new CatalogConflictError("PDF thumbnail could not be verified.");
  return { bytes, sha256: row.sha256, contentType: "image/png" as const };
}
