// TL#1256: this release's catalog migrations, run by an update on a restored
// copy. Never a runtime path: it needs the offline login and an exact database.
import {
  createPostgresCloudDatabase,
  runCloudMigrations,
} from "../../packages/db-cloud/src/index.ts";
import { sharedMaintenanceRefusal as refuse } from "./shared-maintenance.ts";

export async function migrateSharedCatalog(
  maintenanceUrl: string,
  database: { databaseName: string; databaseOid: string },
): Promise<string[]> {
  const url = new URL(maintenanceUrl);
  if (
    url.hostname !== "127.0.0.1" ||
    url.username !== "vera_authority_maintenance" ||
    url.pathname !== "/" + database.databaseName ||
    url.search
  )
    throw refuse();
  const db = createPostgresCloudDatabase({
    connectionString: maintenanceUrl,
    max: 1,
    options: "-c role=vera_catalog_owner -c search_path=public",
  });
  try {
    const { rows } = await db.query<{ exact: boolean }>(
      `SELECT (session_user='vera_authority_maintenance' AND current_user='vera_catalog_owner'
         AND (SELECT oid::text FROM pg_catalog.pg_database WHERE datname=current_database())=$1) AS exact`,
      [database.databaseOid],
    );
    if (rows[0]?.exact !== true) throw refuse();
    return await runCloudMigrations(db);
  } finally {
    await db.close();
  }
}

if (import.meta.url === new URL(process.argv[1] ?? "", "file:").href) {
  await migrateSharedCatalog(
    process.env.VERA_SHARED_MAINTENANCE_URL ?? "",
    JSON.parse(process.env.VERA_SHARED_DATABASE ?? "{}"),
  );
}
