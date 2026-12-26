import { createHash } from "node:crypto";

import {
  savedPageRefusal,
  savedPageText,
  SavedPageMaxPictureBytes,
  SavedPageMaxStripBytes,
  SavedPageRefusalMessages,
  SavedPageSchema,
  SavedPageTextSchema,
  SavedPageVersion,
  type SavedPage,
  type SavedPageLayout,
  type SavedPageQuote,
  type SavedPageRefusal,
} from "@research-video/contracts";
import type { SqlDatabase } from "@research-video/db-cloud";
import type { TranscriptObjectStore } from "@research-video/storage";

import { CatalogNotFoundError } from "./catalog-errors.ts";

type Session = Pick<SqlDatabase, "query">;
type StripMimeType = "image/png" | "image/jpeg";

/** Strip bytes have been decoded, and their real size compared, by the caller. */
export type VerifiedSavedPage = Omit<SavedPageLayout, "strips"> & {
  strips: readonly {
    top: number;
    height: number;
    mimeType: StripMimeType;
    bytes: Uint8Array;
  }[];
};

export class SavedPageRefusedError extends Error {
  readonly statusCode = 400;
  readonly code: string;
  constructor(readonly reason: SavedPageRefusal) {
    super(SavedPageRefusalMessages[reason]);
    this.code = `saved_page_${reason}`;
  }
}

export class SavedPageUnavailableError extends Error {
  readonly statusCode = 503;
  readonly code = "saved_page_unavailable";
  constructor() {
    super("The saved page could not be verified. Try again later.");
  }
}

const digest = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");
const unavailable = (): never => {
  throw new SavedPageUnavailableError();
};
const wordsType = "application/json";

export function savedPageObjectKey(
  projectId: string,
  savedPageId: string,
  part: "words" | number,
  sha256: string,
) {
  const name = part === "words" ? part : `strip-${part}`;
  return `projects/${projectId.toLowerCase()}/saved-pages/${savedPageId.toLowerCase()}/${name}/${sha256}`;
}

type Pinned = {
  object_key: string;
  object_version_id: string;
  sha256: string;
  byte_size: number;
  published_project_id?: string | null;
  published_owner_id?: string | null;
};

async function readPinned(
  store: TranscriptObjectStore,
  key: string,
  pinned: Pinned,
  contentType: string,
) {
  if (pinned.object_key !== key) return unavailable();
  const object = await store
    .getBounded(key, pinned.object_version_id, pinned.byte_size)
    .catch(unavailable);
  if (
    !object ||
    object.key !== key ||
    object.versionId !== pinned.object_version_id ||
    object.contentType !== contentType ||
    object.sha256 !== pinned.sha256 ||
    object.bytes.byteLength !== pinned.byte_size ||
    digest(object.bytes) !== pinned.sha256
  )
    return unavailable();
  return object;
}

/** A page ready to store: checked again here, whoever the caller is. */
export function prepareSavedPage(page: VerifiedSavedPage) {
  const refusal = savedPageRefusal(page);
  if (refusal) throw new SavedPageRefusedError(refusal);
  let pictureBytes = 0;
  for (const { bytes } of page.strips) {
    pictureBytes += bytes.byteLength;
    if (!bytes.byteLength) throw new SavedPageRefusedError("invalid");
    if (
      bytes.byteLength > SavedPageMaxStripBytes ||
      pictureBytes > SavedPageMaxPictureBytes
    )
      throw new SavedPageRefusedError("too_much_data");
  }
  const words = Buffer.from(savedPageText(page));
  const strips = page.strips.map((strip) => ({
    ...strip,
    sha256: digest(strip.bytes),
  }));
  const { viewportWidth, documentHeight, scale, raster, warnings } = page;
  const wordsSha256 = digest(words);
  return {
    page,
    words,
    wordsSha256,
    strips,
    sha256: digest(
      JSON.stringify({
        version: SavedPageVersion,
        viewportWidth,
        documentHeight,
        scale,
        raster: { width: raster.width, height: raster.height },
        strips: strips.map(({ top, height, mimeType, sha256 }) => ({
          top,
          height,
          mimeType,
          sha256,
        })),
        words: wordsSha256,
        warnings: warnings.map(({ code, y }) => ({ code, y })),
      }),
    ),
  };
}
export type PreparedSavedPage = ReturnType<typeof prepareSavedPage>;

/**
 * Writes every file as a new version and reads it back. `written` names each
 * version as soon as it exists, so a failed save can remove exactly its own.
 */
