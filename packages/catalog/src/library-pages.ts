import { createHash, randomUUID } from "node:crypto";
import type { SqlDatabase } from "@research-video/db-cloud";
import type { TranscriptObjectStore } from "@research-video/storage";
import {
  CreatePageRequestSchema,
  SetPendingPageCaptureSchema,
  DiscardPendingPageCaptureSchema,
  PendingPageCaptureSchema,
  type SetPendingPageCapture,
  type DiscardPendingPageCapture,
  type PendingPageCapture,
  PreparePageRefreshSchema,
  RefreshPageRequestSchema,
  type PreparePageRefresh,
  type RefreshPageRequest,
  EditPageRequestSchema,
  PageLibraryItemSchema,
  PageCaptureRefSchema,
  PageHeadSchema,
  PageListQuerySchema,
  type CreatePageRequest,
  type EditPageRequest,
} from "@research-video/contracts/page-library";
import {
  applyPageEdit,
  commitRefresh,
  refreshConfirmationDigest,
  type RefreshReview,
  createPage,
  pageHead,
  pageLinesFromSpotlightConfirmation,
  readPageHistory,
  type PageCaptureRef,
  type PageHistory,
  type PageRevision,
  type PageHead,
} from "@research-video/contracts/page-revision";
import {
  CatalogConflictError,
  CatalogNotFoundError,
} from "./catalog-errors.ts";

import {
  loadReviewedEvidence,
  type PageEvidenceProvider,
} from "./page-evidence.ts";

import { assembleReplacementRegions } from "./page-replacement-regions.ts";

type Session = Pick<SqlDatabase, "query">;
const digest = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");
const conflict = (message: string): never => {
  throw new CatalogConflictError(message);
};
const missing = (): never => {
  throw new CatalogNotFoundError("Page or verified capture not found.");
};
const same = (a: PageCaptureRef, b: PageCaptureRef) =>
  a.captureId === b.captureId &&
  a.rasterDigest === b.rasterDigest &&
  a.width === b.width &&
  a.height === b.height;

// Called only by a trusted adapter after decoding the actual PNG and obtaining
// explicit confirmation of its intended Page extent. Not a wire request type.
export type ConfirmedPageRaster = {
  bytes: Uint8Array;
  width: number;
  height: number;
  intendedPageExtent: true;
};

