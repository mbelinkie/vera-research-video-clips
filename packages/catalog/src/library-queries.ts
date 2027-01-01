import {
  LibraryEntrySchema,
  LibraryImportOriginSchema,
  ProjectKeywordScannerSchemaVersion,
  LibraryItemSchema,
  LibraryQuoteLocationSchema,
  libraryPageSize,
  LibrarySourceSchema,
  ItemCountSchema,
  SourceCountsSchema,
  type CatalogKnownRows,
  type ItemListQuery,
  ResearchSearchPageSchema,
  DialogImportSearchPageSchema,
  type DialogImportSearchQuery,
  type ProjectRole,
  ProjectRoleSchema,
  type ResearchSearchQuery,
  type ItemSnapshotQuery,
  type LibraryEntryQuery,
  SourceSnapshotRowSchema,
  ItemSnapshotRowSchema,
  type SourceListQuery,
} from "@research-video/contracts";
import { hasProjectPermission } from "@research-video/auth";
import type { SqlDatabase } from "@research-video/db-cloud";

import {
  CatalogConflictError,
  CatalogNotFoundError,
} from "./catalog-errors.ts";
import { readPageEntryContent } from "./library-pages.ts";
import { normalizeTagName } from "./topics.ts";

type LibraryQueryDatabase = Pick<SqlDatabase, "query">;
type DbRow = Record<string, unknown>;

export function mapSource(row: DbRow) {
  return LibrarySourceSchema.parse({
    id: row.id,
    projectId: row.project_id,
    kind: row.kind,
    ...(row.source_identity
      ? { sourceIdentity: row.source_identity }
      : { providerMediaId: row.provider_media_id ?? undefined }),
    bibliography: row.bibliography,
    details: row.details,
    version: row.version,
    addedAt:
      row.added_at === null || row.added_at === undefined
        ? null
        : new Date(row.added_at as string | Date).toISOString(),
    addedBy: row.added_by ?? null,
    hidden: row.hidden === true,
    ...(Array.isArray(row.source_topics) && row.source_topics.length
      ? { topics: row.source_topics }
      : {}),
    ...(row.logged_counts === undefined
      ? {}
      : { loggedCounts: row.logged_counts }),
  });
}

function itemFields(row: DbRow) {
  return {
    id: row.id,
    projectId: row.project_id,
    sourceId: row.source_id,
    kind: row.kind,
    content: row.content,
    notes: row.notes,
    topics: row.topics,
    createdBy: row.created_by,
    version: row.version,
    createdAt: new Date(row.created_at as string | Date).toISOString(),
    updatedAt: new Date(row.updated_at as string | Date).toISOString(),
    ...(row.import_provenance == null
      ? {}
      : { importProvenance: row.import_provenance }),
    hidden: row.hidden === true,
    hiddenAt:
      row.hidden_at === null || row.hidden_at === undefined
        ? null
        : new Date(row.hidden_at as string | Date).toISOString(),
  };
}

const mapItem = (row: DbRow) => LibraryItemSchema.parse(itemFields(row));
const mapEntry = (row: DbRow) => LibraryEntrySchema.parse(itemFields(row));

/** A Page's catalog row names only its revision; the list also shows its groups. */
async function withPageContent(
  db: LibraryQueryDatabase,
  projectId: string,
  row: DbRow,
): Promise<DbRow> {
  return row.kind === "page"
    ? {
        ...row,
        content: await readPageEntryContent(
          db,
          projectId,
          row.id as string,
          row.content,
        ),
      }
    : row;
}

export const sourceTopics = `ARRAY(
  SELECT t.name FROM library_source_topics st
  JOIN clip_tags t ON (t.project_id,t.id)=(st.project_id,st.tag_id)
  WHERE st.project_id=s.project_id AND st.source_id=s.id
  ORDER BY t.normalized_name,t.id
)`;

export async function readLibrarySource(
  db: LibraryQueryDatabase,
  projectId: string,
  id: string,
) {
  const {
    rows: [row],
  } = await db.query(
    `SELECT s.*, ${sourceTopics} AS source_topics, record.recent_sort_at AS added_at, record.added_by,
       record.hidden_at IS NOT NULL AS hidden FROM project_library_sources s
     JOIN library_sources record ON (record.project_id, record.id)=(s.project_id, s.id)
     WHERE s.project_id = $1 AND s.id = $2`,
    [projectId, id],
  );
  if (!row) throw new CatalogNotFoundError("Library source not found.");
  return mapSource(row);
}

