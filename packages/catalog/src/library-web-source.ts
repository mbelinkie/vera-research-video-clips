import {
  canonicalLinkDigest,
  type SqlDatabase,
} from "@research-video/db-cloud";
import { CatalogConflictError } from "./catalog-errors.ts";
export { articleIdentity, canonicalWebLink } from "@research-video/db-cloud";

type Session = Pick<SqlDatabase, "query">;

export async function lockSourceIdentity(tx: Session, projectId: string) {
  // Serialize URL edits and source creation before inspecting current addresses or retry keys.
  await tx.query(
    "SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text, 77))",
    [projectId],
  );
}

export async function findArticle(
  tx: Session,
  projectId: string,
  identity: string,
  excludeId?: string,
) {
  const { rows } = await tx.query<{ id: string; canonical: string }>(
    `SELECT id, web_url_canonical AS canonical FROM library_sources
     WHERE project_id = $1 AND kind = 'web_page'
       AND web_url_sha256 = $2
       AND ($3::uuid IS NULL OR id <> $3)`,
    [projectId, canonicalLinkDigest(identity), excludeId ?? null],
  );
  const match = rows[0];
  // The bounded index is not a license to reuse a different exact URL.
  if (match && match.canonical !== identity)
    throw new CatalogConflictError(
      "The article identity could not be resolved safely.",
    );
  return match?.id;
}