function verifyPng(bytes: Uint8Array, width: number, height: number) {
  const b = Buffer.from(bytes);
  if (
    b.length < 33 ||
    !b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
    b.readUInt32BE(8) !== 13 ||
    b.toString("ascii", 12, 16) !== "IHDR" ||
    b.readUInt32BE(16) !== width ||
    b.readUInt32BE(20) !== height
  )
    conflict("Page raster dimensions do not match decoded receipt.");
}
async function lockSource(tx: Session, projectId: string, sourceId: string) {
  const { rows } = await tx.query<{ version: number; kind: string }>(
    "SELECT version,kind FROM library_sources WHERE project_id=$1 AND id=$2 FOR UPDATE",
    [projectId, sourceId],
  );
  const row = rows[0] ?? missing();
  if (row.kind !== "web_page") conflict("Source is not a Page source.");
  return row.version;
}
export async function retainPageRaster(
  tx: Session,
  store: TranscriptObjectStore,
  projectId: string,
  sourceId: string,
  actorId: string,
  expectedSourceVersion: number,
  raster: ConfirmedPageRaster,
  now: string,
) {
  if ((await lockSource(tx, projectId, sourceId)) !== expectedSourceVersion)
    conflict("Source changed.");
  if (raster.intendedPageExtent !== true)
    conflict("Confirm the intended Page raster.");
  const bytes = Uint8Array.from(raster.bytes);
  const sha256 = digest(bytes);
  const capture = PageCaptureRefSchema.parse({
    captureId: randomUUID(),
    rasterDigest: "sha256:" + sha256,
    width: raster.width,
    height: raster.height,
  });
  verifyPng(bytes, capture.width, capture.height);
  const key = `projects/${projectId}/page-captures/${capture.captureId}/${sha256}`;
  const stored = await store.put({
    key,
    bytes,
    sha256,
    contentType: "image/png",
  });
  const pinned = await store.getBounded(
    key,
    stored.versionId,
    bytes.byteLength,
  );
  if (
    !pinned ||
    pinned.key !== key ||
    pinned.versionId !== stored.versionId ||
    pinned.contentType !== "image/png" ||
    pinned.sha256 !== sha256 ||
    pinned.bytes.byteLength !== bytes.byteLength ||
    digest(pinned.bytes) !== sha256
  )
    conflict("Page raster could not be retained.");
  await tx.query(
    `INSERT INTO library_page_captures(project_id,source_id,capture_id,raster_digest,width,height,
    byte_size,object_key,object_version_id,confirmed_by,confirmed_at,source_version) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [
      projectId,
      sourceId,
      capture.captureId,
      capture.rasterDigest,
      capture.width,
      capture.height,
      bytes.byteLength,
      key,
      stored.versionId,
      actorId,
      now,
      expectedSourceVersion,
    ],
  );
  return capture;
}
// Display-only provenance for the exact retained capture, not acquisition time
// or revision save time. Never add it to the canonical hashed revision.
export async function readPageCaptureMetadata(
  tx: Session,
  projectId: string,
  sourceId: string,
  capture: PageCaptureRef,
) {
  const { rows } = await tx.query<{ confirmed_at: string | Date }>(
    `SELECT confirmed_at FROM library_page_captures
    WHERE project_id=$1 AND source_id=$2 AND capture_id=$3
      AND raster_digest=$4 AND width=$5 AND height=$6`,
    [
      projectId,
      sourceId,
      capture.captureId,
      capture.rasterDigest,
      capture.width,
      capture.height,
    ],
  );
  const row = rows[0] ?? missing();
  return {
    captureId: capture.captureId,
    confirmedAt: new Date(row.confirmed_at).toISOString(),
  };
}

export async function readPageRaster(
  tx: Session,
  store: TranscriptObjectStore,
  projectId: string,
  sourceId: string,
  capture: PageCaptureRef,
  expectedSourceVersion?: number,
) {
  const { rows } = await tx.query<{
    raster_digest: string;
    width: number;
    height: number;
    byte_size: number;
    source_version: number;
    object_key: string;
    object_version_id: string;
  }>(
    "SELECT * FROM library_page_captures WHERE project_id=$1 AND source_id=$2 AND capture_id=$3",
    [projectId, sourceId, capture.captureId],
  );
  const row = rows[0] ?? missing();
  if (
    expectedSourceVersion !== undefined &&
    row.source_version !== expectedSourceVersion
  )
    conflict("Capture was confirmed for a different source version.");
  if (
    !same(capture, {
      captureId: capture.captureId,
      rasterDigest: row.raster_digest,
      width: row.width,
      height: row.height,
    })
  )
    conflict("Page capture identity changed.");
  const object = await store.getBounded(
    row.object_key,
    row.object_version_id,
    row.byte_size,
  );
  if (
    !object ||
    object.key !== row.object_key ||
    object.versionId !== row.object_version_id ||
    object.contentType !== "image/png" ||
    object.bytes.byteLength !== row.byte_size ||
    "sha256:" + object.sha256 !== capture.rasterDigest ||
    "sha256:" + digest(object.bytes) !== capture.rasterDigest
  )
    return conflict("Pinned Page raster unavailable.");
  verifyPng(object.bytes, capture.width, capture.height);
  return object;
}

async function loadPageSnapshot(
  tx: Session,
  projectId: string,
  pageId: string,
  includePending: boolean,
) {
  const { rows } = await tx.query<{
    body: unknown;
    revision: string | number;
    revision_hash: string;
    head_revision: string | number;
    head_hash: string;
    source_id: string;
    capture_id: string;
    raster_digest: string;
    width: number;
    height: number;
    pending_id?: string | null;
    pending_base_revision?: string | number | null;
    pending_base_hash?: string | null;
    pending_digest?: string | null;
    pending_width?: number | null;
    pending_height?: number | null;
    pending_confirmed_at?: Date | string | null;
    pending_source_version?: number | null;
  }>(
    `SELECT r.*,h.revision AS head_revision,h.revision_hash AS head_hash
      ${
        includePending
          ? `,p.capture_id AS pending_id,p.base_revision AS pending_base_revision,
      p.base_hash AS pending_base_hash,c.raster_digest AS pending_digest,c.width AS pending_width,
      c.height AS pending_height,c.confirmed_at AS pending_confirmed_at,c.source_version AS pending_source_version`
          : ""
      }
      FROM library_page_heads h JOIN library_page_revisions r USING(project_id,page_id)
      ${
        includePending
          ? `LEFT JOIN library_page_pending_captures p ON p.project_id=h.project_id AND p.page_id=h.page_id
      LEFT JOIN library_page_captures c ON c.project_id=p.project_id AND c.source_id=p.source_id AND c.capture_id=p.capture_id`
          : ""
      }
      WHERE h.project_id=$1 AND h.page_id=$2 ORDER BY r.revision`,
    [projectId, pageId],
  );
  const first = rows[0] ?? missing();
  const history = readPageHistory({ revisions: rows.map((row) => row.body) });
  if (
    history.revisions.some((rev, i) => {
      const row = rows[i]!;
      return (
        rev.pageId !== pageId ||
        rev.sourceId !== row.source_id ||
        rev.revision !== Number(row.revision) ||
        rev.revisionHash !== row.revision_hash ||
        !same(rev.capture, {
          captureId: row.capture_id,
          rasterDigest: row.raster_digest,
          width: row.width,
          height: row.height,
        })
      );
    })
  )
    conflict("Stored Page revision identity mismatch.");
  const head = pageHead(history);
  if (
    head.revision !== Number(first.head_revision) ||
    head.revisionHash !== first.head_hash
  )
    conflict("Stored Page head mismatch.");
  const pendingCapture =
    first.pending_id == null
      ? undefined
      : PendingPageCaptureSchema.parse({
          capture: {
            captureId: first.pending_id,
            rasterDigest: first.pending_digest,
            width: first.pending_width,
            height: first.pending_height,
          },
          capturedAt:
            first.pending_confirmed_at == null
              ? undefined
              : new Date(first.pending_confirmed_at).toISOString(),
          baseHead: {
            revision: Number(first.pending_base_revision),
            revisionHash: first.pending_base_hash,
          },
          sourceVersion: first.pending_source_version,
        });
  return { history, pendingCapture };
}
export async function loadPageHistory(
  tx: Session,
  projectId: string,
  pageId: string,
): Promise<PageHistory> {
  return (await loadPageSnapshot(tx, projectId, pageId, false)).history;
}
function item(
  projectId: string,
  revision: PageRevision,
  pendingCapture?: PendingPageCapture,
) {
  return PageLibraryItemSchema.parse({
    kind: "page",
    id: revision.pageId,
    projectId,
    sourceId: revision.sourceId,
    head: { revision: revision.revision, revisionHash: revision.revisionHash },
    revision,
    ...(pendingCapture ? { pendingCapture } : {}),
  });
}
export async function getPage(tx: Session, projectId: string, pageId: string) {
  const { history, pendingCapture } = await loadPageSnapshot(
    tx,
    projectId,
    pageId,
    true,
  );
  return item(projectId, history.revisions.at(-1)!, pendingCapture);
}
export async function getPageRevision(
  tx: Session,
  projectId: string,
  pageId: string,
  revision: number,
  hash?: string,
) {
  const rev =
    (await loadPageHistory(tx, projectId, pageId)).revisions[revision - 1] ??
    missing();
  if (hash !== undefined && rev.revisionHash !== hash) missing();
  return rev;
}
/**
 * What the Library shows of a Page, from the exact revision its catalog row
 * names, so a list never mixes two revisions.
 */
export async function readPageEntryContent(
  tx: Session,
  projectId: string,
  pageId: string,
  stored: unknown,
) {
  const head = PageHeadSchema.parse(stored);
  const saved = await getPageRevision(
    tx,
    projectId,
    pageId,
    head.revision,
    head.revisionHash,
  );
  const { confirmedAt } = await readPageCaptureMetadata(
    tx,
    projectId,
    saved.sourceId,
    saved.capture,
  );
  return {
    ...head,
    savedAt: saved.savedAt,
    confirmedAt,
    groups: saved.groups.map(({ name, regions }) => ({
      name,
      textRegions: regions.filter(({ kind }) => kind === "text").length,
      boxes: regions.filter(({ kind }) => kind === "box").length,
    })),
  };
}
export async function listPages(
  tx: Session,
  projectId: string,
  input: unknown,
) {
  const query = PageListQuerySchema.parse(input);
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM library_items WHERE project_id=$1 AND kind='page'
    AND ($2::uuid IS NULL OR source_id=$2) ORDER BY created_at DESC,id LIMIT $3 OFFSET $4`,
    [projectId, query.sourceId ?? null, query.limit, query.offset],
  );
  return Promise.all(rows.map((row) => getPage(tx, projectId, row.id)));
}
async function lockWrites(tx: Session, projectId: string) {
  await tx.query(
    "SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text, 245))",
    [projectId],
  );
}
function assertCurrentPageHead(base: PageRevision, expected: PageHead) {
  if (
    base.revision !== expected.revision ||
    base.revisionHash !== expected.revisionHash
  )
    conflict("Page head changed.");
}

