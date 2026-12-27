import { createHash, randomUUID } from "node:crypto";
import { isPdfPictureSize } from "@research-video/contracts/pdf-picture-sizing";
import { MaxPdfBytes, type PdfQuoteRequest } from "@research-video/contracts";
import {
  PDF_PAGE_MAX_BYTES,
  RESEARCH_PDF_PAGE_MANIFEST_SCHEMA,
  readResearchPdfPageManifest,
  researchPdfPageManifestDigest,
  type QualifiedPdfPageGeometry,
  type ResearchPdfPageManifestV1,
} from "@research-video/contracts/research-pdf-page-manifest";
import {
  PAGE_REVISION_SCHEMA,
  oneBoxFromLines,
  pageRevisionHash,
  readPageRevision,
  type PageRevision,
} from "@research-video/contracts/page-revision";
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
  published_project_id?: string | null;
  published_owner_id?: string | null;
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
    `SELECT object_key AS key, object_version_id AS "versionId", sha256, byte_size AS "byteSize", page_count AS "pageCount", published_project_id, published_owner_id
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
    `SELECT object_key AS key, object_version_id AS "versionId", sha256, byte_size AS "byteSize", published_project_id, published_owner_id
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
  const key = `${assetPath(ref.published_project_id ?? projectId, ref.published_owner_id ?? sourceId, page)}/${ref.sha256}`;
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

// A native PDF observation is created only with a newly rendered page. It
// binds the exact storage versions privately, not merely the latest objects
// under those keys. The same observation can support multiple new quotes.
type PdfPageObservation = {
  captureId: string;
  rasterArtifactId: string;
  pdfArtifactId: string;
  documentVersionId: string;
  pictureVersionId: string;
  documentSha256: string;
  pictureSha256: string;
  geometry: QualifiedPdfPageGeometry;
  profile: ResearchPdfPageManifestV1["profile"];
};
type PdfDocument = PdfAsset & { pageCount: number };
const observationFields = `capture_id AS "captureId", raster_artifact_id AS "rasterArtifactId",
  pdf_artifact_id AS "pdfArtifactId", document_version_id AS "documentVersionId",
  picture_version_id AS "pictureVersionId", document_sha256 AS "documentSha256",
  picture_sha256 AS "pictureSha256", geometry, profile`;
const noRepresentation = () =>
  new CatalogNotFoundError("Exact PDF page representation not found.");
const prefixed = (sha256: string) => "sha256:" + sha256;

function qualifiedGeometry(
  geometry: QualifiedPdfPageGeometry,
  document: PdfDocument,
  picture: PdfAsset,
  bytes: Uint8Array,
) {
  const { width, height, rasterWidth, rasterHeight } = geometry;
  return (
    document.pageCount <= 100 &&
    document.byteSize <= PDF_PAGE_MAX_BYTES &&
    picture.byteSize <= 32 * 1024 * 1024 &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0 &&
    isPdfPictureSize(rasterWidth, rasterHeight) &&
    Math.abs((rasterWidth / width) * height - rasterHeight) <= 1e-7 &&
    Buffer.from(bytes).readUInt32BE(16) === rasterWidth &&
    Buffer.from(bytes).readUInt32BE(20) === rasterHeight
  );
}

async function observation(
  tx: Session,
  projectId: string,
  sourceId: string,
  page: number,
) {
  const { rows } = await tx.query<PdfPageObservation>(
    `SELECT ${observationFields} FROM library_pdf_page_representations
      WHERE project_id=$1 AND source_id=$2 AND page_number=$3`,
    [projectId, sourceId, page],
  );
  return rows[0];
}