/** Two rows suffice to detect ambiguity; never filter hidden records. Match the
 * effective identity from the same legacy-aware projection as list reads. */
export async function lookupLibraryYouTubeSources(
  db: LibraryQueryDatabase,
  projectId: string,
  videoId: string,
) {
  const { rows } = await db.query(
    `SELECT s.*, record.recent_sort_at AS added_at, record.added_by,
       record.hidden_at IS NOT NULL AS hidden FROM project_library_sources s
     JOIN library_sources record ON (record.project_id, record.id)=(s.project_id, s.id)
     WHERE s.project_id = $1 AND s.kind = 'youtube'
       AND ((s.source_identity->>'provider' = 'youtube'
         AND s.source_identity->>'providerMediaId' = $2
         AND s.source_identity->>'canonicalUrl' = $3)
         OR (s.source_identity IS NULL AND s.provider_media_id = $2))
     ORDER BY s.id LIMIT 2`,
    [projectId, videoId, `https://www.youtube.com/watch?v=${videoId}`],
  );
  return rows.map(mapSource);
}

const sourceTextMatches = `EXISTS (
         SELECT 1 FROM unnest(ARRAY[
           s.bibliography #>> '{title,value}',
           s.bibliography #>> '{publication,value}',
           s.bibliography #>> '{publisher,value}',
           s.bibliography #>> '{credit,value}',
           s.bibliography #>> '{url,value}',
           s.details ->> 'submittedUrl',
           s.details ->> 'channel'
         ]) AS field(value) WHERE strpos(lower(field.value), lower($4)) > 0
         UNION ALL
         SELECT 1 FROM jsonb_array_elements_text(s.bibliography #> '{authors,value}')
           AS author(name) WHERE strpos(lower(author.name), lower($4)) > 0
       )`;

export async function listLibrarySources(
  db: LibraryQueryDatabase,
  projectId: string,
  query: SourceListQuery,
) {
  const pageSql = sourcePageSql("s.*", query);
  const { rows } = await db.query(
    query.includeLoggedCounts ? countedSourcePage(pageSql) : pageSql,
    sourceListParams(projectId, query),
  );
  return rows.map(mapSource);
}

/** Shared list predicates, before keyword-specific filtering and paging.
 * Parameter positions are supplied by the two static SQL read paths only. */
export function sourceListPredicates(
  hiddenParam: "$8" | "$7",
  subtypeParam: "$11" | "$8",
) {
  return `s.project_id = $1
       AND ($2::text IS NULL OR s.kind = $2)
       AND ($3::text IS NULL OR EXISTS (
         SELECT 1
         FROM project_library_items i
         JOIN project_library_item_topics it ON it.item_id = i.id
         JOIN clip_tags t ON t.id = it.tag_id AND t.project_id = i.project_id
         WHERE i.project_id = s.project_id AND i.source_id = s.id
           AND t.normalized_name = $3
         UNION ALL
         SELECT 1 FROM library_source_topics st
         JOIN clip_tags t ON (t.project_id,t.id)=(st.project_id,st.tag_id)
         WHERE st.project_id=s.project_id AND st.source_id=s.id AND t.normalized_name=$3
         UNION ALL
         SELECT 1 FROM youtube_source_moments m
         JOIN youtube_source_moment_topics mt ON (mt.project_id,mt.moment_id)=(m.project_id,m.id)
         JOIN clip_tags t ON (t.project_id,t.id)=(mt.project_id,mt.tag_id)
         WHERE m.project_id=s.project_id AND m.source_id=s.id AND t.normalized_name=$3
       ))
       AND ($4::text IS NULL OR ${sourceTextMatches})
       AND (${hiddenParam}::text IS NULL
         OR (${hiddenParam} = 'exclude' AND record.hidden_at IS NULL)
         OR (${hiddenParam} = 'only' AND record.hidden_at IS NOT NULL))
       AND (${subtypeParam}::text IS NULL OR s.details ->> 'subtype' = ${subtypeParam})`;
}

