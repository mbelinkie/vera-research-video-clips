import {
  AuthoringLibraryClipSchema,
  type AuthoringLibraryClip,
} from "@research-video/contracts";
import {
  CatalogConflictError,
  CatalogNotFoundError,
} from "./catalog-errors.ts";
import { importProvenanceOf } from "./library-queries.ts";

type Row = Record<string, unknown>;
interface QueryDatabase {
  query<T extends Row>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

const iso = (value: unknown) => new Date(value as string | Date).toISOString();

function mapLibraryClip(row: Row): AuthoringLibraryClip {
  const content = row.content as Row;
  const bibliography = row.bibliography as {
    title?: { value: string };
    url?: { value: string };
  };
  const details = row.details as {
    durationMs?: number;
    localFile?: { sha256: string; byteSize: number };
  };
  const identity = row.source_identity as { canonicalUrl: string } | null;
  const title = bibliography.title?.value;
  const url = bibliography.url?.value ?? identity?.canonicalUrl;
  const { durationMs, localFile } = details;
  // Cue bounds in content.transcriptSelection stay behind: Authoring gets no
  // track or version to check them against.
  const {
    startMs,
    endMs,
    title: clipTitle,
    text,
    originalText,
    speaker,
  } = content;
  return AuthoringLibraryClipSchema.parse({
    form: "library_item",
    id: row.id,
    projectId: row.project_id,
    version: row.version,
    source: {
      id: row.source_id,
      version: row.source_version,
      kind: row.source_kind,
      ...(title === undefined ? {} : { title }),
      ...(url === undefined ? {} : { url }),
      ...(durationMs === undefined ? {} : { durationMs }),
      ...(localFile === undefined
        ? {}
        : {
            localFile: {
              sha256: localFile.sha256,
              byteSize: localFile.byteSize,
            },
          }),
    },
    startMs,
    endMs,
    ...(clipTitle === undefined ? {} : { title: clipTitle }),
    ...(text === undefined ? {} : { text }),
    ...(originalText === undefined ? {} : { originalText }),
    ...(speaker === undefined ? {} : { speaker }),
    notes: row.notes,
    tags: row.tags,
    hidden: row.hidden,
    createdBy: row.created_by,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    ...(row.import_provenance
      ? { importProvenance: row.import_provenance }
      : {}),
  });
}

/** Clips stored only as Library items, by ID. The caller has authorized the read. */
export async function readAuthoringLibraryClips(
  db: QueryDatabase,
  projectId: string,
  ids: string[],
): Promise<Map<string, AuthoringLibraryClip>> {
  if (!ids.length) return new Map();
  const { rows } = await db.query<Row>(
    `SELECT i.id, i.project_id, i.version, i.content, i.notes, i.created_by,
       i.created_at, i.updated_at, i.source_id, s.kind AS source_kind,
       s.version AS source_version, s.source_identity, s.bibliography, s.details,
       ${importProvenanceOf("i")} AS import_provenance,
       ARRAY(
         SELECT t.name FROM library_item_topics it
         JOIN clip_tags t ON t.id = it.tag_id AND t.project_id = i.project_id
         WHERE it.item_id = i.id ORDER BY t.normalized_name, t.id
       ) AS tags,
       EXISTS (
         SELECT 1 FROM library_item_hides h
         WHERE h.project_id = i.project_id AND h.item_id = i.id
       ) AS hidden
     FROM library_items i
     JOIN project_library_sources s
       ON s.project_id = i.project_id AND s.id = i.source_id
     WHERE i.project_id = $1 AND i.kind = 'clip' AND i.id = ANY($2::uuid[])`,
    [projectId, ids],
  );
  return new Map(rows.map((row) => [String(row.id), mapLibraryClip(row)]));
}

async function readLibraryClip(
  db: QueryDatabase,
  projectId: string,
  clipId: string,
) {
  const clips = await readAuthoringLibraryClips(db, projectId, [clipId]);
  return clips.get(clipId.toLowerCase());
}

/** Library items keep no earlier versions, so any other version is a conflict. */
export async function readExactAuthoringLibraryClip(
  db: QueryDatabase,
  projectId: string,
  clipId: string,
  version: number,
): Promise<AuthoringLibraryClip> {
  const clip = await readLibraryClip(db, projectId, clipId);
  if (!clip) throw new CatalogNotFoundError("Library clip not found.");
  if (clip.version !== version)
    throw new CatalogConflictError(
      "This clip changed in Research. Reload it to use the current version.",
    );
  return clip;
}

/** Changes whenever a Library-only clip is added, edited or removed. */
export async function libraryClipBasis(db: QueryDatabase, projectId: string) {
  const { rows } = await db.query<Row>(
    `SELECT count(*)::text AS count, coalesce(sum(version), 0)::text AS versions
     FROM library_items WHERE project_id = $1 AND kind = 'clip'`,
    [projectId],
  );
  return rows[0]!;
}

/** The version and topics a build records, or undefined when no such clip exists. */
export async function lockLibraryClipForBuild(
  db: QueryDatabase,
  projectId: string,
  clipId: string,
): Promise<AuthoringLibraryClip | undefined> {
  await db.query(
    `SELECT id FROM library_items
     WHERE project_id = $1 AND id = $2 AND kind = 'clip' FOR SHARE`,
    [projectId, clipId],
  );
  return readLibraryClip(db, projectId, clipId);
}
