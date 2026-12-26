import { randomUUID } from "node:crypto";
import { mkdir, realpath, stat, lstat, writeFile, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Pool } from "pg";
import {
  LocalTranscriptObjectStore,
  type StoredObject,
  type TranscriptObjectStore,
} from "@research-video/storage";
import { readStillObject } from "../../packages/catalog/src/library-still-assets.ts";
import {
  assertReferencePictureOwner,
  readReferencePictureObject,
  type ReferencePictureOwnerKind,
} from "../../packages/catalog/src/library-reference-pictures.ts";
import {
  extensionCaptureObjectKey,
  readExtensionCaptureAsset,
  readExtensionCaptureReceipt,
} from "../../packages/catalog/src/extension-assets.ts";
import {
  listSavedPageQuotes,
  listSavedPages,
  readSavedPageStrip,
  readSavedPageWords,
} from "../../packages/catalog/src/saved-pages.ts";
import type { HostSettings } from "./operations.ts";
import type { LibraryItem, LibrarySource } from "@research-video/contracts";
import type { SqlDatabase } from "@research-video/db-cloud";
import { z } from "zod";
import {
  listLibraryItems,
  listLibrarySources,
} from "../../packages/catalog/src/library-queries.ts";
import {
  assertLibraryBindings,
  originalExtension,
  projectExportCsv,
  type ExportPicture,
} from "./project-export-csv.ts";

type ReadSession = Pick<SqlDatabase, "query">;

export function projectExportId(value: string): string {
  if (!z.uuid().safeParse(value).success)
    throw new Error("Select a valid project UUID");
  return value.toLowerCase();
}

function snapshotCount(value: unknown): number {
  if (typeof value !== "string" || !/^\d+$/u.test(value)) {
    throw new Error("Invalid Library snapshot count");
  }
  const count = Number(value);
  if (!Number.isSafeInteger(count))
    throw new Error("Invalid Library snapshot count");
  return count;
}

// Caller must supply one leased REPEATABLE READ READ ONLY transaction, not
// a pool or a session that can change connections between pages.
export async function readProjectLibrary(
  db: ReadSession,
  selectedProjectId: string,
) {
  const projectId = projectExportId(selectedProjectId);
  const {
    rows: [project],
  } = await db.query<{ id: string; name: string }>(
    "SELECT id, name FROM projects WHERE id = $1",
    [projectId],
  );
  if (!project || project.id !== projectId)
    throw new Error("Export project not found");

  const {
    rows: [expected],
  } = await db.query(
    `SELECT count(*)::text AS total,
      count(*) FILTER (WHERE kind = 'clip')::text AS clip,
      count(*) FILTER (WHERE kind = 'quote')::text AS quote,
      count(*) FILTER (WHERE kind = 'still')::text AS still,
      count(*) FILTER (WHERE kind = 'audio')::text AS audio,
      (SELECT count(*)::text FROM project_library_sources WHERE project_id = $1) AS sources
    FROM project_library_items WHERE project_id = $1 AND kind <> 'page'`,
    [projectId],
  );
  const expectedCounts = {
    total: snapshotCount(expected?.total),
    clip: snapshotCount(expected?.clip),
    quote: snapshotCount(expected?.quote),
    still: snapshotCount(expected?.still),
    audio: snapshotCount(expected?.audio),
    sources: snapshotCount(expected?.sources),
  };
  const sources: LibrarySource[] = [];
  const items: LibraryItem[] = [];
  const limit = 100;
  for (let offset = 0; ; offset += limit) {
    const page = await listLibrarySources(db, projectId, { limit, offset });
    sources.push(...page);
    if (sources.length > expectedCounts.sources)
      throw new Error("Library export snapshot count mismatch");
    if (page.length < limit) break;
  }
  for (let offset = 0; ; offset += limit) {
    const page = await listLibraryItems(db, projectId, { limit, offset });
    items.push(...page);
    if (items.length > expectedCounts.total)
      throw new Error("Library export snapshot count mismatch");
    if (page.length < limit) break;
  }
  const counts = {
    ...assertLibraryBindings(projectId, sources, items),
    sources: sources.length,
  };
  for (const key of Object.keys(counts) as (keyof typeof counts)[]) {
    if (counts[key] !== expectedCounts[key])
      throw new Error("Library export snapshot count mismatch");
  }
  return { project, sources, items, counts };
}

