import { rightsBasisRequiredMessage } from "@research-video/contracts";
import type { CloudDatabase } from "@research-video/db-cloud";

import { CatalogConflictError } from "./catalog-errors.ts";

export class ProjectRightsBasisRequiredError extends CatalogConflictError {
  override readonly code = "rights_basis_required";
  constructor() {
    super(rightsBasisRequiredMessage);
  }
}

export class ProjectRightsBasisExportCountChangedError extends CatalogConflictError {
  override readonly code = "rights_basis_export_count_changed";
  constructor() {
    super("The export count changed. Review it and confirm the change again.");
  }
}

/**
 * The gate for paid online work and media export (#335). Call it inside the
 * transaction that writes the work, and only for a member already allowed to
 * write. Returns the version new exports are stamped with.
 *
 * It takes no lock, because a caller may already hold its membership row and
 * project locks come first. None is needed: a confirmed project never becomes
 * unconfirmed, and an export that read the older version simply came first.
 */
export async function requireConfirmedRightsBasis(
  database: Pick<CloudDatabase, "query">,
  projectId: string,
): Promise<number> {
  const result = await database.query<{ rights_basis_version: number }>(
    "SELECT rights_basis_version FROM projects WHERE id = $1",
    [projectId],
  );
  const version = Number(result.rows[0]?.rights_basis_version ?? 0);
  if (version < 1) throw new ProjectRightsBasisRequiredError();
  return version;
}

/** Restarting a batch is a paid send only when the batch uses an online service. */
export async function requireRightsBasisForBatch(
  database: Pick<CloudDatabase, "query">,
  projectId: string,
  batchId: string,
): Promise<void> {
  const paid = await database.query(
    `SELECT 1 FROM transcription_batches
     WHERE id = $1 AND project_id = $2
       AND (transcription_execution_policy->>'execution' = 'cloud'
         OR translation_provider IS NOT NULL)`,
    [batchId, projectId],
  );
  if (paid.rows[0]) await requireConfirmedRightsBasis(database, projectId);
}
