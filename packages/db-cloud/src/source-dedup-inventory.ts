import { canonicalLinkDigest, canonicalWebLink } from "./canonical-web-link.ts";
import type { CloudDatabase } from "./index.ts";

type Query = Pick<CloudDatabase, "query">;
type SourceRow = {
  project_id: string;
  id: string;
  kind: string;
  url: string | null;
  legacy_video_id: string | null;
  explicit_provider: string | null;
  explicit_media_id: string | null;
  has_explicit_identity: boolean;
  registry_provider: string | null;
  registry_media_id: string | null;
};

export type SourceIdentityIssue = {
  projectId: string;
  kind: "web_page" | "youtube";
  sourceIds: string[];
  reason:
    | "duplicate"
    | "invalid_web_url"
    | "invalid_video_binding"
    | "digest_collision";
  digest?: string;
};

/**
 * A read-only inventory, also used under migration's table locks.
 * Never include saved URLs, author details or raw provider IDs in diagnostics.
 */
async function scanSourceIdentities(db: Query) {
  const { rows } = await db.query<SourceRow>(
    `SELECT s.project_id, s.id, s.kind,
       effective.bibliography #>> '{url,value}' AS url,
       s.legacy_video_id,
       s.source_identity->>'provider' AS explicit_provider,
       s.source_identity->>'providerMediaId' AS explicit_media_id,
       s.source_identity IS NOT NULL AS has_explicit_identity,
       v.source_provider AS registry_provider, v.provider_media_id AS registry_media_id
     FROM library_sources s
     JOIN project_library_sources effective ON effective.project_id=s.project_id AND effective.id=s.id
     LEFT JOIN videos v ON v.id=s.id
     WHERE s.kind IN ('web_page','youtube') OR s.source_identity->>'provider' = 'youtube'
     ORDER BY s.project_id,s.kind,s.id`,
  );
  const issues: SourceIdentityIssue[] = [];
  const links: {
    projectId: string;
    id: string;
    raw: string;
    canonical: string;
    digest: string;
  }[] = [];
  const groups = new Map<
    string,
    { issue: SourceIdentityIssue; canonical: string }
  >();
  for (const row of rows) {
    const { project_id: projectId, id, kind } = row;
    if (row.explicit_provider === "youtube" && kind !== "youtube")
      issues.push({
        projectId,
        kind: "youtube",
        sourceIds: [id],
        reason: "invalid_video_binding",
      });
    if (kind !== "web_page" && kind !== "youtube") continue;
    const invalid = (reason: SourceIdentityIssue["reason"]) =>
      issues.push({ projectId, kind, sourceIds: [id], reason });
    let canonical: string;
    let digest: string;
    if (kind === "web_page") {
      // A page must not inherit a video citation from the legacy link.
      if (row.legacy_video_id !== null) {
        invalid("invalid_web_url");
        continue;
      }
      if (row.url === null) continue;
      try {
        const link = canonicalWebLink(row.url);
        ({ canonical, digest } = link);
        links.push({ projectId, id, ...link });
      } catch {
        invalid("invalid_web_url");
        continue;
      }
    } else {
      const mediaId = row.has_explicit_identity
        ? row.explicit_media_id
        : row.legacy_video_id !== null
          ? row.registry_media_id
          : null;
      if (
        row.has_explicit_identity &&
        (row.explicit_provider !== "youtube" ||
          !mediaId ||
          row.registry_provider !== "youtube" ||
          row.registry_media_id !== mediaId)
      )
        invalid("invalid_video_binding");
      if (row.legacy_video_id !== null && row.registry_provider !== "youtube")
        invalid("invalid_video_binding");
      if (!mediaId) continue;
      canonical = mediaId;
      digest = canonicalLinkDigest(canonical);
    }
    const key = JSON.stringify([projectId, kind, digest]);
    const existing = groups.get(key);
    if (existing) {
      existing.issue.sourceIds.push(id);
      if (existing.canonical !== canonical)
        existing.issue.reason = "digest_collision";
    } else {
      groups.set(key, {
        canonical,
        issue: {
          projectId,
          kind,
          sourceIds: [id],
          reason: "duplicate",
          digest,
        },
      });
    }
  }
  for (const { issue } of groups.values())
    if (issue.sourceIds.length > 1) issues.push(issue);
  return { issues, links };
}

export async function inventorySourceIdentityIssues(
  db: Query,
): Promise<SourceIdentityIssue[]> {
  return (await scanSourceIdentities(db)).issues;
}

/** Called only by migration 0083, inside the schema transaction. */
export async function backfillSourceIdentityKeys(db: Query) {
  const { issues, links } = await scanSourceIdentities(db);
  if (issues.length)
    throw new Error(
      "Source identity migration refused; inspect and resolve legacy records without merging: " +
        JSON.stringify(issues),
    );
  for (const { projectId, id, raw, canonical, digest } of links)
    await db.query(
      `UPDATE library_sources SET web_url_raw=$3,web_url_canonical=$4,web_url_sha256=$5
       WHERE project_id=$1 AND id=$2`,
      [projectId, id, raw, canonical, digest],
    );
}