function sourcePageSql(fields: string, query: SourceListQuery) {
  return `SELECT ${fields}, ${sourceTopics} AS source_topics, record.recent_sort_at AS added_at, record.added_by,
       record.hidden_at IS NOT NULL AS hidden FROM project_library_sources s
     JOIN library_sources record ON (record.project_id, record.id)=(s.project_id, s.id)
     WHERE ${sourceListPredicates("$8", "$11")}
       ${query.ids ? "AND s.id = ANY($12::uuid[])" : ""}
       AND ($9::uuid IS NULL OR EXISTS (
         SELECT 1
         FROM project_keyword_selected_scans($1, $10) latest
         CROSS JOIN LATERAL jsonb_array_elements(latest.keyword_counts) AS counts(entry)
         JOIN project_keywords k ON k.project_id = latest.project_id AND k.id = $9
         WHERE latest.project_id = s.project_id
           AND latest.video_id = record.legacy_video_id
           AND counts.entry->>'keywordId' = $9::uuid::text
           AND (counts.entry->>'occurrenceCount')::bigint > 0
       ))
     ORDER BY CASE WHEN $7::boolean THEN record.recent_sort_at END DESC NULLS LAST, s.id
     LIMIT $5 OFFSET $6`;
}
// Counts and activity can change independently of the source's editorial version.
export const sourceLoggedCountsSql = `COALESCE((
         SELECT jsonb_agg(jsonb_build_object('kind', counts.kind, 'count', counts.n)
                          ORDER BY counts.first_pos)
         FROM (
           SELECT ranked.kind, count(*)::integer AS n, min(ranked.pos) AS first_pos
           FROM (
             SELECT i.kind, row_number() OVER (ORDER BY i.created_at DESC, i.id) AS pos
             FROM project_library_items i
             WHERE i.project_id = page.project_id AND i.source_id = page.id
               AND i.kind <> 'page'
           ) ranked
           GROUP BY ranked.kind
         ) counts
       ), '[]'::jsonb)`;
function countedSourcePage(pageSql: string) {
  return `WITH page AS (${pageSql})
       SELECT page.*, ${sourceLoggedCountsSql} AS logged_counts
       FROM page
       ORDER BY CASE WHEN $7::boolean THEN page.added_at END DESC NULLS LAST, page.id`;
}

function sourceListParams(projectId: string, query: SourceListQuery) {
  return [
    projectId,
    query.kind ?? null,
    query.topic ? normalizeTagName(query.topic) : null,
    query.q ?? null,
    query.limit,
    query.offset,
    query.sort === "recent",
    query.hidden ?? null,
    query.keywordId ?? null,
    ProjectKeywordScannerSchemaVersion,
    query.subtype ?? null,
    ...(query.ids ? [query.ids] : []),
  ];
}

function changedRows<T>(rows: DbRow[], map: (row: DbRow) => T) {
  return rows.map((row) => ({
    id: row.id as string,
    projectId: row.project_id as string,
    revision: row.revision as string,
    ...(row.body ? { row: map({ ...(row.body as DbRow), ...row }) } : {}),
  }));
}

export async function readLibrarySourceChanges(
  db: LibraryQueryDatabase,
  projectId: string,
  query: SourceListQuery,
  known: CatalogKnownRows,
) {
  const page = sourcePageSql("s.id, s.project_id, s.version", query);
  const params = sourceListParams(projectId, query);
  const scoped = query.includeLoggedCounts ? countedSourcePage(page) : page;
  const { rows } = await db.query(
    `WITH scoped AS (${scoped}), revisions AS (
       SELECT scoped.*, md5(to_jsonb(scoped)::text) AS revision FROM scoped
     )
     SELECT revisions.*, CASE WHEN NOT (revisions.revision = ANY($${params.length + 1}::text[])) THEN (
         SELECT to_jsonb(s) FROM project_library_sources s
         WHERE s.project_id = revisions.project_id AND s.id = revisions.id
       ) END AS body
     FROM revisions
     ORDER BY CASE WHEN $7::boolean THEN added_at END DESC NULLS LAST, id`,
    [...params, known],
  );
  return changedRows(rows, mapSource);
}

export async function readLibrarySourceCounts(
  db: LibraryQueryDatabase,
  projectId: string,
) {
  const {
    rows: [row],
  } = await db.query(
    `SELECT count(*) FILTER (WHERE hidden_at IS NULL)::integer AS visible,
            count(*) FILTER (WHERE hidden_at IS NOT NULL)::integer AS hidden
     FROM library_sources WHERE project_id = $1`,
    [projectId],
  );
  return SourceCountsSchema.parse(row);
}

export async function readLibraryItemCount(
  db: LibraryQueryDatabase,
  projectId: string,
  includePages = false,
) {
  const {
    rows: [row],
  } = await db.query(
    `SELECT count(*)::integer AS total FROM project_library_items
     WHERE project_id = $1 AND ($2::boolean OR kind <> 'page')`,
    [projectId, includePages],
  );
  return ItemCountSchema.parse(row);
}

