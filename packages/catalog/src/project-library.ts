import {
  claimPdfPreparation,
  mayRenderPdfPreparation,
  finishPdfPreparation,
  readPdfPreparationStatus,
  readPdfPreparationThumbnail,
  changePdfPreparation,
  type PdfPreparationResult,
} from "./pdf-preparation.ts";
import type { PdfPreparationAction } from "@research-video/contracts";
import { readSourceReason, writeSourceReason } from "./source-reason.ts";
import {
  insertPdfAsset,
  pdfDigest,
  readPdfAsset,
  readPdfDocumentRow,
  readPdfPageRow,
  assertPdfPagePicture,
  retainQualifiedPdfObservation,
  publishPdfQuoteRevision,
  findPdfQuoteRepresentation,
  readPdfQuoteRepresentationAssets,
} from "./library-pdf-assets.ts";
import {
  createLibraryPage,
  setPendingPageCapture,
  discardPendingPageCapture,
  preparePageRefresh,
  refreshLibraryPage,
  editLibraryPage,
  getPage,
  getOwnPageReview,
  getOwnPageReviewRaster,
  getPageRevision,
  listPages,
  retainPageRaster,
  readPageRaster,
  readPageCaptureMetadata,
  type ConfirmedPageRaster,
} from "./library-pages.ts";
import type { QualifiedPdfPageGeometry } from "@research-video/contracts/research-pdf-page-manifest";
import type {
  CreatePageRequest,
  SetPendingPageCapture,
  DiscardPendingPageCapture,
  EditPageRequest,
  PreparePageRefresh,
  RefreshPageRequest,
} from "@research-video/contracts/page-library";
import type { PageEvidenceProvider } from "./page-evidence.ts";
import { createHash, randomUUID } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import { AuthorizationError, requirePermission } from "@research-video/auth";
import {
  AudioAssetManifestSchema,
  AudioWaveformDetailSchema,
  AudioSpeechTranscriptSchema,
  AudioTranscriptClaimRequestSchema,
  AudioTranscriptLeaseSchema,
  AudioTranscriptCompletionSchema,
  type AudioTranscriptIdentity,
  type AudioTranscriptLease,
  type AudioTranscriptCompletion,
  CreateItemRequestSchema,
  PdfQuoteRequestSchema,
  PdfTypedQuoteRequestSchema,
  PdfRemoveRequestSchema,
  type PdfTypedQuoteRequest,
  PdfPageNumberSchema,
  PdfQuotePageSummarySchema,
  type PdfQuoteRequest,
  CreateSourceRequestSchema,
  LibrarySourceSchema,
  LibraryItemSchema,
  LibrarySeenResponseSchema,
  LocalVideoTranscriptSchema,
  LocalVideoDimensionsRepairSchema,
  type LocalVideoDimensionsRepair,
  localFileRegistrationKey,
  sameLocalFile,
  type AudioAssetManifest,
  type LibraryItem,
  type LibrarySource,
  type LocalVideoTranscript,
  type AuthenticatedActor,
  type ProjectRole,
  type CreateSourceRequest,
  type CreateItemRequest,
  type CreateSourceDiscussionComment,
  type UpdateSourceRequest,
  UpdateSourceReasonRequestSchema,
  type UpdateSourceReasonRequest,
  type UpdateItemRequest,
  type CreateTranscriptClipItemRequest,
  type CatalogKnownRows,
  type ItemListQuery,
  type LibraryEntryQuery,
  type ItemSnapshotQuery,
  type SourceListQuery,
  type CreateClipCandidateRequest,
  type ClipCandidate,
  type StillAssetManifest,
  StillProvenanceUrlSchema,
  type StillAssetRole,
  type StillContent,
  type StillUpload,
  ExtensionCaptureRequestSchema,
  type ExtensionCaptureRequest,
  CaptureAnnotationSchema,
  type CaptureAnnotation,
  savedPageExcerpt,
  type SavedPage,
  type SavedPageQuoteRequest,
  type SavedPageQuoteUpdate,
  type SavedPageWordRange,
} from "@research-video/contracts";
import type { SqlDatabase } from "@research-video/db-cloud";
import type { TranscriptObjectStore } from "@research-video/storage";
import {
  insertStillAssets,
  keepStillAssets,
  readStillManifest,
  readStillObject,
  type StillImages,
} from "./library-still-assets.ts";
import {
  claimAudioTranscriptJob,
  renewAudioTranscriptJob,
  completeAudioTranscriptJob,
  readAudioTranscriptStatus,
} from "./library-audio-transcript-jobs.ts";
import {
  audioDigest,
  insertAudioReference,
  keepAudioAsset,
  readAudioPlayback,
  readAudioReference,
} from "./library-audio-assets.ts";
import {
  keepLocalFileAsset,
  readLocalFileAsset,
  type LocalFileAssetRole,
} from "./library-local-file-assets.ts";
import {
  assertReferencePictureOwner,
  checkReferencePictureRevision,
  keepReferencePictureAssets,
  readReferencePictureManifest,
  readReferencePictureObject,
  replaceReferencePictureRows,
  type ReferencePictureOwnerKind,
} from "./library-reference-pictures.ts";
import {
  extensionCaptureFingerprint,
  hasPassageRectangles,
  insertExtensionCaptureAssets,
  keepExtensionCaptureAssets,
  readExtensionCaptureAsset,
  readExtensionCaptureReceipt,
  type ExtensionCaptureAssetRole,
  type ExtensionCaptureReceipt,
  type ExtensionCaptureRasters,
} from "./extension-assets.ts";
import {
  findSavedPageForCapture,
  findSavedPageQuote,
  putSavedPageQuote,
  insertSavedPage,
  keepSavedPageObjects,
  listSavedPages,
  prepareSavedPage,
  readSavedPage,
  readSavedPageStrip,
  readSavedPageWords,
  removeSavedPageObjects,
  type VerifiedSavedPage,
} from "./saved-pages.ts";
import {
  CatalogConflictError,
  CatalogItemExportedError,
  CatalogItemInUseError,
  CatalogItemUseUnknownError,
  CatalogNotFoundError,
  editorialConflict,
} from "./catalog-errors.ts";
import {
  readLibrarySource,
  readLibraryItemRow,
  readLibraryImportOrigin,
  readLibraryEntry,
  readLibraryQuoteLocation,
  listLibrarySources,
  lookupLibraryYouTubeSources,
  readLibrarySourceChanges,
  readLibraryItemChanges,
  readLibrarySourceSnapshot,
  readLibraryItemSnapshot,
  readLibraryItemCount,
  readLibrarySourceCounts,
  listLibraryItems,
} from "./library-queries.ts";
import {
  addTopics,
  addSourceTopics,
  normalizeTagName,
  readSourceTopics,
} from "./topics.ts";
import {
  readEffectiveProjectRole,
  type HostedProjectAuthority,
} from "./project-authority.ts";
import {
  articleIdentity,
  canonicalWebLink,
  findArticle,
  lockSourceIdentity,
} from "./library-web-source.ts";

type Session = Pick<SqlDatabase, "query">;
type Actor = AuthenticatedActor;

function createRetry(
  request: CreateSourceRequest | CreateItemRequest,
  namespace?: string,
) {
  return request.idempotencyKey === undefined
    ? undefined
    : {
        key: request.idempotencyKey,
        fingerprint: createHash("sha256")
          .update(
            namespace === undefined
              ? JSON.stringify(request)
              : JSON.stringify([namespace, request]),
          )
          .digest("hex"),
      };
}

// This is the original URL-only creation shape, including schema ordering.
function pdfUrlSource(url: string, key: string, pageCount: number) {
  return CreateSourceRequestSchema.parse({
    kind: "pdf",
    idempotencyKey: key,
    bibliography: { url: { value: url, state: "automatic" } },
    details: { pageCount },
  });
}

async function findCreateReceipt(
  tx: Session,
  table: "library_sources" | "library_items",
  projectId: string,
  actorId: string,
  key: string,
) {
  const actorColumn =
    table === "library_sources" ? "create_actor_id" : "created_by";
  const reuseReceipts =
    table === "library_sources"
      ? `UNION ALL SELECT source_id,create_fingerprint,'reused' AS disposition FROM library_source_reuse_receipts
         WHERE project_id=$1 AND actor_id=$2 AND idempotency_key=$3`
      : "";
  const result = await tx.query<{
    id: string;
    create_fingerprint: string;
    disposition: "created" | "reused";
  }>(
    `SELECT id,create_fingerprint,'created' AS disposition FROM ${table}
     WHERE project_id=$1 AND ${actorColumn}=$2 AND create_idempotency_key=$3
     ${reuseReceipts}`,
    [projectId, actorId, key],
  );
  return result.rows[0];
}

async function readCreateReceipt(
  tx: Session,
  table: "library_sources" | "library_items",
  projectId: string,
  actorId: string,
  retry: ReturnType<typeof createRetry>,
) {
  if (!retry) return undefined;
  const existing = await findCreateReceipt(
    tx,
    table,
    projectId,
    actorId,
    retry.key,
  );
  if (existing && existing.create_fingerprint !== retry.fingerprint)
    throw new CatalogConflictError(
      "This idempotency key was already used for a different request.",
    );
  return existing;
}

async function readCreateReplay(...args: Parameters<typeof readCreateReceipt>) {
  return (await readCreateReceipt(...args))?.id;
}

type PreparedPdfCropPage = {
  document: Awaited<ReturnType<typeof readPdfDocumentRow>>;
  page: number;
  bytes: Uint8Array;
  geometry: QualifiedPdfPageGeometry | null;
};

type StillPublication = {
  /** A still cut from a PDF page may go without a caption. */
  metadata: Omit<StillUpload, "title"> & { title?: string | undefined };
  source: { create: CreateSourceRequest } | { id: string };
  provenance: StillAssetManifest["provenance"];
  images: StillImages;
  pdfCropPage?: PreparedPdfCropPage;
  savedAt?: string;
};

// Keep the pre-existing serialization order, including omitted optional fields.
function stillCreateRetry(
  metadata: StillPublication["metadata"],
  provenance: StillPublication["provenance"],
  sourceId?: string,
) {
  const {
    kind,
    crop,
    parentItemId,
    inputSha256,
    sourceUrl,
    capturePicture,
    pageUrl,
    pdfPage,
  } = provenance;
  return {
    key: metadata.idempotencyKey,
    fingerprint: createHash("sha256")
      .update(
        JSON.stringify({
          metadata,
          kind,
          crop,
          parentItemId,
          inputSha256,
          url: kind === "url" ? sourceUrl : undefined,
          sourceId,
          ...(capturePicture ? { capturePicture, pageUrl } : {}),
          ...(pdfPage ? { pdfPage } : {}),
        }),
      )
      .digest("hex"),
  };
}

async function validateAudioSelection(
  tx: Session,
  projectId: string,
  sourceId: string,
  content: Extract<LibraryItem, { kind: "audio" }>["content"],
) {
  const ref = await readAudioReference(tx, projectId, sourceId);
  if (!ref) return;
  if (!content.title || content.endMs > ref.manifest.durationMs)
    throw new CatalogConflictError(
      "Name the selection and keep its in and out within the source duration.",
    );
}

async function readLocalVideoTranscript(
  tx: Session,
  projectId: string,
  sourceId: string,
) {
  const {
    rows: [row],
  } = await tx.query<{ transcript: unknown }>(
    `SELECT transcript FROM library_local_video_transcripts WHERE project_id=$1 AND source_id=$2`,
    [projectId, sourceId],
  );
  return row ? LocalVideoTranscriptSchema.parse(row.transcript) : null;
}

async function resolveLocalVideoClipContent(
  tx: Session,
  source: LibrarySource,
  content: Extract<LibraryItem, { kind: "clip" }>["content"],
) {
  const localVideo =
    source.kind === "local_video" &&
    "localFile" in source.details &&
    source.details.localFile;
  if (
    localVideo &&
    (!("durationMs" in source.details) ||
      content.endMs > (source.details.durationMs ?? 0))
  )
    throw new CatalogConflictError(
      "Keep the clip within the original video duration.",
    );
  const selection = content.transcriptSelection;
  if (!selection) return content;
  if (
    !localVideo ||
    !content.text ||
    selection.startMs < content.startMs ||
    selection.endMs > content.endMs
  )
    throw new CatalogConflictError(
      "Keep the transcript selection within the local video clip.",
    );
  const transcript = await readLocalVideoTranscript(
    tx,
    source.projectId,
    source.id,
  );
  if (!transcript || !sameLocalFile(localVideo, transcript.original))
    throw new CatalogConflictError(
      "The selection does not match the saved video transcript.",
    );

  // Selection timing is cue-level: only complete, contained cues are evidence.
  const cues = transcript.segments.filter(
    (cue) => cue.startMs >= selection.startMs && cue.endMs <= selection.endMs,
  );
  if (
    !cues.some(({ startMs }) => startMs === selection.startMs) ||
    !cues.some(({ endMs }) => endMs === selection.endMs)
  )
    throw new CatalogConflictError(
      "The selection does not match the saved video transcript.",
    );

  const text = cues.map((cue) => cue.text.trim()).join(" ");
  if (!text || text.length > 100_000)
    throw new CatalogConflictError(
      "The saved transcript excerpt is empty or too long.",
    );

  return { ...content, text };
}

function automatic<T>(value: T) {
  return { value, state: "automatic" as const };
}

function sameSite(left: string, right: string) {
  const hostname = (value: string) =>
    new URL(value).hostname.replace(/^www\./u, "").toLowerCase();
  return hostname(left) === hostname(right);
}

function captureSourceRequest(
  input: ExtensionCaptureRequest,
): CreateSourceRequest {
  if (input.kind === "audio") {
    return CreateSourceRequestSchema.parse({
      kind: "audio",
      idempotencyKey: input.requestId,
      bibliography: {
        ...(input.title ? { title: automatic(input.title) } : {}),
        url: automatic(input.url),
      },
      details: {},
    });
  }

  const metadata = input.metadata;
  const canonicalUrl =
    metadata.url && sameSite(metadata.url, input.url)
      ? metadata.url
      : input.url;
  return CreateSourceRequestSchema.parse({
    kind: "web_page",
    idempotencyKey: input.requestId,
    bibliography: {
      ...(metadata.title ? { title: automatic(metadata.title) } : {}),
      ...(metadata.authors ? { authors: automatic(metadata.authors) } : {}),
      ...(metadata.publication
        ? { publication: automatic(metadata.publication) }
        : {}),
      ...(metadata.date ? { date: automatic(metadata.date) } : {}),
      url: automatic(canonicalUrl),
    },
    details: {
      submittedUrl: input.url,
      extraction: input.articleText
        ? { status: "ready", text: input.articleText }
        : { status: "failed", reason: "no_article" },
    },
  });
}

function capturePageUrl(input: ExtensionCaptureRequest) {
  return input.kind === "audio" ? input.pageUrl : input.url;
}

function captureItemRequest(
  input: Extract<ExtensionCaptureRequest, { kind: "quote" }>,
  sourceId: string,
): CreateItemRequest {
  return CreateItemRequestSchema.parse({
    kind: "quote",
    sourceId,
    idempotencyKey: input.requestId,
    notes: input.notes,
    topics: input.topics,
    content: {
      text: input.quote.text,
      ...(input.quote.speaker ? { speaker: input.quote.speaker } : {}),
      ...(input.quote.speakerTitle
        ? { speakerTitle: input.quote.speakerTitle }
        : {}),
      ...(input.quote.surroundingWords
        ? { surroundingWords: input.quote.surroundingWords }
        : {}),
      ...(input.quote.highlight ? { highlight: input.quote.highlight } : {}),
    },
  });
}

async function insertLibrarySource(
  tx: Session,
  projectId: string,
  id: string,
  actorId: string,
  now: string,
  input: CreateSourceRequest,
  retry?: ReturnType<typeof createRetry>,
) {
  const rawUrl =
    input.kind === "web_page" ? input.bibliography.url?.value : undefined;
  const link = rawUrl === undefined ? undefined : canonicalWebLink(rawUrl);
  // The catalog clock, not the database's, dates a new source (as for items).
  const { rows } = await tx.query(
    `INSERT INTO library_sources(
      project_id,id,kind,source_identity,bibliography,details,
      create_actor_id,create_idempotency_key,create_fingerprint,
      created_at,recent_sort_at,added_by,web_url_raw,web_url_canonical,web_url_sha256
    ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10,$11,$12,$13,$14) ON CONFLICT DO NOTHING RETURNING id`,
    [
      projectId,
      id,
      input.kind,
      input.sourceIdentity ? JSON.stringify(input.sourceIdentity) : null,
      JSON.stringify(input.bibliography),
      JSON.stringify(input.details),
      retry ? actorId : null,
      retry?.key ?? null,
      retry?.fingerprint ?? null,
      now,
      actorId,
      link?.raw ?? null,
      link?.canonical ?? null,
      link?.digest ?? null,
    ],
  );
  return rows.length > 0;
}