type Snapshot = Awaited<ReturnType<typeof readProjectLibrary>>;

// Every catalog read, including the asset manifests, uses the same lease.
export async function withProjectExportSnapshot<T>(
  pgUrl: string,
  action: (db: ReadSession) => Promise<T>,
): Promise<T> {
  const pool = new Pool({
    connectionString: pgUrl,
    max: 1,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 30_000,
    query_timeout: 35_000,
  });
  try {
    const client = await pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const result = await action(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

export async function listExportProjects(
  settings: Pick<HostSettings, "pgUrl">,
) {
  return withProjectExportSnapshot(
    settings.pgUrl,
    async (db) =>
      (
        await db.query<{ id: string; name: string }>(
          "SELECT id, name FROM projects ORDER BY name, id",
        )
      ).rows,
  );
}

type PictureAssociation = Pick<
  ExportPicture,
  "sourceId" | "itemId" | "ownerKind" | "ownerId" | "role" | "provenance"
>;

export async function copyProjectPictures(
  db: ReadSession,
  store: TranscriptObjectStore,
  snapshot: Snapshot,
  writePicture: (path: string, bytes: Uint8Array) => Promise<void>,
) {
  const projectId = snapshot.project.id;
  const sources = new Map(snapshot.sources.map((s) => [s.id, s]));
  const items = new Map(snapshot.items.map((i) => [i.id, i]));
  const pictures: ExportPicture[] = [];
  const stillStatus = new Map<string, "kept" | "no-kept-copy">();
  const paths = new Set<string>();
  const save = async (
    association: PictureAssociation,
    object: StoredObject,
  ) => {
    const ownerId = projectExportId(association.ownerId);
    const relativePath = `pictures/${association.ownerKind}-${ownerId}-${association.role}.${originalExtension(object.contentType)}`;
    if (paths.has(relativePath)) throw new Error("Duplicate export picture");
    paths.add(relativePath);
    await writePicture(relativePath, object.bytes);
    pictures.push({
      ...association,
      relativePath,
      sha256: object.sha256,
      mimeType: object.contentType,
      byteCount: object.bytes.byteLength,
    });
  };

  // Distinguish a genuinely absent legacy manifest from a broken kept copy.
  const declared = await db.query<{ item_id: string }>(
    "SELECT DISTINCT item_id FROM library_still_assets WHERE project_id=$1 ORDER BY item_id",
    [projectId],
  );
  const kept = new Set(declared.rows.map((row) => row.item_id));
  for (const id of kept) {
    if (items.get(id)?.kind !== "still")
      throw new Error("Invalid kept still owner");
  }
  for (const item of snapshot.items) {
    if (item.kind !== "still") continue;
    if (!kept.has(item.id)) {
      stillStatus.set(item.id, "no-kept-copy");
      continue;
    }
    const object = await readStillObject(
      db,
      store,
      projectId,
      item.id,
      "original",
    );
    await save(
      {
        sourceId: item.sourceId,
        itemId: item.id,
        ownerKind: "still",
        ownerId: item.id,
        role: "original",
        provenance: JSON.stringify(object.provenance),
      },
      object,
    );
    stillStatus.set(item.id, "kept");
  }

  const references = await db.query<{
    owner_kind: ReferencePictureOwnerKind;
    owner_id: string;
  }>(
    "SELECT DISTINCT owner_kind,owner_id FROM library_reference_pictures WHERE project_id=$1 ORDER BY owner_kind,owner_id",
    [projectId],
  );
  for (const { owner_kind: kind, owner_id: id } of references.rows) {
    if (kind !== "source" && kind !== "quote")
      throw new Error("Invalid reference picture owner");
    await assertReferencePictureOwner(db, projectId, kind, id);
    const item = kind === "quote" ? items.get(id) : undefined;
    const sourceId = kind === "source" ? id : item?.sourceId;
    if (
      !sourceId ||
      !sources.has(sourceId) ||
      (kind === "quote" && item?.kind !== "quote") ||
      (kind === "source" && sources.get(id)?.kind !== "offline")
    ) {
      throw new Error("Invalid reference picture association");
    }
    const object = await readReferencePictureObject(
      db,
      store,
      projectId,
      kind,
      id,
      "original",
    );
    await save(
      {
        sourceId,
        ...(item ? { itemId: item.id } : {}),
        ownerKind: kind,
        ownerId: id,
        role: "original",
        provenance: "retained reference picture",
      },
      object,
    );
  }

  const captures = await db.query<{ capture_id: string }>(
    "SELECT capture_id FROM extension_captures WHERE project_id=$1 ORDER BY capture_id",
    [projectId],
  );
  for (const { capture_id: id } of captures.rows) {
    const receipt = await readExtensionCaptureReceipt(db, projectId, id);
    const item = receipt.itemId ? items.get(receipt.itemId) : undefined;
    if (
      receipt.captureId !== id ||
      !sources.has(receipt.sourceId) ||
      (receipt.kind === "quote"
        ? item?.kind !== "quote" || item.sourceId !== receipt.sourceId
        : receipt.itemId !== undefined) ||
      (receipt.kind !== "quote" &&
        receipt.kind !== "page" &&
        receipt.kind !== "audio")
    ) {
      throw new Error("Invalid extension capture association");
    }
    const associations = await db.query<{
      role: string;
      source_id: string;
      item_id: string | null;
      object_key: string;
      published_project_id: string | null;
      published_owner_id: string | null;
    }>(
      "SELECT role,source_id,item_id,object_key,published_project_id,published_owner_id FROM extension_capture_assets WHERE project_id=$1 AND capture_id=$2",
      [projectId, id],
    );
    if (
      associations.rows.length !== receipt.assets.length ||
      associations.rows.some(
        (row) =>
          row.source_id !== receipt.sourceId ||
          row.item_id !== (receipt.itemId ?? null) ||
          !receipt.assets.some(
            (asset) =>
              asset.role === row.role &&
              (asset.role === "top" || asset.role === "passage") &&
              row.object_key ===
                // An imported picture keeps its original publication's address.
                extensionCaptureObjectKey(
                  row.published_project_id ?? projectId,
                  row.published_owner_id ?? id,
                  asset.role,
                  asset.sha256,
                ),
          ),
      )
    ) {
      throw new Error("Invalid extension picture association");
    }
    for (const asset of receipt.assets) {
      if (
        receipt.kind === "audio" ||
        (asset.role !== "top" && asset.role !== "passage")
      )
        throw new Error("Invalid extension picture role");
      const { object, receipt: pinned } = await readExtensionCaptureAsset(
        db,
        store,
        projectId,
        id,
        asset.role,
        asset.revisionId,
      );
      if (
        object.key !==
          associations.rows.find((row) => row.role === asset.role)
            ?.object_key ||
        pinned.versionId !== asset.versionId ||
        pinned.revisionId !== asset.revisionId ||
        pinned.sha256 !== asset.sha256 ||
        object.contentType !== asset.mimeType ||
        object.bytes.byteLength !== asset.byteCount
      ) {
        throw new Error("Invalid extension picture version");
      }
      await save(
        {
          sourceId: receipt.sourceId,
          ...(item ? { itemId: item.id } : {}),
          ownerKind: "extension_capture",
          ownerId: id,
          role: asset.role,
          provenance: JSON.stringify({
            ...asset.provenance,
            pageUrl: receipt.pageUrl,
            normalizedRectangles: asset.normalizedRectangles,
            pixelRectangles: asset.pixelRectangles,
          }),
        },
        object,
      );
    }
  }
  return { pictures, stillStatus };
}

/**
 * Long saved pages (#904): strips join the other pictures, and each page's
 * details and exact words go to pages/. Same lease as every other read.
 */
export async function copySavedPages(
  db: ReadSession,
  store: TranscriptObjectStore,
  snapshot: Snapshot,
  write: (path: string, bytes: string | Uint8Array) => Promise<void>,
  makeFolder: () => Promise<void>,
) {
  const projectId = snapshot.project.id;
  const sources = new Set(snapshot.sources.map((source) => source.id));
  const pictures: ExportPicture[] = [];
  let count = 0;
  const limit = 50;
  for (let offset = 0; ; offset += limit) {
    const pages = await listSavedPages(db, projectId, { limit, offset });
    for (const page of pages) {
      if (!sources.has(page.sourceId))
        throw new Error("Invalid saved page association");
      if (count++ === 0) await makeFolder();
      const files: string[] = [];
      for (const strip of page.strips) {
        const object = await readSavedPageStrip(
          db,
          store,
          projectId,
          page.id,
          strip.index,
        );
        if (object.sha256 !== strip.sha256)
          throw new Error("Invalid saved page strip");
        const role =
          `strip-${String(strip.index + 1).padStart(2, "0")}` as const;
        const relativePath = `pictures/saved_page-${page.id}-${role}.${originalExtension(object.contentType)}`;
        await write(relativePath, object.bytes);
        files.push(relativePath);
        pictures.push({
          sourceId: page.sourceId,
          ownerKind: "saved_page",
          ownerId: page.id,
          role,
          relativePath,
          sha256: object.sha256,
          mimeType: object.contentType,
          byteCount: object.bytes.byteLength,
          provenance: JSON.stringify({
            captureId: page.captureId,
            savedAt: page.savedAt,
            top: strip.top,
            width: strip.width,
            height: strip.height,
          }),
        });
      }
      const words = await readSavedPageWords(db, store, projectId, page.id);
      if (words.object.sha256 !== page.words.sha256)
        throw new Error("Invalid saved page words");
      const wordsFile = `pages/${page.id}-words.json`;
      await write(wordsFile, words.object.bytes);
      // Which words each quote made on this page covers.
      const quotes = await listSavedPageQuotes(db, projectId, page.id);
      if (quotes.length)
        await write(
          `pages/${page.id}-quotes.json`,
          JSON.stringify(quotes, null, 2) + "\n",
        );
      await write(
        `pages/${page.id}.json`,
        JSON.stringify(
          { ...page, files: { strips: files, words: wordsFile } },
          null,
          2,
        ) + "\n",
      );
    }
    if (pages.length < limit) break;
  }
  return { pictures, count };
}

function inside(parent: string, child: string) {
  const rel = relative(parent, child);
  return (
    rel === "" ||
    (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep))
  );
}

// Resolve existing ancestors too, even if a configured backup destination has
// not yet been created. A symlink alias must not bypass the exclusion.
async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    // Reject dangling symlinks rather than treating their name as a directory.
    const exists = await lstat(path).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
      return undefined;
    });
    if (exists) throw error;
    return join(await canonicalPath(parent), relative(parent, path));
  }
}