const itemTopics = `ARRAY(
  SELECT t.name
  FROM project_library_item_topics it
  JOIN clip_tags t ON t.id = it.tag_id AND t.project_id = i.project_id
  WHERE it.item_id = i.id
  ORDER BY t.normalized_name, t.id
)`;
const itemHiddenAt = `(
  SELECT h.hidden_at FROM library_item_hides h
  WHERE h.project_id = i.project_id AND h.item_id = i.id
)`;

const itemIsHidden = `EXISTS (
  SELECT 1 FROM library_item_hides h
  WHERE h.project_id = i.project_id AND h.item_id = i.id
)`;

/** Where one project's own copy came from. `row` has that copy's id and project_id. */
export const importProvenanceOf = (row: string) => `(
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'originProjectId', p.origin_project_id,
    'originProjectName', p.origin_project_name,
    'originItemId', p.origin_item_id,
    'originVersion', p.origin_version,
    'importedBy', p.imported_by,
    'importedAt', p.imported_at,
    'operationId', p.operation_id,
    'importerDisplayName', p.importer_display_name,
    'originalLoggerDisplayName', p.original_logger_display_name,
    'originalLoggedAt', p.original_logged_at
  )) FROM library_import_provenance p
  WHERE p.project_id = ${row}.project_id AND p.target_item_id = ${row}.id
)`;
const itemImportProvenance = importProvenanceOf("i");

const itemProjection = `SELECT i.*, ${itemTopics} AS topics,
  ${itemImportProvenance} AS import_provenance,
  ${itemIsHidden} AS hidden, ${itemHiddenAt} AS hidden_at`;
const itemWithTopics = `${itemProjection} FROM project_library_items i`;

export async function readLibraryItemRow(
  db: LibraryQueryDatabase,
  projectId: string,
  id: string,
) {
  const {
    rows: [row],
  } = await db.query(
    `${itemWithTopics} WHERE i.project_id = $1 AND i.id = $2 AND i.kind <> 'page'`,
    [projectId, id],
  );
  if (!row) throw new CatalogNotFoundError("Library item not found.");
  return { item: mapItem(row), legacy: row.legacy === true };
}

/** Resolve only a live target copy; distinguish archived membership from lost access. */
export async function readLibraryImportOrigin(
  db: LibraryQueryDatabase,
  userId: string,
  projectId: string,
  itemId: string,
) {
  const {
    rows: [row],
  } = await db.query(
    `SELECT h.project_id, h.target_item_id, h.origin_project_id,
      h.origin_item_id, h.origin_version, current_origin.name AS current_project_name,
      current_origin.state AS current_project_state
      FROM library_import_provenance h
      JOIN project_library_items i ON i.project_id=h.project_id AND i.id=h.target_item_id AND i.kind<>'page'
      JOIN project_members target_member ON target_member.project_id=h.project_id AND target_member.user_id=$3
      LEFT JOIN project_members origin_member ON origin_member.project_id=h.origin_project_id AND origin_member.user_id=$3
      LEFT JOIN projects current_origin ON current_origin.id=origin_member.project_id AND current_origin.state IN ('active', 'archived')
      WHERE h.project_id=$1 AND h.target_item_id=$2`,
    [projectId, itemId, userId],
  );
  if (!row) throw new CatalogNotFoundError("Library item import not found.");
  return LibraryImportOriginSchema.parse({
    projectId: row.project_id,
    itemId: row.target_item_id,
    originProjectId: row.origin_project_id,
    originItemId: row.origin_item_id,
    originVersion: row.origin_version,
    ...(row.current_project_state === "archived"
      ? { access: "archived" }
      : row.current_project_name == null
        ? { access: "unavailable" }
        : { access: "member", currentProjectName: row.current_project_name }),
  });
}

/** As readLibraryItemRow, for the actions a saved Page shares with items. */
export async function readLibraryEntry(
  db: LibraryQueryDatabase,
  projectId: string,
  id: string,
) {
  const {
    rows: [row],
  } = await db.query(
    `${itemWithTopics} WHERE i.project_id = $1 AND i.id = $2`,
    [projectId, id],
  );
  if (!row) throw new CatalogNotFoundError("Library item not found.");
  return mapEntry(await withPageContent(db, projectId, row));
}

// A Page is also found by the names of its current revision's groups.
const pageGroupMatches = `(i.kind = 'page' AND EXISTS (
         SELECT 1 FROM library_page_heads head
         JOIN library_page_revisions saved
           ON (saved.project_id, saved.page_id, saved.revision) = (head.project_id, head.page_id, head.revision)
         CROSS JOIN LATERAL jsonb_array_elements(saved.body -> 'groups') AS groups(entry)
         WHERE head.project_id = i.project_id AND head.page_id = i.id
           AND strpos(lower(groups.entry ->> 'name'), lower($4)) > 0
       ))`;
