import { randomUUID } from "node:crypto";
import { ClipTagNameSchema, TopicsSchema } from "@research-video/contracts";
import type { SqlDatabase } from "@research-video/db-cloud";
import { CatalogConflictError } from "./catalog-errors.ts";

export function normalizeTagName(value: string) {
  return ClipTagNameSchema.parse(value)
    .normalize("NFKC")
    .toLocaleLowerCase("en-US");
}

export async function addTopics(
  db: Pick<SqlDatabase, "query">,
  legacyClip: boolean | "source" | "moment",
  projectId: string,
  itemId: string,
  names: readonly string[],
  now: string,
) {
  if (legacyClip === "moment") TopicsSchema.parse(names);
  const byNormalizedName = new Map<string, string>();
  for (const name of names) {
    const normalized = normalizeTagName(name);
    if (!byNormalizedName.has(normalized))
      byNormalizedName.set(normalized, name.trim());
  }
  // Lock shared dictionary entries in the same order across writers.
  for (const normalized of [...byNormalizedName.keys()].sort()) {
    const tag = await db.query<{ id: string }>(
      `INSERT INTO clip_tags(id,project_id,name,normalized_name,created_at)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT(project_id,normalized_name) DO UPDATE SET normalized_name=excluded.normalized_name
       RETURNING id`,
      [
        randomUUID(),
        projectId,
        byNormalizedName.get(normalized),
        normalized,
        now,
      ],
    );
    await db.query(
      legacyClip === "source"
        ? "INSERT INTO library_source_topics(source_id,tag_id,project_id,used_at) VALUES($1,$2,$3,$4) ON CONFLICT (project_id,source_id,tag_id) DO UPDATE SET used_at=GREATEST(library_source_topics.used_at,excluded.used_at)"
        : legacyClip === "moment"
          ? "INSERT INTO youtube_source_moment_topics(moment_id,tag_id,project_id,used_at) VALUES($1,$2,$3,$4) ON CONFLICT (project_id,moment_id,tag_id) DO NOTHING"
          : legacyClip
            ? "INSERT INTO clip_candidate_tags(clip_id,tag_id) VALUES($1,$2) ON CONFLICT DO NOTHING"
            : "INSERT INTO library_item_topics(item_id,tag_id,project_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
      legacyClip === "source" || legacyClip === "moment"
        ? [itemId, tag.rows[0]!.id, projectId, now]
        : legacyClip
          ? [itemId, tag.rows[0]!.id]
          : [itemId, tag.rows[0]!.id, projectId],
    );
  }
}

// The caller must hold project write authorization and a transaction. Source
// saves are additive: a stale confirmation cannot erase another author's tags.
export async function readSourceTopics(
  db: Pick<SqlDatabase, "query">,
  projectId: string,
  sourceId: string,
) {
  const { rows } = await db.query<{ name: string }>(
    `SELECT t.name FROM library_source_topics st
      JOIN clip_tags t ON (t.project_id,t.id)=(st.project_id,st.tag_id)
      WHERE st.project_id=$1 AND st.source_id=$2 ORDER BY t.normalized_name,t.id`,
    [projectId, sourceId],
  );
  return rows.map(({ name }) => name);
}

export async function addSourceTopics(
  db: Pick<SqlDatabase, "query">,
  projectId: string,
  sourceId: string,
  names: readonly string[] | undefined,
  now: string,
) {
  if (!names?.length) return;
  TopicsSchema.parse(names);
  const locked = await db.query(
    "SELECT id FROM library_sources WHERE project_id=$1 AND id=$2 AND kind IN ('youtube','web_page','pdf') FOR UPDATE",
    [projectId, sourceId],
  );
  if (!locked.rows.length)
    throw new CatalogConflictError("The source is no longer available.");
  const existing = new Set(
    (await readSourceTopics(db, projectId, sourceId)).map(normalizeTagName),
  );
  const added = new Set(
    names.map(normalizeTagName).filter((name) => !existing.has(name)),
  );
  if (existing.size + added.size > 50)
    throw new CatalogConflictError(
      "A source can have at most 50 topics. No topics were changed.",
    );
  await addTopics(db, "source", projectId, sourceId, names, now);
  if (added.size)
    await db.query(
      "UPDATE library_sources SET version=version+1 WHERE project_id=$1 AND id=$2",
      [projectId, sourceId],
    );
}