type ExportSettings = Pick<
  HostSettings,
  "pgUrl" | "objectRoot" | "home" | "destination"
>;

export async function exportParent(
  settings: ExportSettings,
  destination: string,
) {
  if (!isAbsolute(destination) || destination.includes("\0"))
    throw new Error("Choose an absolute export parent directory");
  const parent = await realpath(destination);
  if (!(await stat(parent)).isDirectory())
    throw new Error("Export parent must be a directory");
  const protectedPaths = await Promise.all(
    [settings.home, settings.objectRoot, settings.destination].map((path) =>
      canonicalPath(resolve(path)),
    ),
  );
  if (protectedPaths.some((path) => inside(path, parent)))
    throw new Error("Export parent must be outside pilot data and backups");
  return { parent, protectedPaths };
}

export async function exportProject(
  settings: ExportSettings,
  selectedProjectId: string,
  destination: string,
  options: { now?: () => Date; store?: TranscriptObjectStore } = {},
) {
  const projectId = projectExportId(selectedProjectId);
  const { parent, protectedPaths } = await exportParent(settings, destination);
  const store =
    options.store ?? new LocalTranscriptObjectStore(settings.objectRoot);
  let folder: string | undefined;
  let identity: { dev: number; ino: number } | undefined;
  const write = async (name: string, bytes: string | Uint8Array) => {
    await writeFile(join(folder!, name), bytes, { flag: "wx", mode: 0o600 });
  };
  try {
    const counts = await withProjectExportSnapshot(
      settings.pgUrl,
      async (db) => {
        const snapshot = await readProjectLibrary(db, projectId);
        const snapshotTime = (
          options.now ?? (() => new Date())
        )().toISOString();
        const dated = snapshotTime.replaceAll(":", "-").replaceAll(".", "-");
        const candidate = join(
          parent,
          `VERA-export-${dated}-${projectId}-${randomUUID()}`,
        );
        if (
          protectedPaths.some(
            (path) => inside(path, candidate) || inside(candidate, path),
          )
        )
          throw new Error("Export folder overlaps pilot data or backups");
        // Exclusive reservation, not rename-overwrite. COMPLETE is the sole
        // publication marker, written only after the snapshot has committed.
        await mkdir(candidate, { mode: 0o700 });
        folder = candidate;
        identity = await lstat(candidate);
        await mkdir(join(candidate, "pictures"), { mode: 0o700 });
        const { pictures, stillStatus } = await copyProjectPictures(
          db,
          store,
          snapshot,
          write,
        );
        const saved = await copySavedPages(db, store, snapshot, write, () =>
          mkdir(join(candidate, "pages"), { mode: 0o700 }).then(
            () => undefined,
          ),
        );
        const csv = projectExportCsv(
          projectId,
          snapshot.sources,
          snapshot.items,
          [...pictures, ...saved.pictures],
          stillStatus,
        );
        await write("sources.csv", csv.sourcesCsv);
        await write("library.csv", csv.libraryCsv);
        await write("pictures.csv", csv.picturesCsv);
        await write(
          "README.txt",
          [
            "VERA portable project export — PRIVATE, UNENCRYPTED",
            `Project: ${snapshot.project.name}`,
            `Project UUID: ${projectId}`,
            `Snapshot UTC: ${snapshotTime}`,
            ...Object.entries(csv.counts).map(
              ([key, count]) => `${key}: ${count}`,
            ),
            "Open sources.csv and library.csv in Numbers or Excel (UTF-8). Times are milliseconds.",
            "Each Library item appears once. pictures.csv links retained original images by relative path.",
            "kept = saved original copied; no-kept-copy = no retained still manifest. Optional capture pictures may be absent.",
            ...(saved.count
              ? [
                  `Saved web pages: ${saved.count}. pages/ holds each page's details, its words with their positions, and which words each quote made on it covers. Its picture strips are in pictures/, top to bottom.`,
                ]
              : []),
            "No video or audio files. This is not a restorable backup. Treat private notes and screenshots accordingly.",
            "Only an export with a COMPLETE marker is finished.",
            "",
          ].join("\n"),
        );
        return csv.counts;
      },
    );
    await write("COMPLETE", "Verified snapshot export complete.\n");
    return { folder: folder!, counts };
  } catch (error) {
    if (folder && identity) {
      const current = await lstat(folder).catch(() => undefined);
      if (
        current?.isDirectory() &&
        current.dev === identity.dev &&
        current.ino === identity.ino
      )
        await rm(folder, { recursive: true, force: true });
    }
    throw error;
  }
}