const itemTextMatches = `EXISTS (
         SELECT 1 FROM unnest(ARRAY[
           i.content ->> 'title',
           i.content ->> 'text',
           i.content ->> 'originalText',
           i.content ->> 'speaker',
           i.content ->> 'speakerTitle',
           i.content ->> 'credit',
           i.notes
         ]) AS field(value) WHERE strpos(lower(field.value), lower($4)) > 0
       )`;
const itemListPredicates = (
  includePages: boolean,
) => `JOIN project_library_sources s ON s.project_id = i.project_id AND s.id = i.source_id
     WHERE i.project_id = $1
       ${includePages ? "" : "AND i.kind <> 'page'"}
       AND ($2::text IS NULL OR i.kind = $2)
       AND ($3::text IS NULL OR EXISTS (
         SELECT 1
         FROM project_library_item_topics it
         JOIN clip_tags t ON t.id = it.tag_id AND t.project_id = i.project_id
         WHERE it.item_id = i.id AND t.normalized_name = $3
       ))
       AND ($4::text IS NULL OR ${itemTextMatches} OR ${sourceTextMatches}${includePages ? ` OR ${pageGroupMatches}` : ""})
       AND ($5::uuid IS NULL OR i.created_by = $5)
       AND ($6::uuid IS NULL OR i.source_id = $6)
       AND ($7::text IS NULL OR (${itemIsHidden} = ($7 = 'only')))
       AND ($8::text IS NULL OR (i.kind = 'clip' AND i.legacy AND EXISTS (
         SELECT 1 FROM clip_candidates c
         WHERE c.project_id = i.project_id AND c.id = i.id
           AND c.video_id = i.source_id AND c.export_status = $8
       )))
`;
// Keep this title fallback aligned with sourceTitle in research-catalog.tsx.
const itemSourceTitle = `lower(COALESCE(
  s.bibliography #>> '{title,value}',
  s.bibliography #>> '{url,value}',
  s.source_identity ->> 'canonicalUrl',
  CASE s.kind
    WHEN 'youtube' THEN 'YouTube'
    WHEN 'web_page' THEN 'Web page'
    WHEN 'image' THEN 'Image'
    WHEN 'audio' THEN 'Audio'
    WHEN 'local_video' THEN 'File'
    WHEN 'provider_video' THEN 'Video'
    WHEN 'offline' THEN 'Offline'
    WHEN 'pdf' THEN 'PDF'
  END
)) COLLATE "C"`;

// Only fixed, server-authored expressions can enter SQL. Ties are stable
// across pages; items within a source title are newest first.
function itemListOrder(
  query: ItemSnapshotQuery,
  sourceTitle = itemSourceTitle,
) {
  switch (query.sort) {
    case "old":
      return "i.created_at ASC, i.id";
    case "src":
      return `${sourceTitle}, i.created_at DESC, i.id`;
    default:
      return "i.created_at DESC, i.id";
  }
}

function itemListFilter(
  projectId: string,
  query: ItemSnapshotQuery,
  userId?: string,
) {
  if (query.updatedSince && !userId)
    throw new Error("Library New requires a member.");

  const params = [
    projectId,
    query.kind ?? null,
    query.topic ? normalizeTagName(query.topic) : null,
    query.q ?? null,
    query.logger ?? null,
    query.sourceId ?? null,
    query.hidden ?? null,
    query.exportStatus ?? null,
  ];
  const predicates = itemListPredicates(query.includePages === "true");
  // Keep the original pagination slots for unfiltered callers such as export.
  if (!query.updatedSince) return { predicates, params };
  return {
    predicates:
      predicates +
      " AND i.updated_at > $9 AND NOT (i.created_by = $10::uuid AND i.version = 1)",
    params: [...params, query.updatedSince, userId],
  };
}

export async function listLibraryItems(
  db: LibraryQueryDatabase,
  projectId: string,
  query: ItemListQuery,
  userId?: string,
) {
  const { predicates, params } = itemListFilter(projectId, query, userId);
  // Bound expensive topic/hide projections to the returned page, not the
  // skipped rows. Carry the original source sort key through the boundary
  // and explicitly repeat the stable order in the outer SELECT.
  const sourceSortKey =
    query.sort === "src" ? `, ${itemSourceTitle} AS page_source_title` : "";
  const { rows } = await db.query(
    `WITH page AS MATERIALIZED (
       SELECT i.*${sourceSortKey} FROM project_library_items i ${predicates}
       ORDER BY ${itemListOrder(query)} LIMIT $${params.length + 1} OFFSET $${params.length + 2}
     ) ${itemProjection} FROM page i
       ORDER BY ${itemListOrder(query, 'i.page_source_title COLLATE "C"')}`,
    [...params, query.limit, query.offset],
  );
  return rows.map(mapItem);
}

