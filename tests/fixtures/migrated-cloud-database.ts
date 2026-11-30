import { PGlite } from "@electric-sql/pglite";

import { runCloudMigrations } from "@research-video/db-cloud";

let template: Promise<Blob> | undefined;

export async function createMigratedCloudTestDatabase(): Promise<PGlite> {
  if (template) {
    return PGlite.create({ loadDataDir: await template });
  }

  const database = new PGlite();
  // Capture the empty archive before giving the first test its database.
  template = runCloudMigrations(database).then(() =>
    database.dumpDataDir("none"),
  );
  try {
    await template;
    return database;
  } catch (error) {
    template = undefined;
    await database.close();
    throw error;
  }
}