async function insertLibraryItem(
  tx: Session,
  projectId: string,
  id: string,
  actorId: string,
  now: string,
  input: CreateItemRequest,
  retry: ReturnType<typeof createRetry>,
) {
  const { rows } = await tx.query(
    `INSERT INTO library_items(
      id,project_id,source_id,kind,content,notes,created_by,created_at,updated_at,
      create_idempotency_key,create_fingerprint
    ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8,$9,$10)
    ON CONFLICT(project_id,created_by,create_idempotency_key) DO NOTHING RETURNING id`,
    [
      id,
      projectId,
      input.sourceId,
      input.kind,
      JSON.stringify(input.content),
      input.notes,
      actorId,
      now,
      retry?.key ?? null,
      retry?.fingerprint ?? null,
    ],
  );
  if (!rows.length) return false;
  await addTopics(tx, false, projectId, id, input.topics, now);
  return true;
}

// Use the transaction's actual query handle in embedded mode. Independent
// requests must never contribute statements to another request's transaction.
export function catalogTransaction<T>(
  db: SqlDatabase,
  work: (tx: Session) => Promise<T>,
): Promise<T> {
  if (db.withTransaction) return db.withTransaction(() => work(db));
  return (db as PGlite).transaction(work);
}

export class ProjectLibrary {
  constructor(
    private readonly db: SqlDatabase,
    private readonly store: TranscriptObjectStore,
    private readonly now: () => Date,
    private readonly authorizeRead: (
      actor: Actor,
      projectId: string,
    ) => Promise<void>,
    private readonly logClip: (
      actor: Actor,
      projectId: string,
      input: CreateClipCandidateRequest,
      sourceId: string,
      publication?: CreateTranscriptClipItemRequest["publication"],
    ) => Promise<ClipCandidate>,
    private readonly hostedAuthority?: HostedProjectAuthority,
  ) {}

  async getSource(actor: Actor, projectId: string, id: string) {
    await this.authorizeRead(actor, projectId);
    return readLibrarySource(this.db, projectId, id);
  }
  async getSourceReason(actor: Actor, projectId: string, id: string) {
    await this.authorizeRead(actor, projectId);
    return readSourceReason(this.db, projectId, id);
  }
  async updateSourceReason(
    actor: Actor,
    projectId: string,
    id: string,
    input: UpdateSourceReasonRequest,
  ) {
    return this.write(actor, projectId, async (tx) => {
      const { reason, expectedReasonVersion } =
        UpdateSourceReasonRequestSchema.parse(input);
      return writeSourceReason(
        tx,
        projectId,
        id,
        actor.userId,
        reason,
        expectedReasonVersion,
      );
    });
  }
  async listSources(actor: Actor, projectId: string, input: SourceListQuery) {
    await this.authorizeRead(actor, projectId);
    return listLibrarySources(this.db, projectId, input);
  }
  async lookupYouTubeSources(actor: Actor, projectId: string, videoId: string) {
    await this.authorizeRead(actor, projectId);
    return lookupLibraryYouTubeSources(this.db, projectId, videoId);
  }
  // Same write admission as the capture itself; this lookup never creates a
  // source or receipt and returns only project-local identifiers, topics and quote count.
  async lookupCaptureSource(
    actor: Actor,
    projectId: string,
    kind: "page" | "pdf",
    url: string,
  ) {
    return this.write(actor, projectId, async (tx) => {
      const address = new URL(url);
      address.hash = "";
      const sourceId =
        kind === "page"
          ? await findArticle(tx, projectId, articleIdentity(url))
          : (
              await tx.query<{ id: string }>(
                `SELECT s.id FROM library_sources s
             JOIN library_pdf_documents d ON (d.project_id,d.source_id)=(s.project_id,s.id)
             WHERE s.project_id=$1 AND s.kind='pdf' AND s.bibliography->'url'->>'value'=$2
             ORDER BY s.created_at,s.id LIMIT 1`,
                [projectId, address.href],
              )
            ).rows[0]?.id;
      const quoteCount = sourceId
        ? ((
            await tx.query<{ count: number }>(
              "SELECT count(*)::integer AS count FROM library_items WHERE project_id=$1 AND source_id=$2 AND kind='quote'",
              [projectId, sourceId],
            )
          ).rows[0]?.count ?? 0)
        : 0;
      const topics = sourceId
        ? await readSourceTopics(tx, projectId, sourceId)
        : [];
      return {
        sourceId: sourceId ?? null,
        quoteCount,
        ...(topics.length ? { topics } : {}),
      };
    });
  }
  async captureTopics(
    actor: Actor,
    projectId: string,
    search: string,
    expanded = false,
  ) {
    return this.write(actor, projectId, async (tx) => {
      const result = await tx.query<{ name: string }>(
        `SELECT t.name FROM clip_tags t
         LEFT JOIN project_library_item_topics it ON it.tag_id=t.id
         LEFT JOIN project_library_items i ON i.id=it.item_id AND i.project_id=t.project_id
         WHERE t.project_id=$1 AND ($2='' OR strpos(t.normalized_name,$2)>0)
         GROUP BY t.id,t.project_id,t.name,t.normalized_name,t.created_at
         ORDER BY (t.normalized_name=$2) DESC,
           GREATEST(COALESCE(max(i.updated_at),t.created_at),
             (SELECT max(st.used_at) FROM library_source_topics st WHERE st.project_id=t.project_id AND st.tag_id=t.id),
             (SELECT max(mt.used_at) FROM youtube_source_moment_topics mt WHERE mt.project_id=t.project_id AND mt.tag_id=t.id))
           DESC,t.normalized_name,t.id
         LIMIT $3`,
        [
          projectId,
          search.trim().normalize("NFKC").toLocaleLowerCase("en-US"),
          search || expanded ? 50 : 4,
        ],
      );
      return result.rows.map(({ name }) => name);
    });
  }
  async sourceChanges(
    actor: Actor,
    projectId: string,
    query: SourceListQuery,
    known: CatalogKnownRows,
  ) {
    await this.authorizeRead(actor, projectId);
    return readLibrarySourceChanges(this.db, projectId, query, known);
  }
  async sourceSnapshot(actor: Actor, projectId: string) {
    await this.authorizeRead(actor, projectId);
    return readLibrarySourceSnapshot(this.db, projectId);
  }
  async itemSnapshot(
    actor: Actor,
    projectId: string,
    query: ItemSnapshotQuery,
  ) {
    await this.authorizeRead(actor, projectId);
    return readLibraryItemSnapshot(this.db, projectId, query, actor.userId);
  }
  async sourceCounts(actor: Actor, projectId: string) {
    await this.authorizeRead(actor, projectId);
    return readLibrarySourceCounts(this.db, projectId);
  }
  async itemCount(actor: Actor, projectId: string, includePages = false) {
    await this.authorizeRead(actor, projectId);
    return readLibraryItemCount(this.db, projectId, includePages);
  }
  async sourceDiscussionCounts(
    actor: Actor,
    projectId: string,
    sourceIds: string[],
  ) {
    await this.authorizeRead(actor, projectId);
    const member = await readEffectiveProjectRole(
      this.db,
      actor,
      projectId,
      undefined,
    );
    const { rows } = await this.db.query<{
      source_id: string;
      total: number;
      unread: number;
    }>(
      `SELECT c.source_id, count(*)::integer AS total,
          count(*) FILTER (WHERE c.author_id <> $3 AND r.reader_id IS NULL)::integer AS unread
       FROM source_discussion_comments c
       LEFT JOIN source_discussion_reads r
         ON (r.project_id,r.source_id,r.comment_id,r.reader_id)=(c.project_id,c.source_id,c.id,$3)
       WHERE c.project_id=$1 AND c.source_id=ANY($2::uuid[])
       GROUP BY c.source_id`,
      [projectId, sourceIds, actor.userId],
    );
    return Object.fromEntries(
      rows.map(({ source_id, total, unread }) => [
        source_id,
        { total, unread: member ? unread : 0 },
      ]),
    );
  }

  async sourceDiscussion(
    actor: Actor,
    projectId: string,
    sourceId: string,
    offset: number,
  ) {
    await this.getSource(actor, projectId, sourceId);
    const member = await readEffectiveProjectRole(
      this.db,
      actor,
      projectId,
      undefined,
    );
    const result = await this.db.query<{
      id: string;
      author_name: string;
      body: string;
      created_at: Date | string;
      unread: boolean;
    }>(
      `SELECT c.id, u.display_name AS author_name, c.body, c.created_at,
          (c.author_id <> $3 AND r.reader_id IS NULL) AS unread
       FROM source_discussion_comments c
       JOIN users u ON u.id=c.author_id
       LEFT JOIN source_discussion_reads r
         ON (r.project_id,r.source_id,r.comment_id,r.reader_id)=(c.project_id,c.source_id,c.id,$3)
       WHERE c.project_id=$1 AND c.source_id=$2
       ORDER BY c.created_at, c.id LIMIT 51 OFFSET $4`,
      [projectId, sourceId, actor.userId, offset],
    );
    const role = await readEffectiveProjectRole(
      this.db,
      actor,
      projectId,
      this.hostedAuthority,
    );
    return {
      comments: result.rows.slice(0, 50).map((row) => ({
        id: row.id,
        authorName: row.author_name || "Project member",
        body: row.body,
        createdAt: new Date(row.created_at).toISOString(),
        unread: Boolean(member && row.unread),
      })),
      more: result.rows.length > 50,
      canReply: Boolean(role && role !== "viewer"),
    };
  }

