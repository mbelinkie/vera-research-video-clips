import { createHash } from "node:crypto";
import { isPdfPictureSize } from "@research-video/contracts/pdf-picture-sizing";
import { MaxPdfBytes } from "@research-video/contracts";
import type { SqlDatabase } from "@research-video/db-cloud";
import type { TranscriptObjectStore } from "@research-video/storage";
import { CatalogNotFoundError } from "./catalog-errors.ts";
import { readLibrarySource } from "./library-queries.ts";

type Session = Pick<SqlDatabase, "query">;
type PdfAsset = {
  key: string;
  versionId: string;
  sha256: string;
  byteSize: number;
};

class PdfUnavailable extends Error {
  readonly statusCode = 503;
  readonly code = "pdf_asset_unavailable";
  constructor() {
    super("The retained PDF asset could not be verified. Try again later.");
  }
}

class PdfNotRetained extends Error {
  readonly statusCode = 404;
  readonly code = "pdf_not_retained";
  constructor() {
    super("This source has no retained PDF.");
  }
}

export function assertPdfPagePicture(bytes: Uint8Array) {
  const header = Buffer.from(bytes.subarray(0, 24));
  if (
    header.length !== 24 ||
    !header
      .subarray(0, 8)
      .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
    header.readUInt32BE(8) !== 13 ||
    header.toString("ascii", 12, 16) !== "IHDR"
  )
    throw new PdfUnavailable();
  const width = header.readUInt32BE(16);
  const height = header.readUInt32BE(20);
  if (!isPdfPictureSize(width, height)) throw new PdfUnavailable();
}

export const pdfDigest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

function assetPath(projectId: string, sourceId: string, page?: number) {
  return `projects/${projectId.toLowerCase()}/library/pdfs/${sourceId.toLowerCase()}/${page ?? "document"}`;
}

export async function readPdfDocumentRow(
  tx: Session,
  projectId: string,
  sourceId: string,
  forUpdate = false,
) {
  const { rows } = await tx.query<PdfAsset & { pageCount: number }>(
    `SELECT object_key AS key, object_version_id AS "versionId", sha256, byte_size AS "byteSize", page_count AS "pageCount"
     FROM library_pdf_documents WHERE project_id=$1 AND source_id=$2${forUpdate ? " FOR UPDATE" : ""}`,
    [projectId, sourceId],
  );
  if (!rows[0]) {
    const source = await readLibrarySource(tx, projectId, sourceId);
    if (source.kind !== "pdf")
      throw new CatalogNotFoundError("Library PDF source not found.");
    throw new PdfNotRetained();
  }
  return rows[0];
}

export async function readPdfPageRow(
  tx: Session,
  projectId: string,
  sourceId: string,
  page: number,
) {
  const { rows } = await tx.query<PdfAsset>(
    `SELECT object_key AS key, object_version_id AS "versionId", sha256, byte_size AS "byteSize"
     FROM library_pdf_pages WHERE project_id=$1 AND source_id=$2 AND page_number=$3`,
    [projectId, sourceId, page],
  );
  return rows[0];
}

export async function readPdfAsset(
  store: TranscriptObjectStore,
  projectId: string,
  sourceId: string,
  ref: PdfAsset,
  page?: number,
) {
  const key = `${assetPath(projectId, sourceId, page)}/${ref.sha256}`;
  if (
    ref.key !== key ||
    !ref.versionId ||
    ref.byteSize < 1 ||
    ref.byteSize > MaxPdfBytes
  )
    throw new PdfUnavailable();
  const contentType = page === undefined ? "application/pdf" : "image/png";
  try {
    const object = await store.getBounded(key, ref.versionId, ref.byteSize);
    if (
      !object ||
      object.key !== key ||
      object.versionId !== ref.versionId ||
      object.contentType !== contentType ||
      object.sha256 !== ref.sha256 ||
      object.bytes.byteLength !== ref.byteSize ||
      pdfDigest(object.bytes) !== ref.sha256
    )
      throw new PdfUnavailable();
    if (page !== undefined) assertPdfPagePicture(object.bytes);
    return object;
  } catch {
    throw new PdfUnavailable();
  }
}

export async function insertPdfAsset(
  tx: Session,
  store: TranscriptObjectStore,
  projectId: string,
  sourceId: string,
  bytes: Uint8Array,
  asset: { pageCount: number } | { page: number },
) {
  const page = "page" in asset ? asset.page : undefined;
  if (page !== undefined) assertPdfPagePicture(bytes);
  const byteSize = bytes.byteLength;
  if (byteSize < 1 || byteSize > MaxPdfBytes) throw new PdfUnavailable();
  const sha256 = pdfDigest(bytes);
  const key = `${assetPath(projectId, sourceId, page)}/${sha256}`;
  const contentType = page === undefined ? "application/pdf" : "image/png";
  const object = await store
    .put({ key, bytes, contentType, sha256 })
    .catch(() => {
      throw new PdfUnavailable();
    });
  await readPdfAsset(
    store,
    projectId,
    sourceId,
    { key, versionId: object.versionId, sha256, byteSize },
    page,
  );

  if ("page" in asset) {
    await tx.query(
      `INSERT INTO library_pdf_pages(project_id,source_id,page_number,object_key,object_version_id,sha256,byte_size)
       VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [
        projectId,
        sourceId,
        asset.page,
        key,
        object.versionId,
        sha256,
        byteSize,
      ],
    );
  } else {
    await tx.query(
      `INSERT INTO library_pdf_documents(project_id,source_id,page_count,object_key,object_version_id,sha256,byte_size)
       VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [
        projectId,
        sourceId,
        asset.pageCount,
        key,
        object.versionId,
        sha256,
        byteSize,
      ],
    );
  }
}