export async function setPendingPageCapture(
  tx: Session,
  store: TranscriptObjectStore,
  projectId: string,
  pageId: string,
  input: SetPendingPageCapture,
) {
  const request = SetPendingPageCaptureSchema.parse(input);
  await lockWrites(tx, projectId);
  const base = (await loadPageHistory(tx, projectId, pageId)).revisions.at(-1)!;
  assertCurrentPageHead(base, request.expected);
  if (
    (await lockSource(tx, projectId, base.sourceId)) !==
    request.expectedSourceVersion
  )
    conflict("Source changed.");
  if (base.capture.captureId === request.capture.captureId)
    conflict("Capture unchanged.");
  await readPageRaster(
    tx,
    store,
    projectId,
    base.sourceId,
    request.capture,
    request.expectedSourceVersion,
  );
  await tx.query(
    `INSERT INTO library_page_pending_captures
      (project_id,page_id,source_id,capture_id,base_revision,base_hash)
      VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (project_id,page_id) DO UPDATE SET
        capture_id=EXCLUDED.capture_id,base_revision=EXCLUDED.base_revision,base_hash=EXCLUDED.base_hash`,
    [
      projectId,
      pageId,
      base.sourceId,
      request.capture.captureId,
      base.revision,
      base.revisionHash,
    ],
  );
  return getPage(tx, projectId, pageId);
}