/** Search and page over memberships in the same statement that reads items.
 * Use the legacy-aware projections, and only hydrate source/card data for the
 * bounded result page. Archived projects are left out, as on the home page
 * (#286). An absent project filter match is simply an empty page. */
export async function searchMemberResearch(
  db: LibraryQueryDatabase,
  userId: string,
  query: ResearchSearchQuery,
) {
  const { rows } = await db.query(
    `WITH page AS MATERIALIZED (
       SELECT i.*, p.name AS project_name
       FROM project_members pm
       JOIN projects p ON p.id = pm.project_id
       JOIN project_library_items i ON i.project_id = p.id
       JOIN project_library_sources s ON s.project_id = i.project_id AND s.id = i.source_id
       WHERE pm.user_id = $1 AND p.state = 'active'
         AND ($2::uuid IS NULL OR p.id = $2)
         AND i.kind IN ('clip', 'quote', 'still', 'audio')
         AND ($3::text IS NULL OR i.kind = $3)
         AND ($4::text IS NULL OR ${itemTextMatches} OR ${sourceTextMatches})
       ORDER BY i.created_at DESC, i.project_id, i.id
       LIMIT $5 OFFSET $6
     )
     ${itemProjection}, to_jsonb(s) AS source_row,
       record.recent_sort_at AS source_added_at,
       record.added_by AS source_added_by,
       record.hidden_at IS NOT NULL AS source_hidden
     FROM page i
     JOIN project_library_sources s ON s.project_id = i.project_id AND s.id = i.source_id
     JOIN library_sources record ON record.project_id = s.project_id AND record.id = s.id
     ORDER BY i.created_at DESC, i.project_id, i.id`,
    [
      userId,
      query.projectId ?? null,
      query.kind ?? null,
      query.q ?? null,
      query.limit + 1,
      query.offset,
    ],
  );
  return ResearchSearchPageSchema.parse({
    results: rows.slice(0, query.limit).map((row) => ({
      project: { id: row.project_id, name: row.project_name },
      item: mapItem(row),
      source: mapSource({
        ...(row.source_row as DbRow),
        added_at: row.source_added_at,
        added_by: row.source_added_by,
        hidden: row.source_hidden,
      }),
    })),
    hasMore: rows.length > query.limit,
  });
}

/** Only current active other memberships; hide state is applied before paging.
 * The caller verifies the destination's active read membership in the same
 * repeatable-read transaction before entering this function.
 */
