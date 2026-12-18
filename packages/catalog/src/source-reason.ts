import {
  SourceReasonResponseSchema,
  type SourceReason,
} from "@research-video/contracts";
import type { SqlDatabase } from "@research-video/db-cloud";
import {
  CatalogConflictError,
  CatalogNotFoundError,
} from "./catalog-errors.ts";

type Session = Pick<SqlDatabase, "query">;
type DbRow = Record<string, unknown>;

// Historical column names are kept so existing extension versions and
// attribution remain authoritative for both clients.
export const youtubeReasonColumns = `s.youtube_reason, s.youtube_reason_updated_by,
  s.youtube_reason_updated_at, s.youtube_reason_version, editor.display_name AS editor_name`;

export function youtubeReason(row: DbRow | undefined): SourceReason | null {
  if (!row?.youtube_reason) return null;
  const updatedAt = row.youtube_reason_updated_at;
  return {
    text: String(row.youtube_reason),
    updatedBy: String(row.youtube_reason_updated_by),
    updatedAt:
      updatedAt instanceof Date ? updatedAt.toISOString() : String(updatedAt),
    updatedByName: String(row.editor_name),
  };
}

async function reasonRow(
  tx: Session,
  projectId: string,
  sourceId: string,
  lock: boolean,
) {
  const { rows } = await tx.query<DbRow>(
    `SELECT s.project_id, s.id, ${youtubeReasonColumns}
     FROM library_sources s LEFT JOIN users editor ON editor.id=s.youtube_reason_updated_by
     WHERE s.project_id=$1 AND s.id=$2 AND s.kind IN ('youtube','web_page')
     ${lock ? "FOR UPDATE OF s" : ""}`,
    [projectId, sourceId],
  );
  const row = rows[0];
  if (!row) throw new CatalogNotFoundError("Source Why not found.");
  return row;
}

function receipt(row: DbRow) {
  return SourceReasonResponseSchema.parse({
    projectId: row.project_id,
    sourceId: row.id,
    reasonVersion: Number(row.youtube_reason_version),
    reason: youtubeReason(row),
  });
}

export async function readSourceReason(
  tx: Session,
  projectId: string,
  sourceId: string,
) {
  return receipt(await reasonRow(tx, projectId, sourceId, false));
}

/** Only call inside an authenticated, authorized write transaction. */
export async function writeSourceReason(
  tx: Session,
  projectId: string,
  sourceId: string,
  userId: string,
  reason: string,
  expectedReasonVersion: number | undefined,
) {
  const current = await reasonRow(tx, projectId, sourceId, true);
  if (expectedReasonVersion !== Number(current.youtube_reason_version)) {
    throw new CatalogConflictError(
      current.editor_name
        ? `Why changed by ${current.editor_name}; reload to see it before saving.`
        : "Reload the saved Why before editing it.",
    );
  }
  const text = reason || null;
  if (current.youtube_reason === text) return receipt(current);
  const changed = await tx.query(
    `UPDATE library_sources
     SET youtube_reason=$3, youtube_reason_updated_by=$4,
       youtube_reason_updated_at=clock_timestamp(), version=version+1,
       youtube_reason_version=youtube_reason_version+1,
       editorial_actor_id=$4, editorial_version=version+1
     WHERE project_id=$1 AND id=$2 AND youtube_reason_version=$5
       AND kind IN ('youtube','web_page') AND youtube_reason IS DISTINCT FROM $3
     RETURNING id`,
    [projectId, sourceId, text, userId, expectedReasonVersion],
  );
  if (!changed.rows.length)
    throw new CatalogConflictError("Reload the saved Why before editing it.");
  return readSourceReason(tx, projectId, sourceId);
}