  async addSourceDiscussionComment(
    actor: Actor,
    projectId: string,
    sourceId: string,
    input: CreateSourceDiscussionComment,
  ) {
    return this.write(actor, projectId, async (tx) => {
      const source = await readLibrarySource(tx, projectId, sourceId);
      if (source.kind !== "youtube" && source.kind !== "web_page")
        throw new CatalogConflictError(
          "This source kind does not support discussion.",
        );
      await tx.query(
        `INSERT INTO source_discussion_comments(project_id, source_id, id, author_id, body, created_at)
         VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
        [
          projectId,
          sourceId,
          input.id,
          actor.userId,
          input.body,
          this.now().toISOString(),
        ],
      );
      const { rows } = await tx.query<{ id: string }>(
        `SELECT id FROM source_discussion_comments
         WHERE (project_id,source_id,id,author_id,body)=($1,$2,$3,$4,$5)`,
        [projectId, sourceId, input.id, actor.userId, input.body],
      );
      if (!rows[0])
        throw new CatalogConflictError(
          "This comment identity has already been used.",
        );
      return rows[0];
    });
  }

  async readSourceDiscussionComments(
    actor: Actor,
    projectId: string,
    sourceId: string,
    commentIds: string[],
  ) {
    await this.getSource(actor, projectId, sourceId);
    await catalogTransaction(this.db, async (tx) => {
      requirePermission(
        await readEffectiveProjectRole(tx, actor, projectId, undefined, true),
        "read",
      );
      await tx.query(
        `INSERT INTO source_discussion_reads(project_id,source_id,comment_id,reader_id)
       SELECT project_id, source_id, id, $3 FROM source_discussion_comments
       WHERE project_id=$1 AND source_id=$2 AND id=ANY($4::uuid[]) AND author_id<>$3
       ON CONFLICT DO NOTHING`,
        [projectId, sourceId, actor.userId, commentIds],
      );
    });
    return this.sourceDiscussionCounts(actor, projectId, [sourceId]);
  }

  async retainPageCapture(
    actor: Actor,
    projectId: string,
    sourceId: string,
    expectedSourceVersion: number,
    raster: ConfirmedPageRaster,
  ) {
    return this.write(actor, projectId, (tx) =>
      retainPageRaster(
        tx,
        this.store,
        projectId,
        sourceId,
        actor.userId,
        expectedSourceVersion,
        raster,
        this.now().toISOString(),
      ),
    );
  }
  async createPage(
    actor: Actor,
    projectId: string,
    sourceId: string,
    input: CreatePageRequest,
  ) {
    return this.write(actor, projectId, (tx) =>
      createLibraryPage(
        tx,
        this.store,
        projectId,
        sourceId,
        actor.userId,
        input,
        this.now().toISOString(),
      ),
    );
  }
  async editPage(
    actor: Actor,
    projectId: string,
    pageId: string,
    input: EditPageRequest,
  ) {
    return this.write(actor, projectId, (tx) =>
      editLibraryPage(
        tx,
        this.store,
        projectId,
        pageId,
        actor.userId,
        input,
        this.now().toISOString(),
      ),
    );
  }
  async setPendingPageCapture(
    actor: Actor,
    projectId: string,
    pageId: string,
    input: SetPendingPageCapture,
  ) {
    return this.write(actor, projectId, (tx) =>
      setPendingPageCapture(tx, this.store, projectId, pageId, input),
    );
  }
  async discardPendingPageCapture(
    actor: Actor,
    projectId: string,
    pageId: string,
    input: DiscardPendingPageCapture,
  ) {
    return this.write(actor, projectId, (tx) =>
      discardPendingPageCapture(tx, projectId, pageId, input),
    );
  }
  async preparePageRefresh(
    actor: Actor,
    projectId: string,
    pageId: string,
    input: PreparePageRefresh,
    provider?: PageEvidenceProvider,
  ) {
    return this.write(actor, projectId, (tx) =>
      preparePageRefresh(
        tx,
        this.store,
        projectId,
        pageId,
        actor.userId,
        input,
        provider,
      ),
    );
  }
  async refreshPage(
    actor: Actor,
    projectId: string,
    pageId: string,
    input: RefreshPageRequest,
    provider?: PageEvidenceProvider,
  ) {
    return this.write(actor, projectId, (tx) =>
      refreshLibraryPage(
        tx,
        this.store,
        projectId,
        pageId,
        actor.userId,
        input,
        this.now().toISOString(),
        provider,
      ),
    );
  }
  async getOwnPageReview(actor: Actor, projectId: string, pageId: string) {
    await this.authorizeRead(actor, projectId);
    return getOwnPageReview(this.db, projectId, pageId, actor.userId);
  }
  async getOwnPageReviewRaster(
    actor: Actor,
    projectId: string,
    pageId: string,
    reviewId: string,
  ) {
    await this.authorizeRead(actor, projectId);
    return getOwnPageReviewRaster(
      this.db,
      this.store,
      projectId,
      pageId,
      actor.userId,
      reviewId,
    );
  }
  async getPage(actor: Actor, projectId: string, pageId: string) {
    await this.authorizeRead(actor, projectId);
    return getPage(this.db, projectId, pageId);
  }
  async listPages(actor: Actor, projectId: string, input: unknown) {
    await this.authorizeRead(actor, projectId);
    return listPages(this.db, projectId, input);
  }
  async getSourcePageWithCaptureMetadata(
    actor: Actor,
    projectId: string,
    sourceId: string,
  ) {
    const [page] = await this.listPages(actor, projectId, {
      sourceId,
      limit: 1,
    });
    if (!page) return null;
    // Use the returned immutable receipt even if the head advances meanwhile.
    // The source filter and validated revision must agree before the lookup.
    if (page.sourceId !== sourceId)
      throw new CatalogNotFoundError("Page not found.");
    const captureMetadata = await readPageCaptureMetadata(
      this.db,
      projectId,
      sourceId,
      page.revision.capture,
    );
    return { ...page, captureMetadata };
  }
  async getPageRevision(
    actor: Actor,
    projectId: string,
    pageId: string,
    revision: number,
    hash?: string,
  ) {
    await this.authorizeRead(actor, projectId);
    const native = await findPdfQuoteRepresentation(
      this.db,
      projectId,
      pageId,
      revision,
      hash,
    );
    if (native && !hash)
      throw new CatalogNotFoundError("Exact PDF Page revision hash required.");
    return (
      native?.revision ??
      getPageRevision(this.db, projectId, pageId, revision, hash)
    );
  }
  async getPageRaster(
    actor: Actor,
    projectId: string,
    pageId: string,
    revision: number,
    hash?: string,
  ) {
    await this.authorizeRead(actor, projectId);
    const native = await findPdfQuoteRepresentation(
      this.db,
      projectId,
      pageId,
      revision,
      hash,
    );
    if (native) {
      if (!hash)
        throw new CatalogNotFoundError(
          "Exact PDF Page revision hash required.",
        );
      const { raster } = await readPdfQuoteRepresentationAssets(
        this.db,
        this.store,
        projectId,
        native,
        "raster",
      );
      await this.authorizeRead(actor, projectId);
      return raster;
    }
    const rev = await getPageRevision(
      this.db,
      projectId,
      pageId,
      revision,
      hash,
    );
    return readPageRaster(
      this.db,
      this.store,
      projectId,
      rev.sourceId,
      rev.capture,
    );
  }
  async getPagePdfRepresentationDigest(
    actor: Actor,
    projectId: string,
    pageId: string,
    revision: number,
    revisionHash: string,
  ) {
    await this.authorizeRead(actor, projectId);
    const native = await findPdfQuoteRepresentation(
      this.db,
      projectId,
      pageId,
      revision,
      revisionHash,
    );
    // A missing representation is not permission to substitute a different
    // revision. Only an existing exact ordinary Page can return no digest.
    if (!native)
      await getPageRevision(this.db, projectId, pageId, revision, revisionHash);
    return { manifestDigest: native?.manifestDigest ?? null };
  }
  // Separate negotiated endpoints; old Page/PNG responses remain unchanged.
  async getPdfQuoteRepresentation(
    actor: Actor,
    projectId: string,
    pageId: string,
    expected:
      | { sourceId: string }
      | { revision: number; revisionHash: string; manifestDigest: string },
    artifactId?: string,
  ) {
    await this.authorizeRead(actor, projectId);
    const native = await findPdfQuoteRepresentation(
      this.db,
      projectId,
      pageId,
      "revision" in expected ? expected.revision : undefined,
      "revision" in expected ? expected.revisionHash : undefined,
    );
    if (
      !native ||
      ("sourceId" in expected
        ? expected.sourceId !== native.revision.sourceId
        : expected.manifestDigest !== native.manifestDigest) ||
      (artifactId !== undefined &&
        artifactId !== native.manifest.pdf.artifactId)
    )
      throw new CatalogNotFoundError(
        "Exact PDF page representation not found.",
      );
    const assets = await readPdfQuoteRepresentationAssets(
      this.db,
      this.store,
      projectId,
      native,
      "both",
    );
    // Project permission and exact quote scope are not cache grants.
    await this.authorizeRead(actor, projectId);
    const current = await findPdfQuoteRepresentation(
      this.db,
      projectId,
      pageId,
      native.revision.revision,
      native.revision.revisionHash,
    );
    if (!current || current.manifestDigest !== native.manifestDigest)
      throw new CatalogNotFoundError(
        "Exact PDF page representation not found.",
      );
    return {
      manifest: native.manifest,
      manifestDigest: native.manifestDigest,
      original: assets.original!,
    };
  }
  async getItem(actor: Actor, projectId: string, id: string) {
    await this.authorizeRead(actor, projectId);
    return (await readLibraryItemRow(this.db, projectId, id)).item;
  }
  async resolveImportOrigin(actor: Actor, projectId: string, id: string) {
    await this.authorizeRead(actor, projectId);
    return readLibraryImportOrigin(this.db, actor.userId, projectId, id);
  }
  async locateQuote(
    actor: Actor,
    projectId: string,
    id: string,
    includePages = false,
  ) {
    await this.authorizeRead(actor, projectId);
    return readLibraryQuoteLocation(this.db, projectId, id, includePages);
  }
  async markLibrarySeen(actor: Actor, projectId: string) {
    await this.authorizeRead(actor, projectId);
    // Insert first so simultaneous first visits serialize on the unique key.
    // Subsequent visits lock the existing marker until its replacement commits.
    return catalogTransaction(this.db, async (tx) => {
      // A concurrent membership removal cannot commit between this read
      // authorization and the marker write. No project write role is required.
      requirePermission(
        await readEffectiveProjectRole(tx, actor, projectId, undefined, true),
        "read",
      );
      const key = [projectId, actor.userId];
      const initial = this.now().toISOString();
      const inserted = await tx.query(
        `INSERT INTO library_member_seen(project_id,user_id,seen_at)
         VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING seen_at`,
        [...key, initial],
      );
      if (inserted.rows.length)
        return LibrarySeenResponseSchema.parse({
          previousSeenAt: null,
          seenAt: initial,
        });
      const {
        rows: [previous],
      } = await tx.query<{ seen_at: Date | string }>(
        `SELECT seen_at FROM library_member_seen
         WHERE project_id=$1 AND user_id=$2 FOR UPDATE`,
        key,
      );
      if (!previous) throw new Error("Library visit marker disappeared.");
      const previousSeenAt = new Date(previous.seen_at).toISOString();
      const seenAt = new Date(
        Math.max(Date.parse(previousSeenAt), this.now().getTime()),
      ).toISOString();
      await tx.query(
        `UPDATE library_member_seen SET seen_at=$3 WHERE project_id=$1 AND user_id=$2`,
        [...key, seenAt],
      );
      return LibrarySeenResponseSchema.parse({ previousSeenAt, seenAt });
    });
  }
  async listItems(actor: Actor, projectId: string, input: ItemListQuery) {
    await this.authorizeRead(actor, projectId);
    return listLibraryItems(this.db, projectId, input, actor.userId);
  }
  async itemChanges(
    actor: Actor,
    projectId: string,
    query: LibraryEntryQuery,
    known: CatalogKnownRows,
    id?: string,
  ) {
    await this.authorizeRead(actor, projectId);
    const rows = await readLibraryItemChanges(
      this.db,
      projectId,
      query,
      known,
      id,
      actor.userId,
    );
    if (id && !rows.length)
      throw new CatalogNotFoundError("Library item not found.");
    return rows;
  }
  async authorizeReferencePictureWrite(
    actor: Actor,
    projectId: string,
    kind: ReferencePictureOwnerKind,
    ownerId: string,
  ) {
    await this.write(actor, projectId, (tx) =>
      assertReferencePictureOwner(tx, projectId, kind, ownerId),
    );
  }
  async putReferencePicture(
    actor: Actor,
    projectId: string,
    kind: ReferencePictureOwnerKind,
    ownerId: string,
    expectedRevisionId: string | null,
    images: StillImages,
  ) {
    // No object is retained before checking membership and its exact owner.
    await this.authorizeReferencePictureWrite(actor, projectId, kind, ownerId);
    const kept = await keepReferencePictureAssets(
      this.store,
      projectId,
      kind,
      ownerId,
      images,
    );
    return this.write(actor, projectId, async (tx) => {
      await assertReferencePictureOwner(tx, projectId, kind, ownerId, true);
      await replaceReferencePictureRows(
        tx,
        projectId,
        kind,
        ownerId,
        expectedRevisionId,
        kept,
      );
      return readReferencePictureManifest(tx, projectId, kind, ownerId);
    });
  }
  async getReferencePictureManifest(
    actor: Actor,
    projectId: string,
    kind: ReferencePictureOwnerKind,
    ownerId: string,
  ) {
    await this.authorizeRead(actor, projectId);
    await assertReferencePictureOwner(this.db, projectId, kind, ownerId);
    return readReferencePictureManifest(this.db, projectId, kind, ownerId);
  }
  async getReferencePictureObject(
    actor: Actor,
    projectId: string,
    kind: ReferencePictureOwnerKind,
    ownerId: string,
    role: StillAssetRole,
  ) {
    await this.authorizeRead(actor, projectId);
    await assertReferencePictureOwner(this.db, projectId, kind, ownerId);
    return readReferencePictureObject(
      this.db,
      this.store,
      projectId,
      kind,
      ownerId,
      role,
    );
  }
  // #290: remove records only; published object versions are retained forever.
  async deleteReferencePicture(
    actor: Actor,
    projectId: string,
    kind: ReferencePictureOwnerKind,
    ownerId: string,
    expectedRevisionId: string,
  ) {
    return this.write(actor, projectId, async (tx) => {
      await assertReferencePictureOwner(tx, projectId, kind, ownerId, true);
      await checkReferencePictureRevision(
        tx,
        projectId,
        kind,
        ownerId,
        expectedRevisionId,
      );
      await tx.query(
        `DELETE FROM library_reference_pictures
         WHERE project_id=$1 AND owner_kind=$2 AND owner_id=$3`,
        [projectId, kind, ownerId],
      );
    });
  }
  private write<T>(
    actor: Actor,
    projectId: string,
    work: (tx: Session, role: ProjectRole) => Promise<T>,
    lockProjectFirst = false,
  ) {
    return catalogTransaction(this.db, async (tx) => {
      // Audio claims and publication serialize with policy and membership
      // changes using the membership writer's project-before-member order.
      if (lockProjectFirst)
        await tx.query(
          "SELECT id FROM projects WHERE id=$1 FOR NO KEY UPDATE",
          [projectId],
        );
      const role = await readEffectiveProjectRole(
        tx,
        actor,
        projectId,
        this.hostedAuthority,
        true,
        lockProjectFirst,
      );
      requirePermission(role, "write");
      return work(tx, role);
    });
  }
  async createSource(
    actor: Actor,
    projectId: string,
    input: CreateSourceRequest,
  ) {
    return (await this.createSourceWithDisposition(actor, projectId, input))
      .source;
  }
  async createSourceWithDisposition(
    actor: Actor,
    projectId: string,
    input: CreateSourceRequest,
  ) {
    if ("localFile" in input.details && input.details.localFile)
      throw new CatalogConflictError(
        "Register files through their derivative publication route.",
      );
    return this.write(actor, projectId, async (tx) => {
      const retry =
        input.idempotencyKey === undefined
          ? undefined
          : createRetry(CreateSourceRequestSchema.parse(input));
      if (retry || input.kind === "web_page")
        await lockSourceIdentity(tx, projectId);
      const replay = () =>
        readCreateReceipt(
          tx,
          "library_sources",
          projectId,
          actor.userId,
          retry,
        );
      const result = async (id: string, disposition: "created" | "reused") => ({
        source: await readLibrarySource(tx, projectId, id),
        disposition,
      });
      // The receipt records the original disposition, even if the URL or
      // bibliography has since changed. Return the current source, not a
      // new save or a guess based on its current fields.
      const existing = await replay();
      if (existing) return result(existing.id, existing.disposition);

      const url = input.bibliography.url?.value;
      if (input.kind === "web_page" && url !== undefined) {
        const match = await findArticle(tx, projectId, articleIdentity(url));
        if (match) {
          if (retry) {
            await tx.query(
              `INSERT INTO library_source_reuse_receipts(
                 project_id,actor_id,idempotency_key,create_fingerprint,source_id
               ) VALUES($1,$2,$3,$4,$5)`,
              [projectId, actor.userId, retry.key, retry.fingerprint, match],
            );
          }
          return result(match, "reused");
        }
      }

      let id: string = randomUUID();
      if (input.kind === "youtube") {
        const identity = input.sourceIdentity!;
        const reserved = await tx.query<{ id: string | null }>(
          "SELECT library_youtube_id($1,$2,$3) AS id",
          [id, identity.providerMediaId, identity.canonicalUrl],
        );
        if (!reserved.rows[0]?.id)
          throw new CatalogConflictError(
            "This video ID belongs to a different provider.",
          );
        id = reserved.rows[0].id;
      }
      if (
        !(await insertLibrarySource(
          tx,
          projectId,
          id,
          actor.userId,
          this.now().toISOString(),
          input,
          retry,
        ))
      ) {
        const winner = await replay();
        if (winner) return result(winner.id, winner.disposition);
        if (
          input.kind === "youtube" &&
          (
            await tx.query(
              "SELECT id FROM library_sources WHERE project_id=$1 AND id=$2 AND kind='youtube'",
              [projectId, id],
            )
          ).rows.length
        ) {
          if (retry)
            await tx.query(
              "INSERT INTO library_source_reuse_receipts(project_id,actor_id,idempotency_key,create_fingerprint,source_id) VALUES($1,$2,$3,$4,$5)",
              [projectId, actor.userId, retry.key, retry.fingerprint, id],
            );
          return result(id, "reused");
        }
        throw new CatalogConflictError(
          "This source is already in the project.",
        );
      }
      return result(id, "created");
    });
  }
  // Extension requests identify the submitted URL, not the changing contents
  // of a remote document. Keep the original request receipt and immutable PDF.
  private pdfUrlRetry(
    url: string,
    key: string,
    topics: readonly string[] = [],
  ) {
    return {
      key,
      fingerprint: createHash("sha256")
        .update(
          JSON.stringify([
            "extension-pdf-url",
            url,
            ...(topics.length ? [topics] : []),
          ]),
        )
        .digest("hex"),
    };
  }

  private async reusePdfUrlInTransaction(
    tx: Session,
    actor: Actor,
    projectId: string,
    url: string,
    retry: NonNullable<ReturnType<typeof createRetry>>,
    topics: readonly string[] = [],
  ) {
    const existing = await readCreateReceipt(
      tx,
      "library_sources",
      projectId,
      actor.userId,
      retry,
    );
    const match =
      existing?.id ??
      (
        await tx.query<{ id: string }>(
          `SELECT s.id FROM library_sources s
       JOIN library_pdf_documents d ON (d.project_id,d.source_id)=(s.project_id,s.id)
       WHERE s.project_id=$1 AND s.kind='pdf' AND s.bibliography->'url'->>'value'=$2
       ORDER BY s.created_at,s.id LIMIT 1`,
          [projectId, url],
        )
      ).rows[0]?.id;
    if (!match) return undefined;
    const ref = await readPdfDocumentRow(tx, projectId, match);
    await readPdfAsset(this.store, projectId, match, ref);
    if (!existing) {
      await tx.query(
        `INSERT INTO library_source_reuse_receipts(
           project_id,actor_id,idempotency_key,create_fingerprint,source_id
         ) VALUES($1,$2,$3,$4,$5)`,
        [projectId, actor.userId, retry.key, retry.fingerprint, match],
      );
      await addSourceTopics(
        tx,
        projectId,
        match,
        topics,
        this.now().toISOString(),
      );
    }
    return {
      source: await readLibrarySource(tx, projectId, match),
      disposition: existing?.disposition ?? ("reused" as const),
    };
  }

  async reusePdfUrl(
    actor: Actor,
    projectId: string,
    url: string,
    key: string,
    topics: readonly string[] = [],
  ) {
    return this.write(actor, projectId, async (tx) => {
      await lockSourceIdentity(tx, projectId);
      return this.reusePdfUrlInTransaction(
        tx,
        actor,
        projectId,
        url,
        this.pdfUrlRetry(url, key, topics),
        topics,
      );
    });
  }

  private async replayPdfUrlImportInTransaction(
    tx: Session,
    actor: Actor,
    projectId: string,
    url: string,
    key: string,
  ) {
    const receipt = await findCreateReceipt(
      tx,
      "library_sources",
      projectId,
      actor.userId,
      key,
    );
    if (!receipt) return undefined;
    const conflict = () =>
      new CatalogConflictError(
        "This idempotency key was already used for a different request.",
      );
    if (receipt.disposition !== "created") throw conflict();
    // A source-only or non-PDF receipt is not a completed PDF import.
    const retained = await tx.query(
      `SELECT 1 FROM library_pdf_documents d
       JOIN library_sources s ON (s.project_id,s.id)=(d.project_id,d.source_id)
       WHERE d.project_id=$1 AND d.source_id=$2 AND s.kind='pdf'`,
      [projectId, receipt.id],
    );
    if (!retained.rows.length) throw conflict();
    const ref = await readPdfDocumentRow(tx, projectId, receipt.id);
    // Use immutable original document facts, never current editable bibliography
    // or bytes downloaded during this retry. Old fingerprints remain valid.
    const retry = createRetry(
      pdfUrlSource(url, key, ref.pageCount),
      `pdf:${ref.sha256}`,
    )!;
    if (receipt.create_fingerprint !== retry.fingerprint) throw conflict();
    await readPdfAsset(this.store, projectId, receipt.id, ref);
    return {
      source: await readLibrarySource(tx, projectId, receipt.id),
      disposition: "created" as const,
    };
  }

  async replayPdfUrlImport(
    actor: Actor,
    projectId: string,
    url: string,
    key: string,
  ) {
    return this.write(actor, projectId, async (tx) => {
      await lockSourceIdentity(tx, projectId);
      return this.replayPdfUrlImportInTransaction(
        tx,
        actor,
        projectId,
        url,
        key,
      );
    });
  }

  async publishPdfUrl(
    actor: Actor,
    projectId: string,
    url: string,
    key: string,
    pageCount: number,
    bytes: Uint8Array,
    reuseUrl = false,
    topics: readonly string[] = [],
    savedAt?: string,
  ) {
    return this.publishPdfWithDisposition(
      actor,
      projectId,
      pdfUrlSource(url, key, pageCount),
      pageCount,
      bytes,
      reuseUrl,
      url,
      topics,
      savedAt,
    );
  }

  async publishPdf(
    actor: Actor,
    projectId: string,
    input: CreateSourceRequest,
    pageCount: number,
    bytes: Uint8Array,
  ) {
    return (
      await this.publishPdfWithDisposition(
        actor,
        projectId,
        input,
        pageCount,
        bytes,
      )
    ).source;
  }

  private async publishPdfWithDisposition(
    actor: Actor,
    projectId: string,
    input: CreateSourceRequest,
    pageCount: number,
    bytes: Uint8Array,
    reuseUrl = false,
    submittedUrl?: string,
    topics: readonly string[] = [],
    savedAt?: string,
  ) {
    if (
      input.kind !== "pdf" ||
      !("pageCount" in input.details) ||
      input.details.pageCount !== pageCount ||
      !input.idempotencyKey ||
      (reuseUrl && !input.bibliography.url?.value) ||
      (submittedUrl !== undefined &&
        input.bibliography.url?.value !== submittedUrl)
    )
      throw new CatalogConflictError("Invalid PDF publication metadata.");
    const validated = CreateSourceRequestSchema.parse(input);
    const retry = reuseUrl
      ? this.pdfUrlRetry(
          input.bibliography.url!.value,
          input.idempotencyKey,
          topics,
        )
      : createRetry(validated, `pdf:${pdfDigest(bytes)}`)!;
    return this.write(actor, projectId, async (tx) => {
      await lockSourceIdentity(tx, projectId);
      if (reuseUrl) {
        const reused = await this.reusePdfUrlInTransaction(
          tx,
          actor,
          projectId,
          input.bibliography.url!.value,
          retry,
          topics,
        );
        if (reused) return reused;
      } else if (submittedUrl !== undefined) {
        const replay = await this.replayPdfUrlImportInTransaction(
          tx,
          actor,
          projectId,
          submittedUrl,
          retry.key,
        );
        if (replay) return replay;
      } else {
        const existing = await readCreateReplay(
          tx,
          "library_sources",
          projectId,
          actor.userId,
          retry,
        );
        if (existing) {
          const ref = await readPdfDocumentRow(tx, projectId, existing);
          await readPdfAsset(this.store, projectId, existing, ref);
          return {
            source: await readLibrarySource(tx, projectId, existing),
            disposition: "created" as const,
          };
        }
      }
      const id = randomUUID();
      if (
        !(await insertLibrarySource(
          tx,
          projectId,
          id,
          actor.userId,
          savedAt ?? this.now().toISOString(),
          input,
          retry,
        ))
      )
        throw new CatalogConflictError(
          "Could not create this PDF source. Try again.",
        );
      await insertPdfAsset(tx, this.store, projectId, id, bytes, { pageCount });
      await addSourceTopics(
        tx,
        projectId,
        id,
        topics,
        this.now().toISOString(),
      );
      return {
        source: await readLibrarySource(tx, projectId, id),
        disposition: "created" as const,
      };
    });
  }

  async getPdfPreparation(actor: Actor, projectId: string, sourceId: string) {
    await this.authorizeRead(actor, projectId);
    return readPdfPreparationStatus(this.db, projectId, sourceId);
  }

  async getPdfQuotePageSummary(
    actor: Actor,
    projectId: string,
    sourceId: string,
  ) {
    await this.authorizeRead(actor, projectId);
    const document = await readPdfDocumentRow(this.db, projectId, sourceId);
    const { rows } = await this.db.query<{ page: number; own: boolean }>(
      `SELECT COALESCE(pdf_page_number, pdf_typed_page_number) AS page,
         bool_or(created_by=$4) AS own
       FROM library_items
       WHERE project_id=$1 AND source_id=$2 AND kind='quote'
         AND COALESCE(pdf_page_number, pdf_typed_page_number) BETWEEN 1 AND $3
       GROUP BY 1 ORDER BY 1`,
      [projectId, sourceId, document.pageCount, actor.userId],
    );
    return PdfQuotePageSummarySchema.parse({
      documentSha256: document.sha256,
      pages: rows.map((row) => row.page),
      ownPages: rows.filter((row) => row.own).map((row) => row.page),
    });
  }

  async getPdfThumbnail(actor: Actor, projectId: string, sourceId: string) {
    await this.authorizeRead(actor, projectId);
    return readPdfPreparationThumbnail(this.db, projectId, sourceId);
  }

  async changePdfPreparation(
    actor: Actor,
    projectId: string,
    sourceId: string,
    page: number,
    input: PdfPreparationAction,
  ) {
    PdfPageNumberSchema.parse(page);
    return this.write(actor, projectId, (tx) =>
      changePdfPreparation(tx, projectId, sourceId, page, input),
    );
  }

  // Only the unchanged, newly added, unused PDF may be removed. Lock its
  // source row before examining dependents: concurrent FK inserts cannot
  // sneak in after the check. Object versions are never deleted here.
  async removeUnusedPdf(
    actor: Actor,
    projectId: string,
    sourceId: string,
    body: unknown,
  ) {
    const input = PdfRemoveRequestSchema.parse(body);
    return this.write(actor, projectId, async (tx, role) => {
      await lockSourceIdentity(tx, projectId);
      const {
        rows: [source],
      } = await tx.query<{
        kind: string;
        version: number;
        added_by: string | null;
      }>(
        `SELECT kind,version,added_by FROM library_sources
         WHERE project_id=$1 AND id=$2 FOR UPDATE`,
        [projectId, sourceId],
      );
      if (
        !source ||
        source.kind !== "pdf" ||
        source.version !== 1 ||
        input.expectedVersion !== source.version
      )
        throw new CatalogConflictError(
          "This PDF has changed. Keep it or ask a Producer to hide it.",
        );
      if (
        source.added_by !== actor.userId &&
        role !== "owner" &&
        role !== "administrator"
      )
        throw new AuthorizationError(
          "Only the person who added this PDF, an Owner or a Producer can remove it.",
        );
      const doc = await readPdfDocumentRow(tx, projectId, sourceId, true);
      const status = await readPdfPreparationStatus(tx, projectId, sourceId);
      if (doc.sha256 !== input.documentSha256 || !status.stalled || status.open)
        throw new CatalogConflictError(
          "This PDF is no longer stalled. Reopen it before making changes.",
        );
      const {
        rows: [used],
      } = await tx.query<{ used: boolean }>(
        `SELECT EXISTS(SELECT 1 FROM library_items WHERE project_id=$1 AND source_id=$2)
          OR EXISTS(SELECT 1 FROM library_source_topics WHERE project_id=$1 AND source_id=$2)
          OR EXISTS(SELECT 1 FROM library_pdf_pages WHERE project_id=$1 AND source_id=$2)
          OR EXISTS(SELECT 1 FROM source_discussion_comments WHERE project_id=$1 AND source_id=$2)
          OR EXISTS(SELECT 1 FROM library_source_reuse_receipts WHERE project_id=$1 AND source_id=$2)
          OR EXISTS(SELECT 1 FROM extension_captures WHERE project_id=$1 AND source_id=$2)
          OR EXISTS(SELECT 1 FROM library_reference_pictures WHERE project_id=$1 AND source_id=$2)
          OR EXISTS(SELECT 1 FROM library_pdf_documents WHERE published_project_id=$1 AND published_owner_id=$2)
          AS used`,
        [projectId, sourceId],
      );
      if (used?.used || doc.published_project_id)
        throw new CatalogConflictError(
          "This PDF has saved or shared evidence. Keep it or ask a Producer to hide it.",
        );
      await tx.query(
        "DELETE FROM library_sources WHERE project_id=$1 AND id=$2",
        [projectId, sourceId],
      );
      return { sourceId };
    });
  }

  async runPdfPreparationOnce(
    prepare: (bytes: Uint8Array, page: number) => Promise<PdfPreparationResult>,
  ) {
    const claim = await catalogTransaction(this.db, claimPdfPreparation);
    if (!claim) return false;
    let result: PdfPreparationResult | null = null;
    try {
      const object = await readPdfAsset(
        this.store,
        claim.projectId,
        claim.sourceId,
        claim.document,
      );
      if (!(await mayRenderPdfPreparation(this.db, claim))) return true;
      result = await prepare(object.bytes, claim.page);
    } catch {
      // Render/asset failures are recoverable per page; never expose raw parser errors.
    }
    await catalogTransaction(this.db, (tx) =>
      finishPdfPreparation(tx, claim, result),
    );
    return true;
  }

  async getPdfDocument(actor: Actor, projectId: string, sourceId: string) {
    await this.authorizeRead(actor, projectId);
    const ref = await readPdfDocumentRow(this.db, projectId, sourceId);
    return readPdfAsset(this.store, projectId, sourceId, ref);
  }

  async getPdfPagePicture(
    actor: Actor,
    projectId: string,
    sourceId: string,
    page: number,
    pin?: { quoteId: string; versionId: string; sha256: string },
  ) {
    await this.authorizeRead(actor, projectId);
    PdfPageNumberSchema.parse(page);
    const document = await readPdfDocumentRow(this.db, projectId, sourceId);
    if (page > document.pageCount)
      throw new CatalogNotFoundError(
        "No picture has been saved for this PDF page.",
      );
    if (pin) {
      const quote = await this.getVisibleQuote(actor, projectId, pin.quoteId);
      if (
        quote.sourceId !== sourceId ||
        (await this.pdfPassagePage(projectId, quote)) !== page
      )
        throw new CatalogNotFoundError("Quote passage picture not found.");
    }
    const ref = await readPdfPageRow(this.db, projectId, sourceId, page);
    if (
      !ref ||
      (pin && (ref.versionId !== pin.versionId || ref.sha256 !== pin.sha256))
    )
      throw new CatalogNotFoundError(
        "No picture has been saved for this PDF page.",
      );
    return readPdfAsset(this.store, projectId, sourceId, ref, page);
  }

  /** A PDF still uses the same canonical, qualification-safe page picture as a quote.
   * No browser-supplied bytes or page identity can become its provenance. */
  async preparePdfCropPage(
    actor: Actor,
    projectId: string,
    sourceId: string,
    page: number,
    documentSha256: string,
    render: (bytes: Uint8Array, page: number) => Promise<Uint8Array>,
    inspect?: (
      bytes: Uint8Array,
      page: number,
    ) => Promise<QualifiedPdfPageGeometry | null>,
  ) {
    PdfPageNumberSchema.parse(page);
    const conflict = () =>
      new CatalogConflictError(
        "The PDF changed. Reopen it before saving the still.",
      );
    const prepared = await this.write(actor, projectId, async (tx) => {
      const ref = await readPdfDocumentRow(tx, projectId, sourceId);
      if (ref.sha256 !== documentSha256 || page > ref.pageCount)
        throw conflict();
      return {
        ref,
        picture: await readPdfPageRow(tx, projectId, sourceId, page),
      };
    });
    const original = await readPdfAsset(
      this.store,
      projectId,
      sourceId,
      prepared.ref,
    );
    const picture = prepared.picture
      ? undefined
      : await render(original.bytes, page);
    if (picture) assertPdfPagePicture(picture);
    const geometry =
      picture &&
      inspect &&
      original.bytes.byteLength <= 16 * 1024 * 1024 &&
      prepared.ref.pageCount <= 100
        ? await inspect(original.bytes, page).catch(() => null)
        : null;
    // Do not create a page record until the still itself is committed.
    const bytes =
      picture ??
      (
        await readPdfAsset(
          this.store,
          projectId,
          sourceId,
          prepared.picture!,
          page,
        )
      ).bytes;
    return {
      document: prepared.ref,
      page,
      bytes,
      geometry,
    } satisfies PreparedPdfCropPage;
  }

  async capturePdfQuote(
    actor: Actor,
    projectId: string,
    sourceId: string,
    quote: PdfQuoteRequest | PdfTypedQuoteRequest,
    render: (bytes: Uint8Array, page: number) => Promise<Uint8Array>,
    inspect?: (
      bytes: Uint8Array,
      page: number,
    ) => Promise<QualifiedPdfPageGeometry | null>,
  ) {
    quote =
      "page" in quote
        ? PdfTypedQuoteRequestSchema.parse(quote)
        : PdfQuoteRequestSchema.parse(quote);
    const page = "page" in quote ? quote.page : quote.content.highlight.page;
    const input = CreateItemRequestSchema.parse({
      idempotencyKey: quote.idempotencyKey,
      notes: quote.notes,
      topics: quote.topics,
      kind: "quote",
      sourceId,
      content: { location: `p. ${page}`, ...quote.content },
    });
    const retry = createRetry(
      input,
      "page" in quote
        ? `pdf:typed-quote:${quote.documentSha256}:${page}`
        : `pdf:captured-quote:${quote.documentSha256}`,
    );
    const replay = async (tx: Session) => {
      const id = await readCreateReplay(
        tx,
        "library_items",
        projectId,
        actor.userId,
        retry,
      );
      if (id) {
        const pageRef = await readPdfPageRow(tx, projectId, sourceId, page);
        if (!pageRef)
          throw new CatalogConflictError(
            "The captured PDF page is unavailable.",
          );
        await readPdfAsset(this.store, projectId, sourceId, pageRef, page);
        return (await readLibraryItemRow(tx, projectId, id)).item;
      }
    };
    const prepared = await this.write(actor, projectId, async (tx) => {
      const source = await readLibrarySource(tx, projectId, sourceId);
      if (source.kind !== "pdf")
        throw new CatalogConflictError("Choose a retained PDF source.");
      const ref = await readPdfDocumentRow(tx, projectId, sourceId);
      if (ref.sha256 !== quote.documentSha256)
        throw new CatalogConflictError(
          "The PDF changed. Reopen it before logging the quote.",
        );
      const existing = await replay(tx);
      if (existing) {
        await readPdfAsset(this.store, projectId, sourceId, ref);
        return { existing };
      }
      if (page > ref.pageCount)
        throw new CatalogConflictError(
          "The selected page is outside this PDF.",
        );
      return {
        ref,
        hasPicture: Boolean(
          await readPdfPageRow(tx, projectId, sourceId, page),
        ),
      };
    });
    if (prepared.existing) return prepared.existing;
    const original = await readPdfAsset(
      this.store,
      projectId,
      sourceId,
      prepared.ref,
    );
    const picture = prepared.hasPicture
      ? undefined
      : await render(original.bytes, page);
    if (picture) assertPdfPagePicture(picture);
    // Optional qualification must not invalidate a usable legacy PNG.
    const geometry =
      picture &&
      inspect &&
      original.bytes.byteLength <= 16 * 1024 * 1024 &&
      prepared.ref.pageCount <= 100
        ? await inspect(original.bytes, page).catch(() => null)
        : null;

    return this.write(actor, projectId, async (tx) => {
      const locked = await readPdfDocumentRow(tx, projectId, sourceId, true);
      if (
        locked.key !== original.key ||
        locked.versionId !== original.versionId ||
        locked.sha256 !== original.sha256 ||
        locked.byteSize !== original.bytes.byteLength ||
        locked.pageCount !== prepared.ref.pageCount
      )
        throw new CatalogConflictError(
          "The PDF changed. Reopen it before logging the quote.",
        );
      const existing = await replay(tx);
      if (existing) return existing;
      const pageRef = await readPdfPageRow(tx, projectId, sourceId, page);
      if (pageRef)
        await readPdfAsset(this.store, projectId, sourceId, pageRef, page);
      else {
        if (!picture)
          throw new CatalogConflictError(
            "The page picture changed. Try again.",
          );
        await insertPdfAsset(tx, this.store, projectId, sourceId, picture, {
          page,
        });
        if (geometry)
          await retainQualifiedPdfObservation(
            tx,
            projectId,
            sourceId,
            page,
            locked,
            picture,
            geometry,
          );
      }
      const id = randomUUID();
      if (
        !(await insertLibraryItem(
          tx,
          projectId,
          id,
          actor.userId,
          this.now().toISOString(),
          input,
          retry,
        ))
      ) {
        const winner = await replay(tx);
        if (winner) return winner;
        throw new CatalogConflictError(
          "Could not save this PDF quote. Try again.",
        );
      }
      // A citation names the page as printed, for selected and typed words.
      const { rows } = await tx.query<{ printed_label: string | null }>(
        `SELECT printed_label FROM library_pdf_preparation
         WHERE project_id=$1 AND source_id=$2 AND page_number=$3 AND document_sha256=$4`,
        [projectId, sourceId, page, locked.sha256],
      );
      const label = rows[0]?.printed_label?.trim() || null;
      const location =
        label && label !== String(page)
          ? `p. ${label} (PDF page ${page})`
          : `p. ${page}`;
      if ("page" in quote) {
        await tx.query(
          `UPDATE library_items SET pdf_typed_page_number=$3,
             content=jsonb_set(jsonb_set(content,'{pdfTypedPage}',$4::jsonb),'{location}',to_jsonb($5::text))
             WHERE project_id=$1 AND id=$2`,
          [projectId, id, page, JSON.stringify({ page, label }), location],
        );
      } else {
        await tx.query(
          `UPDATE library_items SET pdf_page_number=$3,
             content=jsonb_set(content,'{location}',to_jsonb($4::text))
           WHERE project_id=$1 AND id=$2`,
          [projectId, id, page, quote.content.location ?? location],
        );
        await publishPdfQuoteRevision(
          tx,
          projectId,
          sourceId,
          id,
          quote,
          locked,
          this.now().toISOString(),
        );
      }
      return (await readLibraryItemRow(tx, projectId, id)).item;
    });
  }

  async updateSource(
    actor: Actor,
    projectId: string,
    id: string,
    input: UpdateSourceRequest,
  ) {
    return this.write(actor, projectId, async (tx, role) => {
      // Hiding takes a source out of everyone's Sources list, so it is the
      // call of the project's Owner and Producers (stored as "administrator").
      if (
        input.hidden !== undefined &&
        role !== "owner" &&
        role !== "administrator"
      )
        throw new AuthorizationError(
          "Only the project's Owner or a Producer can hide or show a source.",
        );
      const newUrl = input.bibliography?.url;
      if (newUrl !== undefined) await lockSourceIdentity(tx, projectId);
      const current = await readLibrarySource(tx, projectId, id);
      if (current.version !== input.expectedVersion)
        throw await editorialConflict(
          tx,
          "library_sources",
          projectId,
          id,
          "Reload the updated source before saving edits.",
        );
      const updateWebLink = current.kind === "web_page" && newUrl !== undefined;
      const link =
        updateWebLink && newUrl ? canonicalWebLink(newUrl.value) : undefined;
      if (link) {
        const identity = link.canonical;
        const oldUrl = current.bibliography.url?.value;
        if (
          (oldUrl === undefined || articleIdentity(oldUrl) !== identity) &&
          (await findArticle(tx, projectId, identity, id))
        ) {
          throw new CatalogConflictError(
            "This article already has a source in the project.",
          );
        }
      }
      let details = input.details;
      if (details) {
        LibrarySourceSchema.parse({ ...current, details });
        if (current.kind === "offline") {
          const originalEntry =
            "entry" in current.details ? current.details.entry : undefined;
          const proposedEntry = "entry" in details ? details.entry : undefined;
          if (proposedEntry !== undefined && proposedEntry !== originalEntry)
            throw new CatalogConflictError(
              "A source's original entry method cannot be changed.",
            );
          // Older clients replace details without knowing the entry method.
          if (originalEntry !== undefined)
            details = { ...details, entry: originalEntry };
        }
        if (current.kind === "pdf") {
          const retained = await tx.query<{ page_count: number }>(
            "SELECT page_count FROM library_pdf_documents WHERE project_id=$1 AND source_id=$2",
            [projectId, id],
          );
          if (
            retained.rows[0] &&
            (!("pageCount" in details) ||
              details.pageCount !== retained.rows[0].page_count)
          )
            throw new CatalogConflictError(
              "A retained PDF's page count cannot be changed.",
            );
        }
        const localFile =
          "localFile" in current.details
            ? current.details.localFile
            : undefined;
        if (localFile) {
          if (
            "localFile" in details &&
            details.localFile &&
            (!sameLocalFile(details.localFile, localFile) ||
              details.localFile.format !== localFile.format)
          )
            throw new CatalogConflictError(
              "A registered file's identity cannot be changed.",
            );
          details = {
            ...details,
            localFile,
            ...("durationMs" in current.details && {
              durationMs: current.details.durationMs,
            }),
            ...("width" in current.details && {
              width: current.details.width,
              height: current.details.height,
            }),
          };
        } else if ("localFile" in details && details.localFile) {
          throw new CatalogConflictError(
            "Register files through their derivative publication route.",
          );
        }
        LibrarySourceSchema.parse({ ...current, details });
      }
      const saved = await tx.query(
        `UPDATE library_sources SET
        bibliography=CASE WHEN $4::jsonb IS NULL THEN bibliography ELSE COALESCE(bibliography,'{}'::jsonb) || $4 END,
        details=COALESCE($5::jsonb,details),
        hidden_at=CASE WHEN $6::boolean IS NULL THEN hidden_at
          WHEN $6 THEN COALESCE(hidden_at,$7::timestamptz) END,
        hidden_by=CASE WHEN $6::boolean IS NULL THEN hidden_by
          WHEN $6 THEN COALESCE(hidden_by,$8::uuid) END,
        web_url_raw=CASE WHEN $9::boolean THEN $10::text ELSE web_url_raw END,
        web_url_canonical=CASE WHEN $9::boolean THEN $11::text ELSE web_url_canonical END,
        web_url_sha256=CASE WHEN $9::boolean THEN $12::text ELSE web_url_sha256 END,
        version=version+1, editorial_actor_id=$8, editorial_version=version+1
        WHERE project_id=$1 AND id=$2 AND version=$3 RETURNING id`,
        [
          projectId,
          id,
          input.expectedVersion,
          input.bibliography ? JSON.stringify(input.bibliography) : null,
          details ? JSON.stringify(details) : null,
          input.hidden ?? null,
          this.now().toISOString(),
          actor.userId,
          updateWebLink,
          link?.raw ?? null,
          link?.canonical ?? null,
          link?.digest ?? null,
        ],
      );
      if (!saved.rows.length)
        throw await editorialConflict(
          tx,
          "library_sources",
          projectId,
          id,
          "Reload the updated source before saving edits.",
        );
      return readLibrarySource(tx, projectId, id);
    });
  }
  // Separate from updateSource: general source editing must never rewrite
  // verified registration geometry or change a registered file's identity.
  async repairLocalVideoDisplayDimensions(
    actor: Actor,
    projectId: string,
    id: string,
    raw: LocalVideoDimensionsRepair,
  ) {
    const input = LocalVideoDimensionsRepairSchema.parse(raw);
    return this.write(actor, projectId, async (tx, role) => {
      if (role !== "owner" && role !== "administrator")
        throw new AuthorizationError(
          "Only the project's Owner or a Producer can repair registered dimensions.",
        );
      const current = await readLibrarySource(tx, projectId, id);
      const details = current.details;
      const localFile = "localFile" in details ? details.localFile : undefined;
      if (
        current.kind !== "local_video" ||
        !localFile ||
        !sameLocalFile(localFile, input.identity) ||
        localFile.format !== input.identity.format
      )
        throw new CatalogConflictError(
          "The registered video identity does not match.",
        );
      if (current.version !== input.expectedVersion)
        throw new CatalogConflictError(
          "Reload the updated source before repairing dimensions.",
        );
      if (
        "width" in details &&
        "height" in details &&
        details.width === input.width &&
        details.height === input.height
      )
        return current;
      const dimensions = { width: input.width, height: input.height };
      LibrarySourceSchema.parse({
        ...current,
        details: { ...details, ...dimensions },
      });
      const saved = await tx.query(
        `UPDATE library_sources
         SET details=details || $4::jsonb, version=version+1
         WHERE project_id=$1 AND id=$2 AND version=$3
           AND kind='local_video' AND details->'localFile'=$5::jsonb
         RETURNING id`,
        [
          projectId,
          id,
          input.expectedVersion,
          JSON.stringify(dimensions),
          JSON.stringify(input.identity),
        ],
      );
      if (!saved.rows.length)
        throw new CatalogConflictError(
          "Reload the updated source before repairing dimensions.",
        );
      return readLibrarySource(tx, projectId, id);
    });
  }

  async createTranscriptClip(
    actor: Actor,
    projectId: string,
    input: CreateTranscriptClipItemRequest,
  ) {
    const source = await this.getSource(actor, projectId, input.sourceId);
    if (
      source.kind !== "youtube" ||
      (source.sourceIdentity?.providerMediaId ?? source.providerMediaId) !==
        input.clip.video.youtubeVideoId
    )
      throw new CatalogConflictError(
        "Clip evidence must identify the selected YouTube source.",
      );
    const clip = await this.logClip(
      actor,
      projectId,
      input.clip,
      input.sourceId,
      input.publication,
    );
    return this.getItem(actor, projectId, clip.id);
  }
  async createItem(actor: Actor, projectId: string, input: CreateItemRequest) {
    return this.write(actor, projectId, async (tx) => {
      const retry =
        input.idempotencyKey === undefined
          ? undefined
          : createRetry(CreateItemRequestSchema.parse(input));
      const replay = () =>
        readCreateReplay(tx, "library_items", projectId, actor.userId, retry);
      const existing = await replay();
      if (existing)
        return (await readLibraryItemRow(tx, projectId, existing)).item;

      const source = await readLibrarySource(tx, projectId, input.sourceId);
      if (input.kind === "audio")
        await validateAudioSelection(
          tx,
          projectId,
          input.sourceId,
          input.content,
        );
      if (input.kind === "clip" && source.kind === "youtube")
        throw new CatalogConflictError(
          "Logging a YouTube clip requires its transcript selection and idempotency key in the clip field.",
        );
      // Keep the replay fingerprint of the original request, not its derived text.
      const validatedInput =
        input.kind === "clip"
          ? {
              ...input,
              content: await resolveLocalVideoClipContent(
                tx,
                source,
                input.content,
              ),
            }
          : input;
      const id = randomUUID();
      const now = this.now().toISOString();
      if (
        !(await insertLibraryItem(
          tx,
          projectId,
          id,
          actor.userId,
          now,
          validatedInput,
          retry,
        ))
      ) {
        const winner = await replay();
        if (winner)
          return (await readLibraryItemRow(tx, projectId, winner)).item;
        throw new CatalogConflictError("Reload the Library before retrying.");
      }
      return (await readLibraryItemRow(tx, projectId, id)).item;
    });
  }
  async publishAudio(
    actor: Actor,
    projectId: string,
    input: CreateSourceRequest,
    analysis: Omit<AudioAssetManifest, "playbackSha256">,
    bytes: Uint8Array,
    waveformDetail?: string,
  ) {
    if (input.kind !== "audio" || !input.idempotencyKey)
      throw new CatalogConflictError(
        "Audio publication requires an audio source and retry key.",
      );
    const manifest = AudioAssetManifestSchema.parse({
      ...analysis,
      playbackSha256: audioDigest(bytes),
    });
    const localFile =
      "localFile" in input.details ? input.details.localFile : undefined;
    if (
      localFile &&
      (manifest.origin.kind !== "file" ||
        manifest.origin.originalSha256 !== localFile.sha256 ||
        manifest.playbackSha256 === localFile.sha256)
    )
      throw new CatalogConflictError(
        "This audio preview does not match a by-reference registration.",
      );
    const retry = {
      key: input.idempotencyKey,
      fingerprint: createHash("sha256")
        .update(
          JSON.stringify(
            localFile ? { kind: "audio", localFile } : { input, manifest },
          ),
        )
        .digest("hex"),
    };
    const replay = async (tx: Session) => {
      const id = await readCreateReplay(
        tx,
        "library_sources",
        projectId,
        actor.userId,
        retry,
      );
      if (id) return readLibrarySource(tx, projectId, id);
    };
    const existing = await this.write(actor, projectId, replay);
    if (existing) return existing;

    const id = randomUUID();
    const ref = await keepAudioAsset(
      this.store,
      projectId,
      id,
      manifest,
      bytes,
      AudioWaveformDetailSchema.optional().parse(waveformDetail),
    );
    return this.write(actor, projectId, async (tx) => {
      await lockSourceIdentity(tx, projectId);
      const winner = await replay(tx);
      if (winner) return winner;
      if (
        !(await insertLibrarySource(
          tx,
          projectId,
          id,
          actor.userId,
          this.now().toISOString(),
          input,
          retry,
        ))
      )
        throw new CatalogConflictError(
          "Could not create this audio source. Try again.",
        );
      await insertAudioReference(tx, projectId, id, ref);
      return readLibrarySource(tx, projectId, id);
    });
  }

  async getAudioManifest(actor: Actor, projectId: string, sourceId: string) {
    await this.authorizeRead(actor, projectId);
    const ref = await readAudioReference(this.db, projectId, sourceId);
    if (!ref) throw new CatalogNotFoundError("This source has no kept audio.");
    return ref.manifest;
  }

  /** Null for a sound saved before fine waveform detail was kept. */
  async getAudioWaveform(actor: Actor, projectId: string, sourceId: string) {
    await this.authorizeRead(actor, projectId);
    const {
      rows: [row],
    } = await this.db.query<{ detail: string | null }>(
      `SELECT waveform_detail AS detail FROM library_audio_assets
       WHERE project_id=$1 AND source_id=$2`,
      [projectId, sourceId],
    );
    if (!row) throw new CatalogNotFoundError("This source has no kept audio.");
    return { detail: row.detail };
  }

  async publishLocalVisual(
    actor: Actor,
    projectId: string,
    input: CreateSourceRequest,
    thumbnail: Uint8Array,
    preview?: Uint8Array,
  ) {
    const identity =
      "localFile" in input.details ? input.details.localFile : undefined;
    if (
      !identity ||
      (input.kind === "local_video"
        ? !preview
        : input.kind !== "image" || preview)
    )
      throw new CatalogConflictError(
        "A local file must have the expected shared derivatives.",
      );
    const retry = {
      key: localFileRegistrationKey(identity),
      fingerprint: createHash("sha256")
        .update(
          JSON.stringify({
            kind: input.kind,
            sha256: identity.sha256,
            byteSize: identity.byteSize,
          }),
        )
        .digest("hex"),
    };
    return this.write(actor, projectId, async (tx) => {
      await lockSourceIdentity(tx, projectId);
      const existing = await findCreateReceipt(
        tx,
        "library_sources",
        projectId,
        actor.userId,
        retry.key,
      );
      if (existing) {
        const source = await readLibrarySource(tx, projectId, existing.id);
        // Legacy receipt fingerprints included the extension-derived format.
        const saved = "localFile" in source.details && source.details.localFile;
        if (
          source.kind === input.kind &&
          saved &&
          sameLocalFile(saved, identity)
        )
          return source;
        throw new CatalogConflictError(
          "This idempotency key was already used for a different request.",
        );
      }
      const id = randomUUID();
      if (
        !(await insertLibrarySource(
          tx,
          projectId,
          id,
          actor.userId,
          this.now().toISOString(),
          input,
          retry,
        ))
      )
        throw new CatalogConflictError(
          "Could not register this file. Try again.",
        );
      await keepLocalFileAsset(
        tx,
        this.store,
        projectId,
        id,
        "thumbnail",
        thumbnail,
      );
      if (preview)
        await keepLocalFileAsset(
          tx,
          this.store,
          projectId,
          id,
          "preview",
          preview,
        );
      if (input.kind === "image") {
        const item = CreateItemRequestSchema.parse({
          kind: "still",
          sourceId: id,
          content: { title: input.bibliography.title?.value },
        });
        await insertLibraryItem(
          tx,
          projectId,
          randomUUID(),
          actor.userId,
          this.now().toISOString(),
          item,
          undefined,
        );
      }
      return readLibrarySource(tx, projectId, id);
    });
  }

  async getLocalFileAsset(
    actor: Actor,
    projectId: string,
    sourceId: string,
    role: LocalFileAssetRole,
  ) {
    await this.authorizeRead(actor, projectId);
    return readLocalFileAsset(this.db, this.store, projectId, sourceId, role);
  }

  async getLocalVideoTranscript(
    actor: Actor,
    projectId: string,
    sourceId: string,
  ) {
    const source = await this.getSource(actor, projectId, sourceId);
    if (
      source.kind !== "local_video" ||
      !("localFile" in source.details) ||
      !source.details.localFile
    )
      throw new CatalogNotFoundError(
        "This source has no local video transcript.",
      );
    return readLocalVideoTranscript(this.db, projectId, sourceId);
  }

  async publishLocalVideoTranscript(
    actor: Actor,
    projectId: string,
    sourceId: string,
    transcript: LocalVideoTranscript,
  ) {
    return this.write(actor, projectId, async (tx) => {
      const source = await readLibrarySource(tx, projectId, sourceId);
      if (
        source.kind !== "local_video" ||
        !("localFile" in source.details) ||
        !source.details.localFile ||
        !sameLocalFile(source.details.localFile, transcript.original) ||
        !("durationMs" in source.details) ||
        transcript.segments.some(
          ({ endMs }) =>
            endMs >
            (("durationMs" in source.details && source.details.durationMs) ||
              0),
        )
      )
        throw new CatalogConflictError(
          "The transcript does not match the original video.",
        );
      const {
        rows: [row],
      } = await tx.query<{ transcript: unknown }>(
        `INSERT INTO library_local_video_transcripts (project_id,source_id,transcript) VALUES ($1,$2,$3)
         ON CONFLICT (project_id,source_id) DO UPDATE SET transcript=library_local_video_transcripts.transcript
         RETURNING transcript`,
        [projectId, sourceId, JSON.stringify(transcript)],
      );
      return LocalVideoTranscriptSchema.parse(row?.transcript);
    });
  }

  async getAudioPlayback(actor: Actor, projectId: string, sourceId: string) {
    await this.authorizeRead(actor, projectId);
    const ref = await readAudioReference(this.db, projectId, sourceId);
    return readAudioPlayback(this.store, projectId, sourceId, ref);
  }

  async getAudioTranscript(actor: Actor, projectId: string, sourceId: string) {
    await this.authorizeRead(actor, projectId);
    const {
      rows: [row],
    } = await this.db.query<{ transcript: unknown }>(
      `SELECT speech_transcript AS transcript FROM library_audio_assets
       WHERE project_id=$1 AND source_id=$2`,
      [projectId, sourceId],
    );
    if (!row) throw new CatalogNotFoundError("This source has no kept audio.");
    return row.transcript === null
      ? null
      : AudioSpeechTranscriptSchema.parse(row.transcript);
  }

  async getAudioTranscriptStatus(
    actor: Actor,
    projectId: string,
    sourceId: string,
  ) {
    await this.authorizeRead(actor, projectId);
    return readAudioTranscriptStatus(this.db, projectId, sourceId);
  }

  async claimAudioTranscript(
    actor: Actor,
    projectId: string,
    sourceId: string,
    input: AudioTranscriptIdentity & { retry?: boolean },
  ) {
    const claim = AudioTranscriptClaimRequestSchema.parse(input);
    return this.write(
      actor,
      projectId,
      (tx) =>
        claimAudioTranscriptJob(tx, projectId, sourceId, actor.userId, claim),
      true,
    );
  }

  async renewAudioTranscript(
    actor: Actor,
    projectId: string,
    sourceId: string,
    input: AudioTranscriptLease,
  ) {
    const lease = AudioTranscriptLeaseSchema.parse(input);
    return this.write(
      actor,
      projectId,
      (tx) =>
        renewAudioTranscriptJob(tx, projectId, sourceId, actor.userId, lease),
      true,
    );
  }

  async completeAudioTranscript(
    actor: Actor,
    projectId: string,
    sourceId: string,
    input: AudioTranscriptCompletion,
  ) {
    const completion = AudioTranscriptCompletionSchema.parse(input);
    return this.write(
      actor,
      projectId,
      (tx) =>
        completeAudioTranscriptJob(
          tx,
          projectId,
          sourceId,
          actor.userId,
          completion,
        ),
      true,
    );
  }

  private async replayStillUrlInTransaction(
    tx: Session,
    actor: Actor,
    projectId: string,
    metadata: StillPublication["metadata"],
    url: string,
  ) {
    const receipt = await findCreateReceipt(
      tx,
      "library_items",
      projectId,
      actor.userId,
      metadata.idempotencyKey,
    );
    if (!receipt) return undefined;
    const conflict = () =>
      new CatalogConflictError(
        "This idempotency key was already used for a different request.",
      );
    const retained = await tx.query(
      `SELECT 1 FROM library_still_assets a
       JOIN library_items i ON (i.project_id,i.id)=(a.project_id,a.item_id)
       WHERE a.project_id=$1 AND a.item_id=$2 AND i.kind='still' AND a.role='original'`,
      [projectId, receipt.id],
    );
    if (!retained.rows.length) throw conflict();
    const { provenance } = await readStillManifest(tx, projectId, receipt.id);
    if (provenance.kind !== "url" || provenance.sourceUrl !== url)
      throw conflict();
    const retry = stillCreateRetry(metadata, {
      kind: "url",
      sourceUrl: url,
      inputSha256: provenance.inputSha256,
    });
    if (receipt.create_fingerprint !== retry.fingerprint) throw conflict();
    return (await readLibraryItemRow(tx, projectId, receipt.id)).item;
  }

  async replayStillUrl(
    actor: Actor,
    projectId: string,
    metadata: StillUpload,
    url: string,
  ) {
    return this.write(actor, projectId, async (tx) => {
      await lockSourceIdentity(tx, projectId);
      return this.replayStillUrlInTransaction(
        tx,
        actor,
        projectId,
        metadata,
        url,
      );
    });
  }

  async publishStill(actor: Actor, projectId: string, input: StillPublication) {
    const { title, credit, licence, usageNote, topics } = input.metadata;
    const content: StillContent = { title, credit, licence, usageNote };
    const {
      kind,
      crop,
      parentItemId,
      inputSha256,
      sourceUrl,
      capturePicture,
      pageUrl,
      pdfPage,
    } = input.provenance;
    // Capture lineage is server-derived; independently bind it to the exact
    // immutable receipt inside both replay and final publication transactions.
    const validateCapture = async (
      tx: Session,
      mode: "admit" | "replay" | "publish" = "admit",
    ) => {
      if (kind === "pdf_page_crop" || pdfPage || input.pdfCropPage) {
        const conflict = () =>
          new CatalogConflictError(
            "The retained PDF page changed. Reopen it before cropping.",
          );
        if (
          kind !== "pdf_page_crop" ||
          !pdfPage ||
          !input.pdfCropPage ||
          !crop ||
          parentItemId ||
          capturePicture ||
          sourceUrl ||
          pageUrl ||
          input.provenance.resolvedUrl ||
          !("id" in input.source)
        )
          throw conflict();
        const source = await readLibrarySource(tx, projectId, input.source.id);
        if (source.kind !== "pdf") throw conflict();
        const doc = await readPdfDocumentRow(tx, projectId, source.id, true);
        const ref = await readPdfPageRow(
          tx,
          projectId,
          source.id,
          pdfPage.page,
        );
        const proof = input.pdfCropPage;
        if (
          doc.sha256 !== pdfPage.documentSha256 ||
          doc.sha256 !== proof.document.sha256 ||
          doc.key !== proof.document.key ||
          doc.versionId !== proof.document.versionId ||
          doc.byteSize !== proof.document.byteSize ||
          doc.pageCount !== proof.document.pageCount ||
          doc.published_project_id !== proof.document.published_project_id ||
          doc.published_owner_id !== proof.document.published_owner_id ||
          pdfPage.page !== proof.page ||
          pdfPage.page > doc.pageCount ||
          pdfDigest(proof.bytes) !== inputSha256 ||
          (ref && ref.sha256 !== inputSha256)
        )
          throw conflict();
        await readPdfAsset(this.store, projectId, source.id, doc);
        if (ref) {
          await readPdfAsset(
            this.store,
            projectId,
            source.id,
            ref,
            pdfPage.page,
          );
        } else {
          if (mode === "replay") throw conflict();
          assertPdfPagePicture(proof.bytes);
          if (mode === "publish") {
            await insertPdfAsset(
              tx,
              this.store,
              projectId,
              source.id,
              proof.bytes,
              { page: pdfPage.page },
            );
            if (proof.geometry)
              await retainQualifiedPdfObservation(
                tx,
                projectId,
                source.id,
                pdfPage.page,
                doc,
                proof.bytes,
                proof.geometry,
              );
          }
        }
        return;
      }
      if (!capturePicture) return;
      const conflict = () =>
        new CatalogConflictError(
          "Saved picture revision changed. Reopen the picture before cropping.",
        );
      if (
        kind !== "page_picture" ||
        !crop ||
        parentItemId ||
        sourceUrl ||
        input.provenance.resolvedUrl ||
        !("id" in input.source)
      )
        throw conflict();
      const {
        rows: [row],
      } = await tx.query<{ page_url: string | null }>(
        `SELECT c.page_url FROM extension_captures c
         JOIN extension_capture_assets a
           ON a.project_id=c.project_id AND a.capture_id=c.capture_id
         WHERE c.project_id=$1 AND c.capture_id=$2 AND c.source_id=$3
           AND a.source_id=$3 AND a.role=$4 AND a.revision_id=$5 AND a.sha256=$6
         FOR KEY SHARE OF c,a`,
        [
          projectId,
          capturePicture.captureId,
          input.source.id,
          capturePicture.role,
          capturePicture.revisionId,
          inputSha256,
        ],
      );
      if (!row) throw conflict();
      const source = await readLibrarySource(tx, projectId, input.source.id);
      const expectedPageUrl =
        StillProvenanceUrlSchema.safeParse(row.page_url).data ??
        StillProvenanceUrlSchema.safeParse(source.bibliography.url?.value).data;
      if (source.kind !== "web_page" || pageUrl !== expectedPageUrl)
        throw conflict();
    };
    const retry = stillCreateRetry(
      input.metadata,
      input.provenance,
      "id" in input.source ? input.source.id : undefined,
    );
    const replay = async (tx: Session) => {
      if (kind === "url" && sourceUrl && !("id" in input.source))
        return this.replayStillUrlInTransaction(
          tx,
          actor,
          projectId,
          input.metadata,
          sourceUrl,
        );
      const id = await readCreateReplay(
        tx,
        "library_items",
        projectId,
        actor.userId,
        retry,
      );
      if (id) return (await readLibraryItemRow(tx, projectId, id)).item;
    };
    const existing = await this.write(actor, projectId, async (tx) => {
      await validateCapture(tx);
      const saved = await replay(tx);
      if (saved && pdfPage) await validateCapture(tx, "replay");
      return saved;
    });
    if (existing) return existing;

    const id = randomUUID();
    const references = await keepStillAssets(
      this.store,
      projectId,
      id,
      input.images,
    );

    // Only the transaction makes the verified objects reachable. A failed
    // transaction may leave unreferenced versions, never a partially saved still.
    return this.write(actor, projectId, async (tx) => {
      await lockSourceIdentity(tx, projectId);
      await validateCapture(tx);
      const winner = await replay(tx);
      if (winner) {
        if (pdfPage) await validateCapture(tx, "replay");
        return winner;
      }
      if (pdfPage) await validateCapture(tx, "publish");

      let sourceId: string;
      if ("id" in input.source) {
        sourceId = input.source.id;
        const source = await readLibrarySource(tx, projectId, sourceId);
        if (
          input.provenance.kind === "page_picture" &&
          source.kind !== "web_page"
        ) {
          throw new CatalogConflictError(
            "Choose a web-page source for the picture.",
          );
        }
      } else {
        sourceId = randomUUID();
        if (
          !(await insertLibrarySource(
            tx,
            projectId,
            sourceId,
            actor.userId,
            input.savedAt ?? this.now().toISOString(),
            input.source.create,
          ))
        ) {
          throw new CatalogConflictError(
            "Could not create the image source. Try again.",
          );
        }
      }
      const inserted = await insertLibraryItem(
        tx,
        projectId,
        id,
        actor.userId,
        input.savedAt ?? this.now().toISOString(),
        { kind: "still", sourceId, content, notes: "", topics },
        retry,
      );
      if (!inserted)
        throw new CatalogConflictError(
          "This idempotency key was already used for a different request.",
        );
      await insertStillAssets(tx, projectId, id, references, input.provenance);
      return (await readLibraryItemRow(tx, projectId, id)).item;
    });
  }

  async createExtensionCapture(
    actor: Actor,
    projectId: string,
    request: ExtensionCaptureRequest,
    rasters: ExtensionCaptureRasters,
    loadAudio?: () => Promise<{
      analysis: Omit<AudioAssetManifest, "playbackSha256">;
      bytes: Uint8Array;
    }>,
    savedAt?: string,
  ): Promise<ExtensionCaptureReceipt> {
    const input = ExtensionCaptureRequestSchema.parse(request);
    if (input.kind !== "audio" && input.repairCaptureId) {
      const originalId = input.repairCaptureId;
      return this.write(actor, projectId, async (tx) => {
        const original = (
          await tx.query<{ source_id: string; item_id: string | null }>(
            `SELECT c.source_id,c.item_id FROM extension_captures c
           LEFT JOIN library_items i ON i.project_id=c.project_id AND i.id=c.item_id
           WHERE c.project_id=$1 AND c.capture_id=$2 AND c.actor_id=$3 AND c.kind=$4 AND c.page_url=$5
             AND (c.kind='page' OR i.content->>'text'=$6) FOR UPDATE OF c`,
            [
              projectId,
              originalId,
              actor.userId,
              input.kind,
              input.url,
              input.kind === "quote" ? input.quote.text : null,
            ],
          )
        ).rows[0];
        if (!original)
          throw new CatalogConflictError(
            "The repair code does not match this capture.",
          );
        const current = await readExtensionCaptureReceipt(
          tx,
          projectId,
          originalId,
        );
        const missing: ExtensionCaptureRasters = {};
        for (const role of current.missingPictures) {
          if (rasters[role]) missing[role] = rasters[role];
        }
        if (!Object.keys(missing).length) return current;
        // Lock the actual quote before adding a passage. A repair may fill an
        // absent highlight, but cannot replace an editorially changed one.
        if (original.item_id && input.kind === "quote") {
          const locked = await tx.query<{
            text: string;
            incompatible: boolean;
          }>(
            `SELECT content->>'text' AS text,
               (content ? 'highlight' AND content->'highlight' IS DISTINCT FROM $3::jsonb) AS incompatible
             FROM library_items WHERE project_id=$1 AND id=$2 FOR UPDATE`,
            [
              projectId,
              original.item_id,
              JSON.stringify(input.quote.highlight ?? null),
            ],
          );
          const quote = locked.rows[0];
          if (
            !quote ||
            quote.text !== input.quote.text ||
            (missing.passage && quote.incompatible)
          )
            throw await editorialConflict(
              tx,
              "library_items",
              projectId,
              original.item_id,
              "The saved quote or highlight changed. Reload before repairing the passage.",
            );
        }
        const refs = await keepExtensionCaptureAssets(
          this.store,
          projectId,
          originalId,
          missing,
        );
        await insertExtensionCaptureAssets(
          tx,
          projectId,
          originalId,
          original.source_id,
          original.item_id ?? undefined,
          refs,
          input.url,
          actor.userId,
          this.now().toISOString(),
        );
        if (
          original.item_id &&
          missing.passage &&
          input.kind === "quote" &&
          input.quote.highlight
        ) {
          await tx.query(
            `UPDATE library_items SET content=jsonb_set(content,'{highlight}',$3::jsonb), version=version+1,updated_at=$4,editorial_actor_id=$5,editorial_version=version+1 WHERE project_id=$1 AND id=$2 AND NOT (content ? 'highlight')`,
            [
              projectId,
              original.item_id,
              JSON.stringify(input.quote.highlight),
              this.now().toISOString(),
              actor.userId,
            ],
          );
        }
        return readExtensionCaptureReceipt(tx, projectId, originalId);
      });
    }
    const captureId = input.requestId;
    const fingerprint = extensionCaptureFingerprint(input);
    const replay = async (tx: Session) => {
      const { rows } = await tx.query<{
        actor_id: string;
        request_fingerprint: string;
      }>(
        `SELECT actor_id,request_fingerprint FROM extension_captures
         WHERE project_id=$1 AND capture_id=$2`,
        [projectId, captureId],
      );
      const existing = rows[0];
      if (!existing) return undefined;
      if (
        existing.actor_id !== actor.userId ||
        existing.request_fingerprint !== fingerprint
      )
        throw new CatalogConflictError(
          "This capture request key is already in use.",
        );
      return readExtensionCaptureReceipt(tx, projectId, captureId);
    };
    const lock = (tx: Session) =>
      tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 79))", [
        `${projectId}:${captureId}`,
      ]);

    // A successful earlier transaction should never rewrite its immutable
    // images. This check also gives retries the original receipt before any
    // object-store work occurs.
    const earlier = await this.write(actor, projectId, async (tx) => {
      await lock(tx);
      return replay(tx);
    });
    if (earlier) return earlier;

    // Legacy/link-only audio saves retain their original receipt. Topic-bearing
    // audio needs a real Library item and verified bounds, not a fictitious range.
    // Do not touch the URL on a committed replay.
    const taggedAudio = input.kind === "audio" && Boolean(input.topics?.length);
    const preparedAudio = taggedAudio
      ? await (async () => {
          if (!loadAudio)
            throw new CatalogConflictError(
              "Import the audio before adding topics.",
            );
          const { analysis, bytes } = await loadAudio();
          const manifest = AudioAssetManifestSchema.parse({
            ...analysis,
            playbackSha256: audioDigest(bytes),
          });
          const id = randomUUID();
          return {
            id,
            ref: await keepAudioAsset(
              this.store,
              projectId,
              id,
              manifest,
              bytes,
            ),
            durationMs: manifest.durationMs,
          };
        })()
      : undefined;
    const references = await keepExtensionCaptureAssets(
      this.store,
      projectId,
      captureId,
      rasters,
    );
    return this.write(actor, projectId, async (tx) => {
      await lock(tx);
      const alreadySaved = await replay(tx);
      if (alreadySaved) return alreadySaved;

      const originalSource = captureSourceRequest(input);
      const audioTitle =
        input.kind === "audio"
          ? input.title ||
            new URL(input.url).pathname.split("/").pop()?.slice(0, 500) ||
            "Audio"
          : undefined;
      const sourceRequest = preparedAudio
        ? CreateSourceRequestSchema.parse({
            ...originalSource,
            bibliography: {
              ...originalSource.bibliography,
              title: automatic(audioTitle!),
            },
            details: { durationMs: preparedAudio.durationMs },
          })
        : originalSource;
      let sourceId: string | undefined;
      if (input.kind !== "audio") {
        await lockSourceIdentity(tx, projectId);
        const url = sourceRequest.bibliography.url?.value;
        if (!url)
          throw new CatalogConflictError("A page capture needs its URL.");
        sourceId = await findArticle(tx, projectId, articleIdentity(url));
      }
      const sourceDisposition = sourceId ? "reused" : "created";
      if (!sourceId) {
        const retry = createRetry(sourceRequest);
        sourceId = preparedAudio?.id ?? randomUUID();
        if (
          !(await insertLibrarySource(
            tx,
            projectId,
            sourceId,
            actor.userId,
            savedAt ?? this.now().toISOString(),
            sourceRequest,
            retry,
          ))
        ) {
          sourceId = await readCreateReplay(
            tx,
            "library_sources",
            projectId,
            actor.userId,
            retry,
          );
          if (!sourceId)
            throw new CatalogConflictError(
              "The source could not be saved. Try again.",
            );
        }
      }

      if (input.kind === "page")
        await addSourceTopics(
          tx,
          projectId,
          sourceId,
          input.topics,
          savedAt ?? this.now().toISOString(),
        );
      let itemId: string | undefined;
      if (input.kind === "quote") {
        const itemRequest = captureItemRequest(input, sourceId);
        const itemRetry = createRetry(itemRequest);
        const existingItem = await readCreateReplay(
          tx,
          "library_items",
          projectId,
          actor.userId,
          itemRetry,
        );
        itemId = existingItem ?? randomUUID();
        if (!existingItem) {
          if (
            !(await insertLibraryItem(
              tx,
              projectId,
              itemId,
              actor.userId,
              savedAt ?? this.now().toISOString(),
              itemRequest,
              itemRetry,
            ))
          ) {
            const winner = await readCreateReplay(
              tx,
              "library_items",
              projectId,
              actor.userId,
              itemRetry,
            );
            if (!winner)
              throw new CatalogConflictError(
                "The quote could not be saved. Try again.",
              );
            itemId = winner;
          }
        }
      }

      if (preparedAudio && input.kind === "audio") {
        // The existing receipt CHECK requires item_id=NULL for audio. Keep that
        // receipt shape; the real audio item, asset, topics and receipt commit
        // together under the same project/actor/request lock.
        if (sourceId !== preparedAudio.id)
          throw new CatalogConflictError(
            "The audio source already exists with different capture details.",
          );
        await insertAudioReference(tx, projectId, sourceId, preparedAudio.ref);
        const item = CreateItemRequestSchema.parse({
          kind: "audio",
          sourceId,
          idempotencyKey: input.requestId,
          topics: input.topics,
          notes: "",
          content: {
            title: audioTitle,
            startMs: 0,
            endMs: preparedAudio.durationMs,
          },
        });
        if (
          !(await insertLibraryItem(
            tx,
            projectId,
            randomUUID(),
            actor.userId,
            savedAt ?? this.now().toISOString(),
            item,
            createRetry(item),
          ))
        )
          throw new CatalogConflictError(
            "The audio item could not be saved. Try again.",
          );
      }
      const now = savedAt ?? this.now().toISOString();
      await tx.query(
        `INSERT INTO extension_captures(
             project_id,capture_id,actor_id,kind,request_fingerprint,
             source_id,item_id,page_url,created_at,source_disposition,page_note
           ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          projectId,
          captureId,
          actor.userId,
          input.kind,
          fingerprint,
          sourceId,
          itemId ?? null,
          capturePageUrl(input),
          now,
          sourceDisposition,
          input.kind === "page" ? (input.notes ?? null) : null,
        ],
      );
      await insertExtensionCaptureAssets(
        tx,
        projectId,
        captureId,
        sourceId,
        itemId,
        references,
        input.url,
        actor.userId,
        now,
      );
      return readExtensionCaptureReceipt(tx, projectId, captureId);
    });
  }