export async function searchDialogImport(
  db: LibraryQueryDatabase,
  userId: string,
  targetProjectId: string,
  targetRole: ProjectRole,
  query: DialogImportSearchQuery,
) {
  const members = `FROM project_members pm JOIN projects p ON p.id = pm.project_id
    WHERE pm.user_id = $1 AND p.state = 'active' AND p.id <> $2`;
  const { rows: projects } = await db.query(
    `SELECT p.id, p.name, pm.role ${members}
      ORDER BY lower(p.name) COLLATE "C", p.id`,
    [userId, targetProjectId],
  );
  // All filter choices are from visible records, never a global people lookup.
  // Independent bounded logger pages ignore the item search filters.
  const visible = `FROM project_members pm
      JOIN projects p ON p.id = pm.project_id
      JOIN project_library_items i ON i.project_id = p.id
      JOIN project_library_sources s ON s.project_id = i.project_id AND s.id = i.source_id
      JOIN library_sources record ON record.project_id = s.project_id AND record.id = s.id
      JOIN users u ON u.id = i.created_by`;
  const eligible = `pm.user_id = $1 AND p.state = 'active'
    AND i.kind IN ('clip', 'quote', 'still', 'audio')
    AND NOT ${itemIsHidden} AND record.hidden_at IS NULL`;
  const { rows: loggers } = await db.query(
    `SELECT id, name FROM (
       SELECT DISTINCT u.id, COALESCE(NULLIF(BTRIM(u.display_name), ''), 'Registered member') AS name
       ${visible} WHERE ${eligible} AND p.id <> $2
     ) choices ORDER BY lower(name) COLLATE "C", id LIMIT 101 OFFSET $3`,
    [userId, targetProjectId, query.loggerOffset],
  );

  const order = (projectName: string) => {
    const tie = "i.project_id, i.id";
    switch (query.sort) {
      case "old":
        return `i.created_at ASC, ${tie}`;
      case "src":
        return `${itemSourceTitle}, i.created_at DESC, ${tie}`;
      case "proj":
        return `lower(${projectName}) COLLATE "C", i.created_at DESC, ${tie}`;
      default:
        return `i.created_at DESC, ${tie}`;
    }
  };
  // Preserve the $4 text binding used by the shared text predicates.
  // Historical provenance on an origin item can name an unrelated project:
  // omit that projection here. Copy status only checks live target records.
  const { rows } = await db.query(
    `WITH page AS MATERIALIZED (
       SELECT i.*, p.name AS project_name, pm.role AS project_role,
         COALESCE(NULLIF(BTRIM(u.display_name), ''), 'Registered member') AS logger_name
       ${visible} WHERE ${eligible} AND p.id <> $5
         AND ($2::uuid IS NULL OR p.id = $2)
         AND ($3::text IS NULL OR i.kind = $3)
         AND ($6::uuid IS NULL OR i.created_by = $6)
         AND ($4::text IS NULL OR ${itemTextMatches} OR ${sourceTextMatches}
           OR strpos(lower(i.id::text), lower($4)) > 0
           OR strpos(lower(p.name), lower($4)) > 0
           OR EXISTS (
             SELECT 1 FROM project_library_item_topics it
             JOIN clip_tags t ON t.id = it.tag_id AND t.project_id = i.project_id
             WHERE it.item_id = i.id AND strpos(lower(t.name), lower($4)) > 0
           ))
       ORDER BY ${order("p.name")} LIMIT $7 OFFSET $8
     )
     SELECT i.*, ${itemTopics} AS topics, false AS hidden,
       NULL::timestamptz AS hidden_at,
       to_jsonb(s) AS source_row, record.recent_sort_at AS source_added_at,
       record.added_by AS source_added_by, false AS source_hidden,
       CASE
         WHEN copied.latest = i.version THEN 'already'
         WHEN copied.latest IS NOT NULL THEN 'earlier'
         ELSE 'new'
       END AS copy_status
     FROM page i
     JOIN project_library_sources s ON s.project_id = i.project_id AND s.id = i.source_id
     JOIN library_sources record ON record.project_id = s.project_id AND record.id = s.id
     LEFT JOIN LATERAL (
       SELECT max(prov.origin_version) AS latest
       FROM library_import_provenance prov
       JOIN project_library_items target
         ON target.project_id = prov.project_id AND target.id = prov.target_item_id
         AND target.kind <> 'page'
       WHERE prov.project_id = $5 AND prov.origin_project_id = i.project_id
         AND prov.origin_item_id = i.id AND prov.origin_version <= i.version
     ) copied ON true
     ORDER BY ${order("i.project_name")}`,
    [
      userId,
      query.originProjectId ?? null,
      query.kind ?? null,
      query.q ?? null,
      targetProjectId,
      query.logger ?? null,
      query.limit + 1,
      query.offset,
    ],
  );
  return DialogImportSearchPageSchema.parse({
    targetProjectId: targetProjectId.toLowerCase(),
    targetRole,
    projects,
    loggers: loggers.slice(0, 100),
    hasMoreLoggers: loggers.length > 100,
    results: rows.slice(0, query.limit).map((row) => ({
      project: {
        id: row.project_id,
        name: row.project_name,
        role: row.project_role,
      },
      item: mapItem(row),
      source: mapSource({
        ...(row.source_row as DbRow),
        added_at: row.source_added_at,
        added_by: row.source_added_by,
        hidden: row.source_hidden,
      }),
      loggerName: row.logger_name,
      copyStatus: row.copy_status,
      canImport:
        hasProjectPermission(targetRole, "write") &&
        hasProjectPermission(
          ProjectRoleSchema.parse(row.project_role),
          "write",
        ) &&
        row.copy_status !== "already",
    })),
    hasMore: rows.length > query.limit,
  });
}

/** Observe the target body, hide partition and ordinal in one SQL snapshot.
 * Rank all logged kinds (not just quotes), without aggregating other item bodies.
 */