export async function keepSavedPageObjects(
  store: TranscriptObjectStore,
  projectId: string,
  savedPageId: string,
  prepared: PreparedSavedPage,
  written: { key: string; versionId: string }[],
) {
  const keep = async (
    part: "words" | number,
    bytes: Uint8Array,
    sha256: string,
    contentType: string,
  ): Promise<Pinned> => {
    const key = savedPageObjectKey(projectId, savedPageId, part, sha256);
    const { versionId } = await store
      .put({ key, bytes, contentType, sha256 })
      .catch(unavailable);
    written.push({ key, versionId });
    const pinned = {
      object_key: key,
      object_version_id: versionId,
      sha256,
      byte_size: bytes.byteLength,
    };
    await readPinned(store, key, pinned, contentType);
    return pinned;
  };
  const strips: Pinned[] = [];
  for (const [index, strip] of prepared.strips.entries())
    strips.push(await keep(index, strip.bytes, strip.sha256, strip.mimeType));
  const words = await keep(
    "words",
    prepared.words,
    prepared.wordsSha256,
    wordsType,
  );
  return { strips, words };
}

/** Best effort: a leftover version is private and nothing refers to it. */
export async function removeSavedPageObjects(
  store: TranscriptObjectStore,
  written: readonly { key: string; versionId: string }[],
) {
  for (const { key, versionId } of written)
    await store.deleteVersion(key, versionId).catch(() => false);
}

export async function insertSavedPage(
  tx: Session,
  input: {
    projectId: string;
    savedPageId: string;
    sourceId: string;
    captureId: string;
    actorId: string;
    now: string;
    prepared: PreparedSavedPage;
    objects: Awaited<ReturnType<typeof keepSavedPageObjects>>;
  },
) {
  const { projectId, savedPageId, prepared, objects } = input;
  const { page } = prepared;
  await tx.query(
    `INSERT INTO library_saved_pages(
       project_id,saved_page_id,source_id,capture_id,contract_version,
       content_sha256,viewport_width,document_height,scale,raster_width,
       raster_height,strip_count,word_count,warnings,object_key,
       object_version_id,sha256,byte_size,saved_by,saved_at
     ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
    [
      projectId,
      savedPageId,
      input.sourceId,
      input.captureId,
      SavedPageVersion,
      prepared.sha256,
      page.viewportWidth,
      page.documentHeight,
      page.scale,
      page.raster.width,
      page.raster.height,
      page.strips.length,
      page.words.length,
      JSON.stringify(page.warnings),
      objects.words.object_key,
      objects.words.object_version_id,
      objects.words.sha256,
      objects.words.byte_size,
      input.actorId,
      input.now,
    ],
  );
  for (const [index, strip] of prepared.strips.entries()) {
    const object = objects.strips[index]!;
    await tx.query(
      `INSERT INTO library_saved_page_strips(
         project_id,saved_page_id,strip_index,top,width,height,mime_type,
         object_key,object_version_id,sha256,byte_size
       ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        projectId,
        savedPageId,
        index,
        strip.top,
        page.raster.width,
        strip.height,
        strip.mimeType,
        object.object_key,
        object.object_version_id,
        object.sha256,
        object.byte_size,
      ],
    );
  }
}

type PageRow = Pinned & {
  project_id: string;
  saved_page_id: string;
  source_id: string;
  capture_id: string;
  contract_version: number;
  content_sha256: string;
  viewport_width: number;
  document_height: number;
  scale: number;
  raster_width: number;
  raster_height: number;
  strip_count: number;
  word_count: number;
  warnings: unknown;
  saved_by: string;
  saved_at: Date | string;
  strips: {
    index: number;
    top: number;
    width: number;
    height: number;
    mimeType: StripMimeType;
    sha256: string;
    byteCount: number;
  }[];
};

// One statement, so a page deleted meanwhile is absent rather than incomplete.
const pages = `SELECT p.*, (
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'index',s.strip_index,'top',s.top,'width',s.width,'height',s.height,
      'mimeType',s.mime_type,'sha256',s.sha256,'byteCount',s.byte_size
    ) ORDER BY s.strip_index),'[]'::jsonb)
    FROM library_saved_page_strips s
    WHERE s.project_id=p.project_id AND s.saved_page_id=p.saved_page_id
  ) AS strips FROM library_saved_pages p`;

function mapPage(row: PageRow): SavedPage {
  const scale = Number(row.scale);
  const parsed = SavedPageSchema.safeParse({
    version: row.contract_version,
    id: row.saved_page_id,
    projectId: row.project_id,
    sourceId: row.source_id,
    captureId: row.capture_id,
    savedAt: new Date(row.saved_at).toISOString(),
    sha256: row.content_sha256,
    viewportWidth: Number(row.viewport_width),
    documentHeight: Number(row.document_height),
    scale,
    raster: { width: row.raster_width, height: row.raster_height },
    captured: {
      width: row.raster_width / scale,
      height: row.raster_height / scale,
    },
    strips: row.strips,
    words: {
      count: row.word_count,
      sha256: row.sha256,
      byteCount: row.byte_size,
    },
    warnings: row.warnings,
  });
  if (!parsed.success) return unavailable();
  // Never hand out a page with a missing or misplaced strip.
  const { strips, raster } = parsed.data;
  let bottom = 0;
  for (const [index, strip] of strips.entries()) {
    if (
      strip.index !== index ||
      strip.top !== bottom ||
      strip.width !== raster.width
    )
      return unavailable();
    bottom += strip.height;
  }
  if (strips.length !== row.strip_count || bottom !== raster.height)
    return unavailable();
  return parsed.data;
}

