import { createHash } from "node:crypto";
import {
  ProjectKeywordScannerSchemaVersion,
  ProjectKeywordMatchArtifactSchema,
  SourceKeywordHitsPageSchema,
  SourceKeywordHitsQuerySchema,
  type SourceKeywordHitsPage,
  type SourceKeywordHitsQuery,
} from "@research-video/contracts";
import {
  SourceKeywordTargetSchema,
  type SourceKeywordResolveRequest,
  type SourceKeywordTarget,
} from "@research-video/contracts/source-keyword-target";
import type { TranscriptObjectStore } from "@research-video/storage";
import type { SqlDatabase } from "@research-video/db-cloud";
import { canonicalJson } from "@research-video/export-settings";
import {
  mapSource,
  sourceListPredicates,
  sourceLoggedCountsSql,
  sourceTopics,
} from "./library-queries.ts";
import { SourceTextMatcherVersion } from "./source-keyword-text-cache.ts";
import { normalizeTagName } from "./topics.ts";

/** Only the exact active identity contributes counts. In particular the
 * historical fallback used by the legacy keyword settings/list must never
 * make an actionable current hit. Retained non-video text has the same
 * exact-current policy through the versioned derived cache. */
export async function readSourceKeywordHits(
  db: Pick<SqlDatabase, "query">,
  projectId: string,
  input: SourceKeywordHitsQuery,
): Promise<SourceKeywordHitsPage> {
  projectId = projectId.toLowerCase();
  const query = SourceKeywordHitsQuerySchema.parse(input);
  const direction = query.direction === "asc" ? "ASC" : "DESC";
  const orderBy =
    query.sort === "hits"
      ? `h.selected_total ${direction} NULLS LAST`
      : query.sort === "title"
        ? `lower(s.bibliography #>> '{title,value}') ${direction} NULLS LAST`
        : `record.recent_sort_at ${direction} NULLS LAST`;
  const {
    rows: [result],
  } = await db.query(
    `WITH project_state AS (
       SELECT id, keyword_set_version FROM projects WHERE id=$1
     ), enabled AS (
       SELECT k.project_id, k.id, k.label FROM project_keywords k
       WHERE k.project_id=$1 AND k.enabled
     ), identities AS (
       SELECT record.project_id, record.id AS source_id, record.hidden_at,
              pv.active_transcript_version_id AS transcript_id,
              exact.id AS scan_id, COALESCE(exact.keyword_counts, cached.keyword_counts) AS keyword_counts,
              t.text_kind,t.content_key,cached.matcher_version,
              CASE
                WHEN record.legacy_video_id IS NOT NULL THEN
                  CASE WHEN pv.active_transcript_version_id IS NULL THEN 'no_text'
                       WHEN exact.keyword_counts IS NOT NULL THEN 'complete'
                       ELSE 'pending' END
                WHEN record.kind='audio' AND record.details->>'role' IN
                  ('sound_effect','ambience','music') THEN 'no_speech'
                WHEN t.content_key IS NOT NULL THEN COALESCE(cached.state,'pending')
                ELSE 'no_text'
              END AS state
       FROM library_sources record
       JOIN project_state p ON p.id=record.project_id
       LEFT JOIN project_videos pv ON pv.project_id=record.project_id
         AND pv.video_id=record.legacy_video_id
       LEFT JOIN project_keyword_scans exact ON exact.project_id=pv.project_id
         AND exact.video_id=pv.video_id
         AND exact.transcript_version_id=pv.active_transcript_version_id
         AND exact.keyword_set_version=p.keyword_set_version
         AND exact.scanner_schema_version=$6
         AND exact.state='completed'
       LEFT JOIN current_source_keyword_text t ON (t.project_id,t.source_id)=(record.project_id,record.id)
       LEFT JOIN source_keyword_text_hits cached ON (cached.project_id,cached.source_id)=(t.project_id,t.source_id)
         AND cached.content_key=t.content_key AND cached.keyword_set_version=p.keyword_set_version
         AND cached.matcher_version=$11
       WHERE record.project_id=$1
     ), counts AS (
       SELECT i.project_id, i.source_id, k.id AS keyword_id,
              max((entry.value->>'occurrenceCount')::bigint) AS n
       FROM identities i
       CROSS JOIN LATERAL jsonb_array_elements(i.keyword_counts) AS entry(value)
       JOIN enabled k ON k.project_id=i.project_id AND k.id::text=entry.value->>'keywordId'
       WHERE i.state='complete' AND (entry.value->>'occurrenceCount')::bigint > 0
       GROUP BY i.project_id, i.source_id, k.id
     ), visible_totals AS (
       SELECT k.id AS keyword_id, k.label,
              COALESCE(sum(c.n), 0)::bigint AS occurrence_count,
              count(c.source_id)::bigint AS source_count
       FROM enabled k
       LEFT JOIN (
         SELECT c.* FROM counts c JOIN identities i
           ON (i.project_id,i.source_id)=(c.project_id,c.source_id)
         WHERE i.hidden_at IS NULL
       ) c ON c.project_id=k.project_id AND c.keyword_id=k.id
       GROUP BY k.id, k.label
     ), selected_counts AS (
       SELECT c.project_id, c.source_id, sum(c.n)::bigint AS selected_total,
              jsonb_agg(jsonb_build_object('keywordId',c.keyword_id,
                'occurrenceCount',c.n) ORDER BY c.n DESC, c.keyword_id) AS selected_counts
       FROM counts c
       WHERE cardinality($5::uuid[])=0 OR c.keyword_id=ANY($5::uuid[])
       GROUP BY c.project_id, c.source_id
     ), hits AS (
       SELECT i.*,
              CASE WHEN i.state='complete' THEN COALESCE(c.selected_total,0)
                END AS selected_total,
              COALESCE(c.selected_counts,'[]'::jsonb) AS selected_counts
       FROM identities i LEFT JOIN selected_counts c
         ON (c.project_id,c.source_id)=(i.project_id,i.source_id)
     ), matched AS (
       SELECT s.id, s.project_id,
              row_number() OVER (ORDER BY ${orderBy},
                record.recent_sort_at DESC NULLS LAST, s.id) AS pos
       FROM project_library_sources s
       JOIN library_sources record ON (record.project_id,record.id)=(s.project_id,s.id)
       JOIN hits h ON (h.project_id,h.source_id)=(s.project_id,s.id)
       WHERE ${sourceListPredicates("$7", "$8")}
         AND (cardinality($5::uuid[])=0 OR h.selected_total > 0)
     ), page AS (
       SELECT s.*, ${sourceTopics} AS source_topics, record.recent_sort_at AS added_at, record.added_by,
              record.hidden_at IS NOT NULL AS hidden, m.pos,
              h.state, h.selected_total, h.selected_counts, h.transcript_id, h.scan_id, h.text_kind, h.content_key, h.matcher_version
       FROM (SELECT * FROM matched ORDER BY pos LIMIT $9 OFFSET $10) m
       JOIN project_library_sources s ON (s.project_id,s.id)=(m.project_id,m.id)
       JOIN library_sources record ON (record.project_id,record.id)=(s.project_id,s.id)
       JOIN hits h ON (h.project_id,h.source_id)=(s.project_id,s.id)
     )
     SELECT p.keyword_set_version,
       (SELECT count(*)::integer FROM identities WHERE hidden_at IS NULL) AS visible_count,
       (SELECT count(*)::integer FROM identities WHERE hidden_at IS NULL AND state='pending') AS visible_pending_count,
       (SELECT count(*)::integer FROM identities WHERE hidden_at IS NULL AND state='error') AS visible_error_count,
       (SELECT count(*)::integer FROM matched) AS matched_count,
       COALESCE((SELECT jsonb_agg(jsonb_build_object(
           'keywordId',keyword_id,'label',label,'occurrenceCount',occurrence_count,
           'sourceCount',source_count) ORDER BY occurrence_count DESC, lower(label),keyword_id)
         FROM visible_totals), '[]'::jsonb) AS totals,
       COALESCE((SELECT jsonb_agg(to_jsonb(page) ||
           jsonb_build_object('logged_counts',${sourceLoggedCountsSql}) ORDER BY pos)
         FROM page), '[]'::jsonb) AS page_rows
     FROM project_state p`,
    [
      projectId,
      query.kind ?? null,
      query.topic ? normalizeTagName(query.topic) : null,
      query.q ?? null,
      query.selectedKeywordIds,
      ProjectKeywordScannerSchemaVersion,
      query.hidden,
      query.subtype ?? null,
      query.limit,
      query.offset,
      SourceTextMatcherVersion,
    ],
  );
  if (!result)
    throw new Error("Authorized project keyword projection is missing.");
  const page = {
    projectId,
    keywordSetVersion: result.keyword_set_version,
    query,
    visibleSourceCount: result.visible_count,
    visiblePendingSourceCount: result.visible_pending_count,
    visibleErrorSourceCount: result.visible_error_count,
    matchedSourceCount: result.matched_count,
    totals: result.totals,
    rows: (result.page_rows as Record<string, unknown>[]).map((row) => ({
      source: mapSource(row),
      hits: {
        state: row.state,
        total: row.selected_total,
        counts: row.selected_counts,
        identity:
          row.state === "complete"
            ? row.scan_id
              ? {
                  kind: "video",
                  transcriptVersionId: row.transcript_id,
                  scanId: row.scan_id,
                }
              : {
                  kind: row.text_kind,
                  contentKey: row.content_key,
                  matcherVersion: row.matcher_version,
                }
            : null,
      },
    })),
  };
  // This is a full response revision, not an editorial source version: the
  // selected counts, scan identities, visibility, sort and query all matter.
  return SourceKeywordHitsPageSchema.parse({
    ...page,
    revision: createHash("sha256").update(canonicalJson(page)).digest("hex"),
  });
}