export async function readLibraryQuoteLocation(
  db: LibraryQueryDatabase,
  projectId: string,
  id: string,
  includePages = false,
) {
  const query: ItemSnapshotQuery = {
    sort: "new",
    ...(includePages ? { includePages: "true" } : {}),
  };
  const { predicates, params } = itemListFilter(projectId, query);
  const {
    rows: [row],
  } = await db.query(
    `WITH ranked AS (
       SELECT i.id, row_number() OVER (
         PARTITION BY ${itemIsHidden} ORDER BY ${itemListOrder(query)}
       ) - 1 AS ordinal
       FROM project_library_items i ${predicates}
     )
     SELECT target.*, ranked.ordinal FROM (
       ${itemWithTopics}
       WHERE i.project_id = $1 AND i.id = $${params.length + 1} AND i.kind = 'quote'
     ) target JOIN ranked ON ranked.id = target.id`,
    [...params, id],
  );
  if (!row) throw new CatalogNotFoundError("Library quote not found.");
  const page = Math.floor(Number(row.ordinal) / libraryPageSize);
  if (
    !Number.isSafeInteger(page) ||
    page < 0 ||
    page * libraryPageSize > 100_000
  )
    throw new CatalogConflictError(
      "This quote is beyond the available Library pages.",
    );
  return LibraryQuoteLocationSchema.parse({ item: mapItem(row), page });
}

export async function readLibraryItemChanges(
  db: LibraryQueryDatabase,
  projectId: string,
  query: LibraryEntryQuery,
  known: CatalogKnownRows,
  id?: string,
  userId?: string,
) {
  const { predicates, params } = itemListFilter(projectId, query, userId);
  const { rows } = await db.query(
    `WITH page AS (
       SELECT i.id, i.project_id, i.version, i.created_at, i.updated_at,
         ${itemTopics} AS topics, ${itemHiddenAt} AS hidden_at,
         ${itemImportProvenance} AS import_provenance,
         row_number() OVER (ORDER BY ${itemListOrder(query)}) AS ordinal
       FROM project_library_items i
       ${predicates} AND ($${params.length + 4}::uuid IS NULL OR i.id = $${params.length + 4})
       ORDER BY ${itemListOrder(query)}
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}
     ), revisions AS (
       SELECT page.*, md5((to_jsonb(page) - 'ordinal')::text) AS revision FROM page
     )
     SELECT revisions.*, hidden_at IS NOT NULL AS hidden,
       CASE WHEN NOT (revisions.revision = ANY($${params.length + 3}::text[])) THEN (
         SELECT to_jsonb(i) FROM project_library_items i
         WHERE i.project_id = revisions.project_id AND i.id = revisions.id
       ) END AS body
     FROM revisions ORDER BY ordinal`,
    [...params, query.limit, query.offset, known, id ?? null],
  );
  return changedRows(
    await Promise.all(
      rows.map(async (row) =>
        row.body
          ? {
              ...row,
              body: await withPageContent(db, projectId, row.body as DbRow),
            }
          : row,
      ),
    ),
    mapEntry,
  );
}

export async function readLibraryItemSnapshot(
  db: LibraryQueryDatabase,
  projectId: string,
  query: ItemSnapshotQuery,
  userId?: string,
) {
  const { predicates, params } = itemListFilter(projectId, query, userId);
  const { rows } = await db.query(
    `SELECT i.id, i.project_id, i.source_id, i.version, i.created_by,
       i.created_at, EXISTS (
         SELECT 1 FROM library_item_hides h
         WHERE h.project_id = i.project_id AND h.item_id = i.id
       ) AS hidden FROM project_library_items i ${predicates} ORDER BY ${itemListOrder(query)}`,
    params,
  );
  return rows.map((row) =>
    ItemSnapshotRowSchema.parse({
      id: row.id,
      projectId: row.project_id,
      sourceId: row.source_id,
      version: row.version,
      createdBy: row.created_by,
      createdAt: new Date(row.created_at as string | Date).toISOString(),
      hidden: row.hidden,
    }),
  );
}

export async function readLibrarySourceSnapshot(
  db: LibraryQueryDatabase,
  projectId: string,
) {
  const { rows } = await db.query(
    `SELECT s.id, s.project_id, s.version, record.added_by,
       record.recent_sort_at AS added_at, record.hidden_at IS NOT NULL AS hidden
     FROM project_library_sources s
     JOIN library_sources record ON (record.project_id, record.id)=(s.project_id, s.id)
     WHERE s.project_id = $1 ORDER BY s.id`,
    [projectId],
  );
  return rows.map((row) =>
    SourceSnapshotRowSchema.parse({
      id: row.id,
      projectId: row.project_id,
      version: row.version,
      addedBy: row.added_by ?? null,
      addedAt:
        row.added_at == null
          ? null
          : new Date(row.added_at as string | Date).toISOString(),
      hidden: row.hidden,
    }),
  );
}