/** The page saved for a capture, with what decides whether a repeat matches. */
export async function findSavedPageForCapture(
  tx: Session,
  projectId: string,
  captureId: string,
) {
  const { rows } = await tx.query<PageRow>(
    `${pages} WHERE p.project_id=$1 AND p.capture_id=$2`,
    [projectId, captureId],
  );
  return rows[0] && { page: mapPage(rows[0]), savedBy: rows[0].saved_by };
}

async function pageRow(db: Session, projectId: string, savedPageId: string) {
  const { rows } = await db.query<PageRow>(
    `${pages} WHERE p.project_id=$1 AND p.saved_page_id=$2`,
    [projectId, savedPageId],
  );
  if (!rows[0]) throw new CatalogNotFoundError("Saved page not found.");
  return rows[0];
}

export async function readSavedPage(
  db: Session,
  projectId: string,
  savedPageId: string,
) {
  return mapPage(await pageRow(db, projectId, savedPageId));
}

/** Newest first. */
export async function listSavedPages(
  db: Session,
  projectId: string,
  query: { sourceId?: string; limit: number; offset: number },
) {
  const { rows } = await db.query<PageRow>(
    `${pages} WHERE p.project_id=$1 AND ($2::uuid IS NULL OR p.source_id=$2)
     ORDER BY p.saved_at DESC,p.saved_page_id LIMIT $3 OFFSET $4`,
    [projectId, query.sourceId ?? null, query.limit, query.offset],
  );
  return rows.map(mapPage);
}

/** The words file, byte for byte as saved. */
export async function readSavedPageWords(
  db: Session,
  store: TranscriptObjectStore,
  projectId: string,
  savedPageId: string,
) {
  const row = await pageRow(db, projectId, savedPageId);
  const page = mapPage(row);
  const object = await readPinned(
    store,
    savedPageObjectKey(
      row.published_project_id ?? projectId,
      row.published_owner_id ?? savedPageId,
      "words",
      row.sha256,
    ),
    row,
    wordsType,
  );
  let text: unknown;
  try {
    text = JSON.parse(Buffer.from(object.bytes).toString("utf8"));
  } catch {
    return unavailable();
  }
  const parsed = SavedPageTextSchema.safeParse(text);
  if (!parsed.success || parsed.data.words.length !== page.words.count)
    return unavailable();
  return { object, text: parsed.data };
}

export async function readSavedPageStrip(
  db: Session,
  store: TranscriptObjectStore,
  projectId: string,
  savedPageId: string,
  index: number,
) {
  const { rows } = await db.query<Pinned & { mime_type: StripMimeType }>(
    `SELECT object_key,object_version_id,sha256,byte_size,mime_type,published_project_id,published_owner_id
     FROM library_saved_page_strips
     WHERE project_id=$1 AND saved_page_id=$2 AND strip_index=$3`,
    [projectId, savedPageId, index],
  );
  const row = rows[0];
  if (!row) throw new CatalogNotFoundError("Saved page not found.");
  return readPinned(
    store,
    savedPageObjectKey(
      row.published_project_id ?? projectId,
      row.published_owner_id ?? savedPageId,
      index,
      row.sha256,
    ),
    row,
    row.mime_type,
  );
}

type QuoteRow = {
  item_id: string;
  saved_page_id: string;
  word_start: number;
  word_end: number;
};
const mapQuote = (row: QuoteRow): SavedPageQuote => ({
  itemId: row.item_id,
  savedPageId: row.saved_page_id,
  words: { start: row.word_start, end: row.word_end },
});

/** Where a quote's words are, or nothing for a quote made any other way. */
export async function findSavedPageQuote(
  db: Session,
  projectId: string,
  itemId: string,
) {
  const { rows } = await db.query<QuoteRow>(
    `SELECT item_id,saved_page_id,word_start,word_end
     FROM library_saved_page_quotes WHERE project_id=$1 AND item_id=$2`,
    [projectId, itemId],
  );
  return rows[0] && mapQuote(rows[0]);
}

export async function listSavedPageQuotes(
  db: Session,
  projectId: string,
  savedPageId: string,
) {
  const { rows } = await db.query<QuoteRow>(
    `SELECT item_id,saved_page_id,word_start,word_end
     FROM library_saved_page_quotes WHERE project_id=$1 AND saved_page_id=$2
     ORDER BY word_start,word_end,item_id`,
    [projectId, savedPageId],
  );
  return rows.map(mapQuote);
}

export async function putSavedPageQuote(
  tx: Session,
  projectId: string,
  { itemId, savedPageId, words }: SavedPageQuote,
) {
  await tx.query(
    `INSERT INTO library_saved_page_quotes(
       project_id,item_id,saved_page_id,word_start,word_end
     ) VALUES($1,$2,$3,$4,$5)
     ON CONFLICT(project_id,item_id)
     DO UPDATE SET word_start=EXCLUDED.word_start,word_end=EXCLUDED.word_end`,
    [projectId, itemId, savedPageId, words.start, words.end],
  );
}
