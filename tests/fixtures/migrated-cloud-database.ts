import { PGlite } from "@electric-sql/pglite";

import { runCloudMigrations } from "@research-video/db-cloud";

let template: Promise<Blob> | undefined;

async function dumpEmptyMigratedDatabase(): Promise<Blob> {
  const database = new PGlite();
  try {
    await runCloudMigrations(database);
    return await database.dumpDataDir("none");
  } finally {
    await database.close();
  }
}

export async function createMigratedCloudTestDatabase(): Promise<PGlite> {
  // Only the empty archive is shared. Each instance loads its own in-memory files.
  template ??= dumpEmptyMigratedDatabase();
  return PGlite.create({ loadDataDir: await template });
}