export async function discardPendingPageCapture(
  tx: Session,
  projectId: string,
  pageId: string,
  input: DiscardPendingPageCapture,
) {
  const request = DiscardPendingPageCaptureSchema.parse(input);
  await lockWrites(tx, projectId);
  const base = (await loadPageHistory(tx, projectId, pageId)).revisions.at(-1)!;
  assertCurrentPageHead(base, request.expected);
  const { rows } = await tx.query<{ capture_id: string }>(
    `SELECT capture_id FROM library_page_pending_captures
      WHERE project_id=$1 AND page_id=$2 FOR UPDATE`,
    [projectId, pageId],
  );
  const pending = rows[0];
  if (pending) {
    if (pending.capture_id !== request.captureId)
      conflict("Pending Page capture changed.");
    const removed = await tx.query(
      `DELETE FROM library_page_pending_captures
        WHERE project_id=$1 AND page_id=$2 AND capture_id=$3 RETURNING capture_id`,
      [projectId, pageId, request.captureId],
    );
    if (removed.rows.length !== 1) conflict("Pending Page capture changed.");
  }
  return getPage(tx, projectId, pageId);
}

async function replay(
  tx: Session,
  projectId: string,
  actorId: string,
  operation: string,
  key: string,
  fingerprint: string,
) {
  const { rows } = await tx.query<{
    fingerprint: string;
    page_id: string;
    revision: number | string;
    revision_hash: string;
  }>(
    "SELECT * FROM library_page_receipts WHERE project_id=$1 AND actor_id=$2 AND operation=$3 AND retry_key=$4",
    [projectId, actorId, operation, key],
  );
  const row = rows[0];
  if (!row) return undefined;
  if (row.fingerprint !== fingerprint)
    conflict("Idempotency key already used.");
  return item(
    projectId,
    await getPageRevision(
      tx,
      projectId,
      row.page_id,
      Number(row.revision),
      row.revision_hash,
    ),
  );
}
async function receipt(
  tx: Session,
  projectId: string,
  actorId: string,
  operation: string,
  key: string,
  fingerprint: string,
  rev: PageRevision,
) {
  await tx.query(
    `INSERT INTO library_page_receipts(project_id,actor_id,operation,retry_key,fingerprint,page_id,revision,revision_hash)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      projectId,
      actorId,
      operation,
      key,
      fingerprint,
      rev.pageId,
      rev.revision,
      rev.revisionHash,
    ],
  );
}
async function insertRevision(
  tx: Session,
  projectId: string,
  rev: PageRevision,
) {
  await tx.query(
    `INSERT INTO library_page_revisions(project_id,page_id,source_id,revision,revision_hash,parent_revision,parent_hash,
    capture_id,raster_digest,width,height,body) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [
      projectId,
      rev.pageId,
      rev.sourceId,
      rev.revision,
      rev.revisionHash,
      rev.parentRevision,
      rev.parentHash,
      rev.capture.captureId,
      rev.capture.rasterDigest,
      rev.capture.width,
      rev.capture.height,
      JSON.stringify(rev),
    ],
  );
}
export async function appendPageRevision(
  tx: Session,
  projectId: string,
  expected: PageHead,
  rev: PageRevision,
) {
  await insertRevision(tx, projectId, rev);
  const { rows } = await tx.query(
    `UPDATE library_page_heads SET revision=$5,revision_hash=$6
    WHERE project_id=$1 AND page_id=$2 AND revision=$3 AND revision_hash=$4 RETURNING page_id`,
    [
      projectId,
      rev.pageId,
      expected.revision,
      expected.revisionHash,
      rev.revision,
      rev.revisionHash,
    ],
  );
  if (rows.length !== 1) conflict("Page head changed.");
  const projection = await tx.query(
    `UPDATE library_items SET content=$3,version=version+1,updated_at=$4
    WHERE project_id=$1 AND id=$2 AND kind='page' RETURNING id`,
    [
      projectId,
      rev.pageId,
      JSON.stringify({
        revision: rev.revision,
        revisionHash: rev.revisionHash,
      }),
      rev.savedAt,
    ],
  );
  if (projection.rows.length !== 1) conflict("Page item missing.");
  // A legacy refresh/undo can make this exact pending raster current.
  // Never consume an unrelated pending capture or its retained receipt.
  await tx.query(
    "DELETE FROM library_page_pending_captures WHERE project_id=$1 AND page_id=$2 AND capture_id=$3",
    [projectId, rev.pageId, rev.capture.captureId],
  );
}
export async function createLibraryPage(
  tx: Session,
  store: TranscriptObjectStore,
  projectId: string,
  sourceId: string,
  actorId: string,
  input: CreatePageRequest,
  now: string,
) {
  const request = CreatePageRequestSchema.parse(input);
  const fingerprint = digest(JSON.stringify({ sourceId, request }));
  await lockWrites(tx, projectId);
  const prior = await replay(
    tx,
    projectId,
    actorId,
    "create",
    request.idempotencyKey,
    fingerprint,
  );
  if (prior) return prior;
  if (
    (await lockSource(tx, projectId, sourceId)) !==
    request.expectedSourceVersion
  )
    conflict("Source changed.");
  await readPageRaster(
    tx,
    store,
    projectId,
    sourceId,
    request.capture,
    request.expectedSourceVersion,
  );
  const existing = await tx.query(
    "SELECT id FROM library_items WHERE project_id=$1 AND source_id=$2 AND kind='page'",
    [projectId, sourceId],
  );
  if (existing.rows.length) conflict("Source already has a Page.");
  const rev = createPage({
    pageId: randomUUID(),
    sourceId,
    capture: request.capture,
    savedAt: now,
  }).revisions[0]!;
  await tx.query(
    `INSERT INTO library_items(id,project_id,source_id,kind,content,created_by,created_at,updated_at)
    VALUES($1,$2,$3,'page',$4,$5,$6,$6)`,
    [
      rev.pageId,
      projectId,
      sourceId,
      JSON.stringify({ revision: 1, revisionHash: rev.revisionHash }),
      actorId,
      now,
    ],
  );
  await insertRevision(tx, projectId, rev);
  await tx.query("INSERT INTO library_page_heads VALUES($1,$2,$3,$4)", [
    projectId,
    rev.pageId,
    rev.revision,
    rev.revisionHash,
  ]);
  await receipt(
    tx,
    projectId,
    actorId,
    "create",
    request.idempotencyKey,
    fingerprint,
    rev,
  );
  return item(projectId, rev);
}
export async function editLibraryPage(
  tx: Session,
  store: TranscriptObjectStore,
  projectId: string,
  pageId: string,
  actorId: string,
  input: EditPageRequest,
  now: string,
) {
  const request = EditPageRequestSchema.parse(input);
  const fingerprint = digest(JSON.stringify({ pageId, request }));
  await lockWrites(tx, projectId);
  const prior = await replay(
    tx,
    projectId,
    actorId,
    "edit",
    request.idempotencyKey,
    fingerprint,
  );
  if (prior) return prior;
  const history = await loadPageHistory(tx, projectId, pageId);
  const base = history.revisions.at(-1)!;
  await lockSource(tx, projectId, base.sourceId);
  const result = applyPageEdit(history, request.expected, request.edit, now);
  if (!result.ok) return conflict("Page edit refused: " + result.reason);
  await readPageRaster(
    tx,
    store,
    projectId,
    base.sourceId,
    result.revision.capture,
  );
  await appendPageRevision(tx, projectId, request.expected, result.revision);
  await receipt(
    tx,
    projectId,
    actorId,
    "edit",
    request.idempotencyKey,
    fingerprint,
    result.revision,
  );
  return item(projectId, result.revision);
}

