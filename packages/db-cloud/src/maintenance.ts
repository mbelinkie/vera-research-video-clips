import { lstat } from "node:fs/promises";
import { join } from "node:path";

export const pilotBackupGatePath = (objectRoot: string) =>
  join(objectRoot, ".vera-backup-writes-blocked");

export async function pilotBackupGateIsActive(
  objectRoot: string,
): Promise<boolean> {
  try {
    await lstat(pilotBackupGatePath(objectRoot));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    // An unreadable gate is not safe evidence that writes may proceed.
    throw error;
  }
}

// A legacy V1/V2 backup cannot prove both role ACLs, journal or retained
// Authoring assets. Never let an old operator path silently create or
// promote one against a shared target.
export async function assertStandalonePilotCatalog(db: {
  query<T extends { shared: boolean }>(sql: string): Promise<{ rows: T[] }>;
}) {
  const result = await db.query<{ shared: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname='stt_authoring') AS shared",
  );
  if (result.rows.length !== 1 || result.rows[0]?.shared !== false)
    throw new Error(
      "Shared catalog requires the dual-service maintenance fence and authenticated manifest",
    );
}