export async function retainQualifiedPdfObservation(
  tx: Session,
  projectId: string,
  sourceId: string,
  page: number,
  document: PdfDocument,
  bytes: Uint8Array,
  geometry: QualifiedPdfPageGeometry,
) {
  const picture = await readPdfPageRow(tx, projectId, sourceId, page);
  if (
    !picture ||
    page > document.pageCount ||
    page > 100 ||
    !qualifiedGeometry(geometry, document, picture, bytes)
  )
    return;
  await tx.query(
    `INSERT INTO library_pdf_page_representations
      (project_id,source_id,page_number,capture_id,raster_artifact_id,pdf_artifact_id,
       document_version_id,picture_version_id,document_sha256,picture_sha256,geometry,profile)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [
      projectId,
      sourceId,
      page,
      randomUUID(),
      randomUUID(),
      randomUUID(),
      document.versionId,
      picture.versionId,
      document.sha256,
      picture.sha256,
      JSON.stringify(geometry),
      JSON.stringify(profile),
    ],
  );
}

function checkObservationAssets(
  obs: PdfPageObservation,
  doc: PdfDocument,
  picture: PdfAsset | undefined,
  page: number,
): asserts picture is PdfAsset {
  if (
    !picture ||
    page > doc.pageCount ||
    doc.pageCount > 100 ||
    obs.documentVersionId !== doc.versionId ||
    obs.pictureVersionId !== picture.versionId ||
    obs.documentSha256 !== doc.sha256 ||
    obs.pictureSha256 !== picture.sha256
  )
    throw new PdfUnavailable();
}

const profile = {
  id: "d044cc11-899b-4ef7-8501-9ba104788907",
  version: 1,
  digest: prefixed(
    pdfDigest(
      Buffer.from(
        "vera.native-pdf-page.v1/pdfjs-6.5.438/pdf-lib-1.17.1/registered-picture",
      ),
    ),
  ),
};

function manifestFor(
  projectId: string,
  revision: PageRevision,
  page: number,
  obs: PdfPageObservation,
  doc: PdfDocument,
  picture: PdfAsset,
) {
  const { width, height, rasterWidth, rasterHeight } = obs.geometry;
  const logical = { width: width / 0.75, height: height / 0.75 };
  const scale = rasterWidth / logical.width;
  const transform = (n: number) => ({
    scaleX: n,
    scaleY: n,
    translateX: 0,
    translateY: 0,
  });
  return readResearchPdfPageManifest({
    schema: RESEARCH_PDF_PAGE_MANIFEST_SCHEMA,
    source: {
      kind: "research_page_revision",
      researchProjectId: projectId,
      sourceId: revision.sourceId,
      pageId: revision.pageId,
      revision: revision.revision,
      revisionHash: revision.revisionHash,
      ...revision.capture,
    },
    raster: {
      artifactId: obs.rasterArtifactId,
      digest: prefixed(picture.sha256),
      byteLength: picture.byteSize,
      width: rasterWidth,
      height: rasterHeight,
    },
    profile: obs.profile,
    logicalRegion: { x: 0, y: 0, ...logical },
    viewport: logical,
    scrollOrigin: { x: 0, y: 0 },
    deviceScaleFactor: scale,
    pdf: {
      version: 1,
      mimeType: "application/pdf",
      artifactId: obs.pdfArtifactId,
      digest: prefixed(doc.sha256),
      byteLength: doc.byteSize,
      pageIndex: page,
      pageBox: { x: 0, y: 0, width, height },
      rotation: 0,
      userUnit: 1,
      logicalToRaster: transform(scale),
      logicalToPdf: transform(0.75),
      playerRect: null,
    },
  });
}

/** The selected quote's original normalized rectangles become the immutable
 * exact revision's integer raster regions, not another URL or latest Page.
 * Called in the existing quote + page picture transaction. */
export async function publishPdfQuoteRevision(
  tx: Session,
  projectId: string,
  sourceId: string,
  quoteId: string,
  quote: PdfQuoteRequest,
  document: PdfDocument,
  savedAt: string,
) {
  const { page, rectangles } = quote.content.highlight;
  const obs = await observation(tx, projectId, sourceId, page);
  if (!obs) return; // Legacy or deliberately unqualified PNG remains unchanged.
  const picture = await readPdfPageRow(tx, projectId, sourceId, page);
  checkObservationAssets(obs, document, picture, page);
  const capture = {
    captureId: obs.captureId,
    rasterDigest: prefixed(picture.sha256),
    width: obs.geometry.rasterWidth,
    height: obs.geometry.rasterHeight,
  };
  const lineBoxes = rectangles.map(({ x, y, width, height }) => {
    const left = Math.min(capture.width - 1, Math.floor(x * capture.width));
    const top = Math.min(capture.height - 1, Math.floor(y * capture.height));
    const right = Math.min(
      capture.width,
      Math.ceil((x + width) * capture.width),
    );
    const bottom = Math.min(
      capture.height,
      Math.ceil((y + height) * capture.height),
    );
    return {
      x: left,
      y: top,
      width: Math.max(1, right - left),
      height: Math.max(1, bottom - top),
    };
  });
  const unsealed: Omit<PageRevision, "revisionHash"> = {
    schema: PAGE_REVISION_SCHEMA,
    pageId: quoteId,
    sourceId,
    revision: 1,
    parentRevision: null,
    parentHash: null,
    capture,
    savedAt,
    groups: [
      {
        id: quoteId,
        name: "PDF quote",
        regions: [
          {
            id: randomUUID(),
            kind: "text" as const,
            shape: "lines" as const,
            lineBoxes,
            box: oneBoxFromLines(lineBoxes, capture),
          },
        ],
      },
    ],
    removals: [],
    restores: [],
  };
  const revision = readPageRevision({
    ...unsealed,
    revisionHash: pageRevisionHash(unsealed),
  });
  const manifest = manifestFor(
    projectId,
    revision,
    page,
    obs,
    document,
    picture,
  );
  await tx.query(
    `INSERT INTO library_pdf_quote_revisions
     (project_id,source_id,quote_id,page_number,revision,manifest,manifest_digest)
     VALUES($1,$2,$3,$4,$5,$6,$7)`,
    [
      projectId,
      sourceId,
      quoteId,
      page,
      JSON.stringify(revision),
      JSON.stringify(manifest),
      researchPdfPageManifestDigest(manifest),
    ],
  );
}

export type PdfQuoteRepresentation = {
  revision: PageRevision;
  manifest: ResearchPdfPageManifestV1;
  manifestDigest: string;
  page: number;
  observation: PdfPageObservation;
};

/** Only the live, exact quote and its qualified page can resolve the native
 * revision. This scope is independent of the caller's project read check. */
export async function findPdfQuoteRepresentation(
  tx: Session,
  projectId: string,
  quoteId: string,
  revision?: number,
  hash?: string,
): Promise<PdfQuoteRepresentation | undefined> {
  const { rows } = await tx.query<{
    sourceId: string;
    page: number;
    revision: unknown;
    manifest: unknown;
    manifestDigest: string;
  }>(
    `SELECT q.source_id AS "sourceId", q.page_number AS page, q.revision, q.manifest,
       q.manifest_digest AS "manifestDigest"
     FROM library_pdf_quote_revisions q
     JOIN library_items i ON i.project_id=q.project_id AND i.id=q.quote_id
       AND i.source_id=q.source_id AND i.kind='quote' AND i.pdf_page_number=q.page_number
     WHERE q.project_id=$1 AND q.quote_id=$2`,
    [projectId, quoteId],
  );
  const row = rows[0];
  if (!row) return undefined;
  const obs = await observation(tx, projectId, row.sourceId, row.page);
  if (!obs) throw new PdfUnavailable();
  let saved: PageRevision, manifest: ResearchPdfPageManifestV1;
  try {
    saved = readPageRevision(row.revision);
    manifest = readResearchPdfPageManifest(row.manifest);
    if (
      saved.pageId !== quoteId ||
      saved.sourceId !== row.sourceId ||
      saved.revision !== 1 ||
      saved.capture.captureId !== obs.captureId ||
      saved.capture.rasterDigest !== prefixed(obs.pictureSha256) ||
      saved.capture.width !== obs.geometry.rasterWidth ||
      saved.capture.height !== obs.geometry.rasterHeight ||
      manifest.source.researchProjectId !== projectId ||
      manifest.source.sourceId !== row.sourceId ||
      manifest.source.pageId !== quoteId ||
      manifest.source.revision !== saved.revision ||
      manifest.source.revisionHash !== saved.revisionHash ||
      manifest.source.captureId !== saved.capture.captureId ||
      manifest.source.rasterDigest !== saved.capture.rasterDigest ||
      manifest.source.width !== saved.capture.width ||
      manifest.source.height !== saved.capture.height ||
      manifest.raster.artifactId !== obs.rasterArtifactId ||
      manifest.pdf.artifactId !== obs.pdfArtifactId ||
      manifest.pdf.digest !== prefixed(obs.documentSha256) ||
      manifest.pdf.pageIndex !== row.page ||
      manifest.pdf.pageBox.width !== obs.geometry.width ||
      manifest.pdf.pageBox.height !== obs.geometry.height ||
      manifest.profile.id !== obs.profile.id ||
      manifest.profile.version !== obs.profile.version ||
      manifest.profile.digest !== obs.profile.digest ||
      researchPdfPageManifestDigest(manifest) !== row.manifestDigest
    )
      throw new PdfUnavailable();
  } catch {
    throw new PdfUnavailable();
  }
  if (
    (revision !== undefined && revision !== saved.revision) ||
    (hash !== undefined && hash !== saved.revisionHash)
  )
    throw noRepresentation();
  return {
    revision: saved,
    manifest,
    manifestDigest: row.manifestDigest,
    page: row.page,
    observation: obs,
  };
}

export async function readPdfQuoteRepresentationAssets(
  tx: Session,
  store: TranscriptObjectStore,
  projectId: string,
  receipt: PdfQuoteRepresentation,
  mode: "raster" | "both",
) {
  const { sourceId } = receipt.revision;
  const { page, observation: obs, manifest } = receipt;
  const doc = await readPdfDocumentRow(tx, projectId, sourceId);
  const picture = await readPdfPageRow(tx, projectId, sourceId, page);
  checkObservationAssets(obs, doc, picture, page);
  if (
    doc.byteSize !== manifest.pdf.byteLength ||
    picture.byteSize !== manifest.raster.byteLength
  )
    throw new PdfUnavailable();
  const raster = await readPdfAsset(store, projectId, sourceId, picture, page);
  if (!qualifiedGeometry(obs.geometry, doc, picture, raster.bytes))
    throw new PdfUnavailable();
  if (mode === "raster") return { raster, original: undefined };
  const original = await readPdfAsset(store, projectId, sourceId, doc);
  if (Buffer.from(original.bytes.subarray(0, 5)).toString("ascii") !== "%PDF-")
    throw new PdfUnavailable();
  return { raster, original };
}