export async function preparePageRefresh(
  tx: Session,
  store: TranscriptObjectStore,
  projectId: string,
  pageId: string,
  actorId: string,
  input: PreparePageRefresh,
  provider?: PageEvidenceProvider,
) {
  const request = PreparePageRefreshSchema.parse(input);
  await lockWrites(tx, projectId);
  const base = (await loadPageHistory(tx, projectId, pageId)).revisions.at(-1)!;
  if (
    base.revision !== request.expected.revision ||
    base.revisionHash !== request.expected.revisionHash
  )
    conflict("Page head changed.");
  if (
    (await lockSource(tx, projectId, base.sourceId)) !==
    request.expectedSourceVersion
  )
    conflict("Source changed.");
  if (base.capture.captureId === request.capture.captureId)
    conflict("Capture unchanged.");
  await readPageRaster(
    tx,
    store,
    projectId,
    base.sourceId,
    request.capture,
    request.expectedSourceVersion,
  );
  const { review } = await loadReviewedEvidence(
    tx,
    projectId,
    base,
    request.capture,
    provider,
  );
  const reviewId = randomUUID();
  await tx.query(
    `INSERT INTO library_page_reviews(project_id,page_id,review_id,actor_id,base_revision,base_hash,source_version,body)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      projectId,
      pageId,
      reviewId,
      actorId,
      base.revision,
      base.revisionHash,
      request.expectedSourceVersion,
      JSON.stringify(review),
    ],
  );
  return {
    reviewId,
    expectedSourceVersion: request.expectedSourceVersion,
    review,
  };
}

// Own-review reads are independent of project-level pending captures. Validate
// immutable history first, then match the exact head and source version again
// in the row lookup so a concurrent advance cannot surface a stale review.
export async function getOwnPageReview(
  tx: Session,
  projectId: string,
  pageId: string,
  actorId: string,
  reviewId?: string,
) {
  const base = (await loadPageHistory(tx, projectId, pageId)).revisions.at(-1)!;
  const { rows } = await tx.query<{
    review_id: string;
    source_version: number;
    body: RefreshReview;
  }>(
    `SELECT r.review_id,r.source_version,r.body
     FROM library_page_reviews r
     JOIN library_page_heads h ON h.project_id=r.project_id AND h.page_id=r.page_id
       AND h.revision=r.base_revision AND h.revision_hash=r.base_hash
     JOIN library_items i ON i.project_id=r.project_id AND i.id=r.page_id
     JOIN library_sources s ON s.project_id=i.project_id AND s.id=i.source_id
     WHERE r.project_id=$1 AND r.page_id=$2 AND r.actor_id=$3
       AND r.base_revision=$4 AND r.base_hash=$5
       AND s.version=r.source_version AND s.kind='web_page'
       AND i.source_id=$6 AND i.kind='page'
       AND ($7::uuid IS NULL OR r.review_id=$7)
     ORDER BY r.review_id LIMIT 1`,
    [
      projectId,
      pageId,
      actorId,
      base.revision,
      base.revisionHash,
      base.sourceId,
      reviewId ?? null,
    ],
  );
  const row = rows[0];
  if (!row) return null;
  const review = row.body;
  const head = PageHeadSchema.safeParse(review.baseHead);
  const capture = PageCaptureRefSchema.safeParse(review.capture);
  if (
    !head.success ||
    head.data.revision !== base.revision ||
    head.data.revisionHash !== base.revisionHash ||
    !capture.success ||
    capture.data.captureId === base.capture.captureId ||
    !Array.isArray(review.regions)
  )
    return conflict("Stored Page review identity mismatch.");
  const earlier = new Map(
    base.groups.flatMap((g) => g.regions.map((r) => [r.id, r] as const)),
  );
  const seen = new Set<string>();
  for (const outcome of review.regions) {
    if (!outcome || typeof outcome !== "object" || seen.has(outcome.regionId))
      return conflict("Stored Page review region mismatch.");
    const region = earlier.get(outcome.regionId);
    if (!region) return conflict("Stored Page review region mismatch.");
    seen.add(outcome.regionId);
    if (outcome.outcome === "missing" || outcome.outcome === "ambiguous") {
      if (
        "confirmation" in outcome ||
        "wordRange" in outcome ||
        "lineBoxes" in outcome
      )
        return conflict("Stored Page review outcome mismatch.");
    } else if (
      outcome.outcome === "carried_over" ||
      outcome.outcome === "remapped"
    ) {
      if (
        region.kind !== "text" ||
        !pageLinesFromSpotlightConfirmation(
          outcome.confirmation,
          capture.data,
        ) ||
        "lineBoxes" in outcome ||
        (outcome.outcome === "remapped" &&
          typeof outcome.confirmation.remapDecisionId !== "string") ||
        (outcome.wordRange !== undefined &&
          (!outcome.wordRange ||
            !Number.isSafeInteger(outcome.wordRange.start) ||
            !Number.isSafeInteger(outcome.wordRange.end) ||
            outcome.wordRange.start < 0 ||
            outcome.wordRange.end < outcome.wordRange.start))
      )
        return conflict("Stored Page review outcome mismatch.");
    } else return conflict("Stored Page review outcome mismatch.");
  }
  if (seen.size !== earlier.size)
    return conflict("Stored Page review region mismatch.");
  // Validate the exact retained receipt without downloading a raster on every
  // metadata poll. The separate raster endpoint verifies the actual bytes.
  const receipt = await tx.query(
    `SELECT capture_id FROM library_page_captures
     WHERE project_id=$1 AND source_id=$2 AND capture_id=$3
       AND source_version=$4 AND raster_digest=$5 AND width=$6 AND height=$7`,
    [
      projectId,
      base.sourceId,
      capture.data.captureId,
      row.source_version,
      capture.data.rasterDigest,
      capture.data.width,
      capture.data.height,
    ],
  );
  if (!receipt.rows.length)
    return conflict("Stored Page review capture mismatch.");
  // Preserve the exact stored body, including independent evidence fields and
  // array order: the confirmation digest binds that body, not a projection.
  return {
    projectId,
    sourceId: base.sourceId,
    pageId,
    reviewId: row.review_id,
    expectedSourceVersion: row.source_version,
    review,
  };
}

export async function getOwnPageReviewRaster(
  tx: Session,
  store: TranscriptObjectStore,
  projectId: string,
  pageId: string,
  actorId: string,
  reviewId: string,
) {
  const own = await getOwnPageReview(tx, projectId, pageId, actorId, reviewId);
  if (!own) return missing();
  return readPageRaster(
    tx,
    store,
    projectId,
    own.sourceId,
    own.review.capture,
    own.expectedSourceVersion,
  );
}

export async function refreshLibraryPage(
  tx: Session,
  store: TranscriptObjectStore,
  projectId: string,
  pageId: string,
  actorId: string,
  input: RefreshPageRequest,
  now: string,
  provider?: PageEvidenceProvider,
) {
  const request = RefreshPageRequestSchema.parse(input);
  await lockWrites(tx, projectId);
  const fingerprint = digest(JSON.stringify({ pageId, request }));
  if (request.action === "save") {
    const prior = await replay(
      tx,
      projectId,
      actorId,
      "refresh",
      request.idempotencyKey,
      fingerprint,
    );
    if (prior) return prior;
  }
  const { rows } = await tx.query<{
    body: RefreshReview;
    source_version: number;
  }>(
    "SELECT body,source_version FROM library_page_reviews WHERE project_id=$1 AND page_id=$2 AND review_id=$3 AND actor_id=$4 FOR UPDATE",
    [projectId, pageId, request.reviewId, actorId],
  );
  const stored = rows[0] ?? missing();
  const consume = () =>
    tx.query(
      "DELETE FROM library_page_reviews WHERE project_id=$1 AND page_id=$2 AND review_id=$3 AND actor_id=$4",
      [projectId, pageId, request.reviewId, actorId],
    );
  if (request.action === "cancel") {
    await consume();
    return { cancelled: true as const };
  }
  const history = await loadPageHistory(tx, projectId, pageId);
  const base = history.revisions.at(-1)!;
  if (
    stored.source_version !== request.expectedSourceVersion ||
    (await lockSource(tx, projectId, base.sourceId)) !==
      request.expectedSourceVersion
  )
    conflict("Source changed.");
  if (
    base.revision !== request.expected.revision ||
    base.revisionHash !== request.expected.revisionHash ||
    base.revision !== stored.body.baseHead.revision ||
    base.revisionHash !== stored.body.baseHead.revisionHash
  )
    conflict("Page head changed.");
  if (!same(request.capture, stored.body.capture)) conflict("Capture changed.");
  await readPageRaster(
    tx,
    store,
    projectId,
    base.sourceId,
    request.capture,
    request.expectedSourceVersion,
  );
  const { review, evidence } = await loadReviewedEvidence(
    tx,
    projectId,
    base,
    request.capture,
    provider,
  );
  if (
    refreshConfirmationDigest(review, request.decisions) !==
    refreshConfirmationDigest(stored.body, request.decisions)
  )
    conflict("Review evidence changed.");
  const assembly = assembleReplacementRegions(
    history,
    stored.body,
    request,
    now,
    evidence,
  );
  if (assembly.status !== "complete") {
    // Retain the canonical refusal reason (including validation precedence)
    // without allowing an incomplete/refused assembly to publish anything.
    const refusal = commitRefresh(history, stored.body, request, now, evidence);
    return conflict(
      "Page refresh refused: " +
        (refusal.ok ? "invalid_review" : refusal.reason),
    );
  }
  const result = assembly.candidate;
  await appendPageRevision(tx, projectId, request.expected, result.revision);
  await receipt(
    tx,
    projectId,
    actorId,
    "refresh",
    request.idempotencyKey,
    fingerprint,
    result.revision,
  );
  await consume();
  return item(projectId, result.revision);
}