/** Revisions include the entire source and its projected hits, not merely
 * the editorial source version. Even a newly completed scan changes a row. */
export function sourceKeywordPageChanges(
  page: SourceKeywordHitsPage,
  known: readonly string[],
) {
  const have = new Set(known);
  return {
    ...page,
    rows: page.rows.map((row) => {
      const revision = createHash("sha256")
        .update(canonicalJson(row))
        .digest("hex");
      return {
        id: row.source.id,
        revision,
        ...(have.has(revision) ? {} : { row }),
      };
    }),
  };
}

/** Resolve only the exact current row from the same authorized snapshot.
 * No object locator or caller-provided time/position is returned or trusted. */
export async function resolveSourceKeywordHit(
  db: Pick<SqlDatabase, "query">,
  store: TranscriptObjectStore,
  projectId: string,
  input: SourceKeywordResolveRequest,
): Promise<SourceKeywordTarget | null> {
  const page = await readSourceKeywordHits(db, projectId, input.query);
  const row = page.rows.find(({ source }) => source.id === input.sourceId);
  if (
    !row ||
    page.keywordSetVersion !== input.keywordSetVersion ||
    row.hits.state !== "complete" ||
    row.hits.total === 0 ||
    canonicalJson(row.hits.identity) !== canonicalJson(input.identity)
  )
    return null;
  const ids = row.hits.counts.map((count) => count.keywordId);
  const { rows: aliases } = await db.query(
    `SELECT a.id, a.keyword_id, a.phrase FROM project_keyword_aliases a
      JOIN project_keywords k ON (a.project_id,a.keyword_id)=(k.project_id,k.id)
      WHERE a.project_id=$1 AND a.enabled AND k.enabled AND k.id=ANY($2::uuid[])`,
    [projectId, ids],
  );
  const scope = { projectId: page.projectId, sourceId: row.source.id };
  const identity = row.hits.identity;
  if (identity.kind === "video") {
    const {
      rows: [scan],
    } = await db.query(
      `SELECT s.* FROM project_keyword_scans s
       JOIN library_sources r ON r.project_id=s.project_id AND r.legacy_video_id=s.video_id
       WHERE s.project_id=$1 AND r.id=$2 AND s.id=$3`,
      [projectId, row.source.id, identity.scanId],
    );
    if (!scan || row.source.kind !== "youtube") return null;
    const stored = await store.getBounded(
      String(scan.artifact_object_key),
      String(scan.artifact_object_version_id),
      50_000_000,
    );
    if (
      !stored ||
      stored.bytes.byteLength !== Number(scan.artifact_size_bytes) ||
      createHash("sha256").update(stored.bytes).digest("hex") !==
        scan.artifact_sha256
    )
      return null;
    let decoded: unknown;
    try {
      decoded = JSON.parse(new TextDecoder().decode(stored.bytes));
    } catch {
      return null;
    }
    const artifact = ProjectKeywordMatchArtifactSchema.safeParse(decoded);
    if (
      !artifact.success ||
      artifact.data.projectId !== page.projectId ||
      artifact.data.projectVideoId !== scan.video_id ||
      artifact.data.transcriptVersionId !== identity.transcriptVersionId ||
      artifact.data.keywordSetVersion !== page.keywordSetVersion
    )
      return null;
    const selectedIds = new Set(ids);
    const aliasesById = new Map(aliases.map((alias) => [alias.id, alias]));
    const actualCounts = new Map<string, number>();
    type Evidence =
      (typeof artifact.data.occurrences)[number]["evidence"][number];
    let first: { e: Evidence; phrase: unknown } | undefined;
    for (const occurrence of artifact.data.occurrences) {
      if (!selectedIds.has(occurrence.keywordId)) continue;
      actualCounts.set(
        occurrence.keywordId,
        (actualCounts.get(occurrence.keywordId) ?? 0) + 1,
      );
      for (const e of occurrence.evidence) {
        const alias = aliasesById.get(e.aliasId);
        if (
          e.keywordId !== occurrence.keywordId ||
          alias?.keyword_id !== e.keywordId
        )
          continue;
        const prior = first?.e;
        if (
          !prior ||
          (e.startMs - prior.startMs ||
            e.endMs - prior.endMs ||
            e.trackId.localeCompare(prior.trackId) ||
            e.aliasId.localeCompare(prior.aliasId)) < 0
        )
          first = { e, phrase: alias.phrase };
      }
    }
    if (
      row.hits.counts.some(
        (count) => actualCounts.get(count.keywordId) !== count.occurrenceCount,
      )
    )
      return null;
    const media = row.source.sourceIdentity;
    const providerMediaId =
      media?.providerMediaId ?? row.source.providerMediaId;
    if (!first || !providerMediaId || (media && media.provider !== "youtube"))
      return null;
    return SourceKeywordTargetSchema.parse({
      ...scope,
      kind: "keyword",
      providerMediaId,
      canonicalUrl:
        media?.canonicalUrl ??
        `https://www.youtube.com/watch?v=${providerMediaId}`,
      seekMs: first.e.startMs,
      timingPrecision: first.e.timingPrecision,
      trackId: first.e.trackId,
      transcriptVersionId: identity.transcriptVersionId,
      segmentIds: first.e.segmentIds,
      aliasPhrase: first.phrase,
    });
  }
  const {
    rows: [text],
  } = await db.query(
    `SELECT t.*, c.keyword_counts FROM current_source_keyword_text t
     JOIN source_keyword_text_hits c ON (c.project_id,c.source_id,c.content_key)=(t.project_id,t.source_id,t.content_key)
     WHERE t.project_id=$1 AND t.source_id=$2 AND t.content_key=$3
       AND c.keyword_set_version=$4 AND c.matcher_version=$5 AND c.state='complete'`,
    [
      projectId,
      row.source.id,
      identity.contentKey,
      page.keywordSetVersion,
      identity.matcherVersion,
    ],
  );
  if (!text) return null;
  const first = (
    text.keyword_counts as {
      keywordId: string;
      first: {
        aliasId: string;
        firstTerm: number;
        page?: number;
        startMs?: number;
      };
    }[]
  )
    .filter((c) => ids.includes(c.keywordId))
    .flatMap((c) => {
      const alias = aliases.find(
        (a) => a.id === c.first.aliasId && a.keyword_id === c.keywordId,
      );
      return alias ? [{ ...c.first, phrase: alias.phrase }] : [];
    })
    .sort(
      (a, b) =>
        (a.page ?? 0) - (b.page ?? 0) ||
        (a.startMs ?? 0) - (b.startMs ?? 0) ||
        a.firstTerm - b.firstTerm ||
        a.aliasId.localeCompare(b.aliasId),
    )[0];
  if (!first) return null;
  const common = { ...scope, aliasPhrase: first.phrase };
  const evidence = text.evidence;
  switch (identity.kind) {
    case "web_page":
      return SourceKeywordTargetSchema.parse({
        ...common,
        kind: "web_keyword",
        firstTerm: first.firstTerm,
        textSha256: createHash("sha256").update(String(evidence)).digest("hex"),
      });
    case "saved_page":
      return SourceKeywordTargetSchema.parse({
        ...common,
        kind: "saved_page_keyword",
        firstTerm: first.firstTerm,
        savedPageId: text.saved_page_id,
        wordsSha256: (evidence as unknown[])[1],
      });
    case "pdf":
      return SourceKeywordTargetSchema.parse({
        ...common,
        kind: "pdf_keyword",
        firstTerm: first.firstTerm,
        page: first.page,
        documentSha256: text.pdf_sha256,
      });
    case "audio":
    case "local_video":
      return SourceKeywordTargetSchema.parse({
        ...common,
        kind:
          identity.kind === "audio" ? "audio_keyword" : "local_video_keyword",
        seekMs: first.startMs,
        firstTerm: first.firstTerm,
        transcriptSha256: createHash("sha256")
          .update(
            JSON.stringify(
              (
                evidence as {
                  segments: { text: string; startMs: number; endMs: number }[];
                }[]
              )[0]!.segments.map((s) => [s.text, s.startMs, s.endMs]),
            ),
          )
          .digest("hex"),
      });
  }
}