  /** Check ownership before the API reads the upload body. */
  async requireSavedPageCaptureOwner(
    actor: Actor,
    projectId: string,
    captureId: string,
  ) {
    const { rows } = await this.db.query(
      `SELECT 1 FROM extension_captures
       WHERE project_id=$1 AND capture_id=$2 AND actor_id=$3
         AND kind IN ('page','quote')
       UNION ALL
       SELECT 1 FROM library_saved_pages
       WHERE project_id=$1 AND capture_id=$2 AND saved_by=$3
       LIMIT 1`,
      [projectId, captureId, actor.userId],
    );
    if (!rows.length)
      throw new CatalogNotFoundError("Extension capture not found.");
  }

  /**
   * Adds the long page to a capture its author already saved (#904). The page
   * becomes readable only when one transaction has added all of it, and it
   * never changes afterwards. A repeat returns the page saved first.
   */
  async saveSavedPage(
    actor: Actor,
    projectId: string,
    captureId: string,
    input: VerifiedSavedPage,
  ): Promise<SavedPage> {
    const prepared = prepareSavedPage(input);
    const lock = (tx: Session) =>
      tx.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1::text, 904))",
        [`${projectId}:${captureId}`.toLowerCase()],
      );
    const earlier = async (tx: Session) => {
      const saved = await findSavedPageForCapture(tx, projectId, captureId);
      if (!saved) return undefined;
      if (
        saved.savedBy !== actor.userId ||
        saved.page.sha256 !== prepared.sha256
      )
        throw new CatalogConflictError(
          "This save already has a page. Save the page again to keep a new one.",
        );
      return saved.page;
    };
    // The capture is locked against deletion until the page is added.
    const captureSource = async (tx: Session) => {
      const { rows } = await tx.query<{ source_id: string }>(
        `SELECT source_id FROM extension_captures
         WHERE project_id=$1 AND capture_id=$2 AND actor_id=$3
           AND kind IN ('page','quote') FOR KEY SHARE`,
        [projectId, captureId, actor.userId],
      );
      if (!rows[0])
        throw new CatalogNotFoundError("Extension capture not found.");
      return rows[0].source_id;
    };
    const repeat = await this.write(actor, projectId, async (tx) => {
      await lock(tx);
      const saved = await earlier(tx);
      if (!saved) await captureSource(tx);
      return saved;
    });
    if (repeat) return repeat;

    const savedPageId = randomUUID();
    const written: { key: string; versionId: string }[] = [];
    let page: SavedPage;
    try {
      const objects = await keepSavedPageObjects(
        this.store,
        projectId,
        savedPageId,
        prepared,
        written,
      );
      page = await this.write(actor, projectId, async (tx) => {
        await lock(tx);
        const winner = await earlier(tx);
        if (winner) return winner;
        await insertSavedPage(tx, {
          projectId,
          savedPageId,
          sourceId: await captureSource(tx),
          captureId,
          actorId: actor.userId,
          now: this.now().toISOString(),
          prepared,
          objects,
        });
        return readSavedPage(tx, projectId, savedPageId);
      });
    } catch (error) {
      // The answer to a commit can be lost. Under the same lock, see whether
      // this page was saved after all before removing any of its files. If the
      // database can't say, keep them: they are private and unreachable.
      const committed = await catalogTransaction(this.db, async (tx) => {
        await lock(tx);
        return findSavedPageForCapture(tx, projectId, captureId);
      }).catch(() => "unknown" as const);
      if (committed === "unknown") throw error;
      if (committed?.page.id === savedPageId) return committed.page;
      await removeSavedPageObjects(this.store, written);
      throw error;
    }
    // An identical save finished first, so this one's files are not needed.
    if (page.id !== savedPageId)
      await removeSavedPageObjects(this.store, written);
    return page;
  }

  async getSavedPage(actor: Actor, projectId: string, savedPageId: string) {
    await this.authorizeRead(actor, projectId);
    return readSavedPage(this.db, projectId, savedPageId);
  }

  async listSavedPagesForSource(
    actor: Actor,
    projectId: string,
    sourceId: string,
    page: { limit: number; offset: number },
  ) {
    await this.authorizeRead(actor, projectId);
    return listSavedPages(this.db, projectId, { sourceId, ...page });
  }

  async getSavedPageWords(
    actor: Actor,
    projectId: string,
    savedPageId: string,
  ) {
    await this.authorizeRead(actor, projectId);
    return readSavedPageWords(this.db, this.store, projectId, savedPageId);
  }

  async getSavedPageStrip(
    actor: Actor,
    projectId: string,
    savedPageId: string,
    index: number,
  ) {
    await this.authorizeRead(actor, projectId);
    return readSavedPageStrip(
      this.db,
      this.store,
      projectId,
      savedPageId,
      index,
    );
  }

  /** The exact text of a run of words, or why it can't be a quote. */
  private async savedPageText(
    projectId: string,
    savedPageId: string,
    words: SavedPageWordRange,
  ) {
    const { text } = await readSavedPageWords(
      this.db,
      this.store,
      projectId,
      savedPageId,
    );
    if (words.end >= text.words.length)
      throw new CatalogConflictError(
        "Those words aren't on this saved page. Reload it and select them again.",
      );
    const excerpt = savedPageExcerpt(text.words, words);
    if (excerpt.length > 100_000)
      throw new CatalogConflictError(
        "This selection is too long (maximum 100,000 characters). Select a shorter passage.",
      );
    return excerpt;
  }

  /**
   * Logs words selected on a saved web page (#865). The page never changes, so
   * its words are read before the write; the text comes from them, not from
   * the caller.
   */
  async captureSavedPageQuote(
    actor: Actor,
    projectId: string,
    savedPageId: string,
    request: SavedPageQuoteRequest,
  ) {
    await this.authorizeRead(actor, projectId);
    const page = await readSavedPage(this.db, projectId, savedPageId);
    const { words, speaker, speakerTitle, ...rest } = request;
    const input = CreateItemRequestSchema.parse({
      ...rest,
      kind: "quote",
      sourceId: page.sourceId,
      content: {
        text: await this.savedPageText(projectId, savedPageId, words),
        ...(speaker ? { speaker } : {}),
        ...(speakerTitle ? { speakerTitle } : {}),
      },
    });
    const retry = createRetry(
      input,
      `saved-page:quote:${savedPageId}:${words.start}:${words.end}`,
    );
    return this.write(actor, projectId, async (tx) => {
      const id = randomUUID();
      const created = await insertLibraryItem(
        tx,
        projectId,
        id,
        actor.userId,
        this.now().toISOString(),
        input,
        retry,
      );
      if (created)
        await putSavedPageQuote(tx, projectId, {
          itemId: id,
          savedPageId,
          words,
        });
      const saved = created
        ? id
        : await readCreateReplay(
            tx,
            "library_items",
            projectId,
            actor.userId,
            retry,
          );
      if (!saved)
        throw new CatalogConflictError("Couldn't save this quote. Try again.");
      return (await readLibraryItemRow(tx, projectId, saved)).item;
    });
  }

  /** Null for a quote that wasn't made on a saved page. */
  async getSavedPageQuote(actor: Actor, projectId: string, itemId: string) {
    await this.authorizeRead(actor, projectId);
    const { item } = await readLibraryItemRow(this.db, projectId, itemId);
    return (await findSavedPageQuote(this.db, projectId, item.id)) ?? null;
  }

  /** Moves a quote to other words on the page it was made on. */
  async updateSavedPageQuote(
    actor: Actor,
    projectId: string,
    itemId: string,
    { expectedVersion, words }: SavedPageQuoteUpdate,
  ) {
    const link = await this.getSavedPageQuote(actor, projectId, itemId);
    if (!link)
      throw new CatalogConflictError(
        "This quote wasn't made by selecting words on a saved page.",
      );
    const text = await this.savedPageText(projectId, link.savedPageId, words);
    return this.write(actor, projectId, async (tx) => {
      const { rows } = await tx.query(
        `UPDATE library_items SET content=jsonb_set(content,'{text}',to_jsonb($4::text)),
           version=version+1,updated_at=$5,editorial_actor_id=$6,editorial_version=version+1
         WHERE project_id=$1 AND id=$2 AND version=$3 AND kind='quote' RETURNING id`,
        [
          projectId,
          itemId,
          expectedVersion,
          text,
          this.now().toISOString(),
          actor.userId,
        ],
      );
      if (!rows.length)
        throw await editorialConflict(
          tx,
          "library_items",
          projectId,
          itemId,
          "Reload the updated item before saving edits.",
        );
      await putSavedPageQuote(tx, projectId, { ...link, words });
      return (await readLibraryItemRow(tx, projectId, itemId)).item;
    });
  }

  async annotateExtensionCapture(
    actor: Actor,
    projectId: string,
    captureId: string,
    request: CaptureAnnotation,
  ) {
    const input = CaptureAnnotationSchema.parse(request);
    return this.write(actor, projectId, async (tx) => {
      const capture = (
        await tx.query<{
          kind: "page" | "quote";
          source_id: string;
          item_id: string | null;
          page_note: string | null;
        }>(
          `SELECT kind,source_id,item_id,page_note FROM extension_captures
           WHERE project_id=$1 AND capture_id=$2 AND actor_id=$3
             AND kind IN ('page','quote') FOR UPDATE`,
          [projectId, captureId, actor.userId],
        )
      ).rows[0];
      if (!capture) throw new CatalogNotFoundError("Capture not found.");
      const now = this.now().toISOString();
      const checkNote = (current: string) => {
        if (
          input.note &&
          current !== input.note.expected &&
          current !== input.note.value
        )
          throw new CatalogConflictError(
            "The saved note changed. Reload it before editing.",
          );
      };
      if (capture.kind === "page") {
        const current = capture.page_note ?? "";
        checkNote(current);
        if (input.note && input.note.value !== current)
          await tx.query(
            "UPDATE extension_captures SET page_note=$3 WHERE project_id=$1 AND capture_id=$2",
            [projectId, captureId, input.note.value],
          );
        await addSourceTopics(
          tx,
          projectId,
          capture.source_id,
          input.topics,
          now,
        );
        return { notes: input.note?.value ?? current };
      }
      const id = capture.item_id!;
      // Serialize with ordinary Research edits; never replace another editor's
      // note or remove topics added since the toolbar was opened.
      await tx.query(
        "SELECT id FROM library_items WHERE project_id=$1 AND id=$2 FOR UPDATE",
        [projectId, id],
      );
      const { item } = await readLibraryItemRow(tx, projectId, id);
      checkNote(item.notes);
      const existing = new Set(item.topics.map(normalizeTagName));
      const added = (input.topics ?? []).filter(
        (name) => !existing.has(normalizeTagName(name)),
      );
      if (new Set([...existing, ...added.map(normalizeTagName)]).size > 50)
        throw new CatalogConflictError("A quote can have at most 50 topics.");
      if (added.length || (input.note && input.note.value !== item.notes)) {
        await tx.query(
          `UPDATE library_items SET notes=$3,version=version+1,updated_at=$4,
           editorial_actor_id=$5,editorial_version=version+1
           WHERE project_id=$1 AND id=$2`,
          [projectId, id, input.note?.value ?? item.notes, now, actor.userId],
        );
        await addTopics(tx, false, projectId, id, added, now);
      }
      return { notes: input.note?.value ?? item.notes };
    });
  }

  async getExtensionCapture(
    actor: Actor,
    projectId: string,
    captureId: string,
  ) {
    await this.authorizeRead(actor, projectId);
    return readExtensionCaptureReceipt(this.db, projectId, captureId);
  }

  async getExtensionCaptureAsset(
    actor: Actor,
    projectId: string,
    captureId: string,
    role: ExtensionCaptureAssetRole,
    revisionId?: string,
  ) {
    await this.authorizeRead(actor, projectId);
    return readExtensionCaptureAsset(
      this.db,
      this.store,
      projectId,
      captureId,
      role,
      revisionId,
    );
  }

  async getExtensionCaptureForItem(
    actor: Actor,
    projectId: string,
    itemId: string,
  ) {
    await this.authorizeRead(actor, projectId);
    const capture = await this.findExtensionCaptureForItem(projectId, itemId);
    if (!capture)
      throw new CatalogNotFoundError(
        "No browser capture is linked to this item.",
      );
    return capture;
  }

  private async findExtensionCaptureForItem(projectId: string, itemId: string) {
    const { rows } = await this.db.query<{ capture_id: string }>(
      `SELECT capture_id FROM extension_captures
       WHERE project_id=$1 AND item_id=$2 ORDER BY created_at DESC, capture_id
       LIMIT 1`,
      [projectId, itemId],
    );
    const captureId = rows[0]?.capture_id;
    return captureId
      ? readExtensionCaptureReceipt(this.db, projectId, captureId)
      : undefined;
  }

  async getVisibleQuote(actor: Actor, projectId: string, itemId: string) {
    const item = await this.getItem(actor, projectId, itemId);
    if (item.kind !== "quote" || item.hidden)
      throw new CatalogNotFoundError("Visible quote not found.");
    const source = await readLibrarySource(this.db, projectId, item.sourceId);
    if (source.hidden)
      throw new CatalogNotFoundError("Visible quote not found.");
    return item;
  }

  private async pdfPassagePage(
    projectId: string,
    item: Extract<LibraryItem, { kind: "quote" }>,
  ) {
    const page = item.content.highlight?.page;
    if (page === undefined) return undefined;
    // Only selected PDF quotes are bound to the retained page picture.
    const { rows } = await this.db.query(
      `SELECT 1 FROM library_items
       WHERE project_id=$1 AND id=$2 AND source_id=$3 AND pdf_page_number=$4`,
      [projectId, item.id, item.sourceId, page],
    );
    return rows.length ? page : undefined;
  }

  private async savedPagePassage(
    projectId: string,
    item: Extract<LibraryItem, { kind: "quote" }>,
  ) {
    const link = await findSavedPageQuote(this.db, projectId, item.id);
    if (!link) return undefined;
    const { savedPageId, words } = link;
    const page = await readSavedPage(this.db, projectId, savedPageId);
    if (page.sourceId !== item.sourceId) return undefined;
    const { text } = await readSavedPageWords(
      this.db,
      this.store,
      projectId,
      savedPageId,
    );
    if (words.end >= text.words.length) return undefined;
    const selected = text.words.slice(words.start, words.end + 1);
    const { scale } = page;
    // One existing picture must contain the entire saved selection.
    const first = selected[0];
    if (!first) return undefined;
    const strip = page.strips.find(
      ({ top, height }) =>
        first.y * scale >= top && first.y * scale < top + height,
    );
    if (!strip) return undefined;
    const { top, width, height, index } = strip;
    const rectangles = selected.map((word) => ({
      x: word.x * scale,
      y: word.y * scale - top,
      width: word.width * scale,
      height: word.height * scale,
    }));
    const pixelRectangles = rectangles.map((box) => {
      const x = Math.floor(box.x);
      const y = Math.floor(box.y);
      return {
        x,
        y,
        width: Math.ceil(box.x + box.width) - x,
        height: Math.ceil(box.y + box.height) - y,
      };
    });
    const normalizedRectangles = rectangles.map((box) => ({
      x: box.x / width,
      y: box.y / height,
      width: box.width / width,
      height: box.height / height,
    }));
    const geometry = { width, height, pixelRectangles, normalizedRectangles };
    if (!hasPassageRectangles(geometry)) return undefined;
    return { savedPageId, index, strip, geometry };
  }

  async getQuotePassageStrip(
    actor: Actor,
    projectId: string,
    savedPageId: string,
    index: number,
    pin: { quoteId: string; versionId: string; sha256: string },
  ) {
    const quote = await this.getVisibleQuote(actor, projectId, pin.quoteId);
    const passage = await this.savedPagePassage(projectId, quote);
    if (
      passage?.savedPageId !== savedPageId ||
      passage.index !== index ||
      passage.strip.sha256 !== pin.sha256
    )
      throw new CatalogNotFoundError("Quote passage picture not found.");
    const object = await readSavedPageStrip(
      this.db,
      this.store,
      projectId,
      savedPageId,
      index,
    );
    if (object.versionId !== pin.versionId || object.sha256 !== pin.sha256)
      throw new CatalogNotFoundError("Quote passage picture not found.");
    return object;
  }

  async getQuotePassagePicture(
    actor: Actor,
    projectId: string,
    sourceId: string,
    itemId: string,
  ) {
    const item = await this.getVisibleQuote(actor, projectId, itemId);
    if (item.sourceId !== sourceId)
      throw new CatalogNotFoundError("Visible quote not found.");
    const capture = await this.findExtensionCaptureForItem(projectId, itemId);
    const passage = capture?.assets.find(({ role }) => role === "passage");
    if (
      capture?.kind === "quote" &&
      capture.sourceId === item.sourceId &&
      passage &&
      hasPassageRectangles(passage)
    ) {
      const {
        revisionId,
        versionId,
        sha256,
        byteCount,
        mimeType,
        width,
        height,
        normalizedRectangles,
        pixelRectangles,
      } = passage;
      return {
        state: "available" as const,
        captureId: capture.captureId,
        revisionId,
        versionId,
        sha256,
        byteCount,
        mimeType,
        width,
        height,
        normalizedRectangles,
        pixelRectangles,
      };
    }
    const saved = await this.savedPagePassage(projectId, item);
    if (saved) {
      const { savedPageId, index, strip, geometry } = saved;
      const { versionId, sha256 } = await readSavedPageStrip(
        this.db,
        this.store,
        projectId,
        savedPageId,
        index,
      );
      return {
        state: "available" as const,
        savedPageId,
        index,
        versionId,
        sha256,
        byteCount: strip.byteCount,
        mimeType: strip.mimeType,
        ...geometry,
      };
    }
    const page = await this.pdfPassagePage(projectId, item);
    if (page !== undefined) {
      const ref = await readPdfPageRow(this.db, projectId, item.sourceId, page);
      if (ref) {
        const raster = await readPdfAsset(
          this.store,
          projectId,
          item.sourceId,
          ref,
          page,
        );
        const png = Buffer.from(raster.bytes.subarray(0, 24));
        const width = png.readUInt32BE(16);
        const height = png.readUInt32BE(20);
        const normalizedRectangles = item.content.highlight!.rectangles;
        const pixelRectangles = normalizedRectangles.map((rectangle) => {
          const x = Math.floor(rectangle.x * width);
          const y = Math.floor(rectangle.y * height);
          return {
            x,
            y,
            width: Math.ceil((rectangle.x + rectangle.width) * width) - x,
            height: Math.ceil((rectangle.y + rectangle.height) * height) - y,
          };
        });
        const geometry = {
          width,
          height,
          normalizedRectangles,
          pixelRectangles,
        };
        if (hasPassageRectangles(geometry)) {
          const { versionId, sha256, byteSize: byteCount } = ref;
          return {
            state: "available" as const,
            page,
            versionId,
            sha256,
            byteCount,
            mimeType: "image/png" as const,
            ...geometry,
          };
        }
      }
    }
    return { state: "none" as const };
  }

  async getTopExtensionCaptureForSource(
    actor: Actor,
    projectId: string,
    sourceId: string,
  ) {
    await this.authorizeRead(actor, projectId);
    // Start with top assets, not capture history. Capture ordering (including
    // the ID tie-break) is the same as the unfiltered history endpoint.
    const { rows } = await this.db.query<{ capture_id: string }>(
      `SELECT c.capture_id FROM extension_capture_assets a
       JOIN extension_captures c
         ON c.project_id=a.project_id AND c.capture_id=a.capture_id
       WHERE a.project_id=$1 AND a.source_id=$2 AND a.role='top'
         AND c.source_id=$2
       ORDER BY c.created_at DESC, c.capture_id LIMIT 1`,
      [projectId, sourceId],
    );
    const captureId = rows[0]?.capture_id;
    return captureId
      ? readExtensionCaptureReceipt(this.db, projectId, captureId)
      : undefined;
  }

  async listExtensionCapturesForSource(
    actor: Actor,
    projectId: string,
    sourceId: string,
    offset: number,
  ) {
    await this.authorizeRead(actor, projectId);
    const { rows } = await this.db.query<{ capture_id: string }>(
      `SELECT capture_id FROM extension_captures
       WHERE project_id=$1 AND source_id=$2 ORDER BY created_at DESC, capture_id LIMIT 50 OFFSET $3`,
      [projectId, sourceId, offset],
    );
    return Promise.all(
      rows.map(({ capture_id }) =>
        readExtensionCaptureReceipt(this.db, projectId, capture_id),
      ),
    );
  }

  async getStillManifest(actor: Actor, projectId: string, itemId: string) {
    await this.authorizeRead(actor, projectId);
    return readStillManifest(this.db, projectId, itemId);
  }

  async getStillObject(
    actor: Actor,
    projectId: string,
    itemId: string,
    role: StillAssetRole,
  ) {
    await this.authorizeRead(actor, projectId);
    return readStillObject(this.db, this.store, projectId, itemId, role);
  }

  async updateItem(
    actor: Actor,
    projectId: string,
    id: string,
    input: UpdateItemRequest,
  ) {
    return this.write(actor, projectId, async (tx) => {
      const { item, legacy } = await readLibraryItemRow(tx, projectId, id);
      if (item.version !== input.expectedVersion)
        throw await editorialConflict(
          tx,
          legacy ? "clip_candidates" : "library_items",
          projectId,
          id,
          "Reload the updated item before saving edits.",
        );
      if ("latestDisplayText" in input) {
        if (item.kind !== "quote")
          throw new CatalogConflictError("Only quotes have display text.");
        const { rows } = await tx.query(
          `UPDATE library_items SET content=jsonb_set(content,'{latestDisplayText}',to_jsonb($4::text)),
             version=version+1,updated_at=$5,editorial_actor_id=$6,editorial_version=version+1
           WHERE project_id=$1 AND id=$2 AND version=$3 AND kind='quote' RETURNING id`,
          [
            projectId,
            id,
            input.expectedVersion,
            input.latestDisplayText,
            this.now().toISOString(),
            actor.userId,
          ],
        );
        if (!rows.length)
          throw await editorialConflict(
            tx,
            "library_items",
            projectId,
            id,
            "Reload the updated item before saving edits.",
          );
        return (await readLibraryItemRow(tx, projectId, id)).item;
      }
      const content =
        item.kind === "quote" &&
        input.content &&
        item.content.latestDisplayText !== undefined
          ? {
              ...input.content,
              latestDisplayText: item.content.latestDisplayText,
            }
          : (input.content ?? item.content);
      const updated = LibraryItemSchema.parse({
        ...item,
        content,
      });
      if (item.kind === "quote" && updated.kind === "quote" && input.content) {
        const { rows } = await tx.query<{ pdf_page_number: number }>(
          `SELECT pdf_page_number FROM library_items WHERE project_id=$1 AND id=$2 AND pdf_page_number IS NOT NULL`,
          [projectId, id],
        );
        if (item.content.pdfTypedPage) {
          if (updated.content.highlight)
            throw new CatalogConflictError(
              "A typed PDF quote cannot have a selected-text highlight.",
            );
          updated.content.pdfTypedPage = item.content.pdfTypedPage;
          updated.content.location = item.content.location;
        }
        if (rows.length) {
          if (updated.content.text !== item.content.text)
            throw new CatalogConflictError(
              "The captured text of a PDF quote cannot be changed.",
            );
          updated.content.highlight = item.content.highlight!;
        }
        if (
          updated.content.text !== item.content.text &&
          (await findSavedPageQuote(tx, projectId, id))
        )
          throw new CatalogConflictError(
            "This quote's words come from its saved page. To change them, open Page picture and select other words.",
          );
      }
      if (updated.kind === "audio" && input.content)
        await validateAudioSelection(
          tx,
          projectId,
          updated.sourceId,
          updated.content,
        );
      if (
        updated.kind === "clip" &&
        input.content &&
        (!legacy || updated.content.transcriptSelection)
      )
        updated.content = await resolveLocalVideoClipContent(
          tx,
          await readLibrarySource(tx, projectId, updated.sourceId),
          updated.content,
        );
      const now = this.now().toISOString();
      let saved;
      if (legacy && item.kind === "clip" && updated.kind === "clip") {
        const before = item.content;
        const after = updated.content;
        if (
          before.startMs !== after.startMs ||
          before.endMs !== after.endMs ||
          before.text !== after.text ||
          before.originalText !== after.originalText
        )
          throw new CatalogConflictError(
            "Existing transcript evidence is immutable.",
          );
        saved = await tx.query(
          `UPDATE clip_candidates SET library_title=$4,library_speaker=$5,notes=COALESCE($6,notes),
          version=version+1,updated_at=$7,editorial_actor_id=$8,editorial_version=version+1 WHERE project_id=$1 AND id=$2 AND version=$3 RETURNING id`,
          [
            projectId,
            id,
            input.expectedVersion,
            after.title ?? null,
            after.speaker ?? null,
            input.notes ?? null,
            now,
            actor.userId,
          ],
        );
      } else {
        saved = await tx.query(
          `UPDATE library_items SET content=$4,notes=COALESCE($5,notes),version=version+1,updated_at=$6,editorial_actor_id=$7,editorial_version=version+1
          WHERE project_id=$1 AND id=$2 AND version=$3 RETURNING id`,
          [
            projectId,
            id,
            input.expectedVersion,
            JSON.stringify(updated.content),
            input.notes ?? null,
            now,
            actor.userId,
          ],
        );
      }
      if (!saved.rows.length)
        throw await editorialConflict(
          tx,
          legacy ? "clip_candidates" : "library_items",
          projectId,
          id,
          "Reload the updated item before saving edits.",
        );
      if (input.topics) {
        await tx.query(
          legacy
            ? "DELETE FROM clip_candidate_tags WHERE clip_id=$1"
            : "DELETE FROM library_item_topics WHERE item_id=$1",
          [id],
        );
        await addTopics(tx, legacy, projectId, id, input.topics, now);
      }
      if (legacy) {
        const fields = [
          ...(input.notes === undefined ? [] : ["notes"]),
          ...(input.topics === undefined ? [] : ["tags"]),
          ...(input.content === undefined ? [] : ["content"]),
        ];
        await tx.query(
          `INSERT INTO sync_events(project_id,event_type,entity_id,server_version,payload,created_at)
          VALUES($1,'clip_candidate.updated',$2,$3,$4,$5)`,
          [
            projectId,
            id,
            input.expectedVersion + 1,
            JSON.stringify({ clipId: id, fields }),
            now,
          ],
        );
      }
      return (await readLibraryItemRow(tx, projectId, id)).item;
    });
  }

  /** Hide or show a Library item for the team. Repeating the state is safe. */
  async setItemHidden(
    actor: Actor,
    projectId: string,
    id: string,
    hidden: boolean,
    {
      undoHideId,
      undoHiddenAt,
    }: {
      undoHideId?: string | undefined;
      undoHiddenAt?: string | undefined;
    } = {},
  ) {
    return this.write(actor, projectId, async (tx) => {
      // A hide row may not exist yet. Serialize this visibility decision
      // with dialog imports, which hold the same project identity lock.
      await lockSourceIdentity(tx, projectId);
      await readLibraryEntry(tx, projectId, id);
      let hideId: string | null = null;
      let undoMissed = false;
      if (!hidden && undoHideId !== undefined) {
        // Compare the ID in the DELETE, including when the hide row is absent.
        const removed = await tx.query(
          `DELETE FROM library_item_hides
            WHERE project_id=$1 AND item_id=$2 AND hide_id=$3
            RETURNING item_id`,
          [projectId, id, undoHideId],
        );
        undoMissed = !removed.rows.length;
      } else if (hidden) {
        const { rows } = await tx.query<{ hide_id: string }>(
          `INSERT INTO library_item_hides(project_id,item_id,hidden_at,hidden_by)
           VALUES($1,$2,$3,$4) ON CONFLICT (project_id,item_id) DO NOTHING
           RETURNING hide_id`,
          [projectId, id, this.now().toISOString(), actor.userId],
        );
        hideId = rows[0]?.hide_id ?? null;
      } else if (undoHiddenAt !== undefined) {
        throw new CatalogConflictError(
          "Reload the Library before undoing this hide.",
        );
      } else {
        await tx.query(
          "DELETE FROM library_item_hides WHERE project_id=$1 AND item_id=$2",
          [projectId, id],
        );
      }
      const item = await readLibraryEntry(tx, projectId, id);
      if (undoMissed && item.hidden) {
        const { rows } = await tx.query<{ name: string | null }>(
          `SELECT u.display_name AS name
             FROM library_item_hides h LEFT JOIN users u ON u.id=h.hidden_by
            WHERE h.project_id=$1 AND h.item_id=$2`,
          [projectId, id],
        );
        const name = rows[0]?.name;
        throw new CatalogConflictError(
          name
            ? `${name} hid this item again. Reload to see it.`
            : "This item was hidden again. Reload to see it.",
        );
      }
      return { ...item, hideId };
    });
  }

  // #290: remove records only; published object versions are retained forever.
  /** `isUsed` asks Authoring whether any script uses the item; undefined means
   * it could not say (#1058). It runs last, while the item is locked. */
  async deleteItem(
    actor: Actor,
    projectId: string,
    id: string,
    expectedVersion: number,
    isUsed?: (id: string) => Promise<boolean | undefined>,
  ) {
    await this.write(actor, projectId, async (tx) => {
      const { item, legacy } = await readLibraryItemRow(tx, projectId, id);
      const table = legacy ? "clip_candidates" : "library_items";
      const { rows } = await tx.query(
        `SELECT id FROM ${table} WHERE project_id=$1 AND id=$2 AND version=$3 FOR UPDATE`,
        [projectId, id, expectedVersion],
      );
      if (!rows.length)
        throw await editorialConflict(
          tx,
          table,
          projectId,
          id,
          `Reload the updated ${item.kind} before deleting it.`,
        );
      if (legacy) {
        const exported = await tx.query(
          `SELECT 1 FROM export_requests WHERE clip_id=$1
           UNION ALL SELECT 1 FROM logged_export_batch_items WHERE clip_id=$1 LIMIT 1`,
          [id],
        );
        if (exported.rows.length) throw new CatalogItemExportedError();
      }
      // Where Authoring is not connected, a quote deletes as it always has.
      const unchecked = item.kind === "quote" ? false : undefined;
      const used = isUsed ? await isUsed(id) : unchecked;
      if (used === undefined) throw new CatalogItemUseUnknownError();
      if (used) throw new CatalogItemInUseError();
      await tx.query(`DELETE FROM ${table} WHERE project_id=$1 AND id=$2`, [
        projectId,
        id,
      ]);
      await tx.query(
        "DELETE FROM library_item_hides WHERE project_id=$1 AND item_id=$2",
        [projectId, id],
      );
      // Authoring's clip list pages by these events.
      if (legacy)
        await tx.query(
          `INSERT INTO sync_events(project_id,event_type,entity_id,server_version,payload,created_at)
           VALUES($1,'clip_candidate.deleted',$2,$3,$4,$5)`,
          [
            projectId,
            id,
            expectedVersion + 1,
            JSON.stringify({ clipId: id }),
            this.now().toISOString(),
          ],
        );
    });
  }
}
