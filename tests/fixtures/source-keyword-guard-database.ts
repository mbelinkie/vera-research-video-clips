// Explicit opt-in for the same RS-1046 assertions against a fresh local
// PostgreSQL database. Ordinary test runs retain the embedded fixture.
import {
  asCloudDatabase,
  createPostgresCloudDatabase,
  type CloudDatabase,
  runCloudMigrations,
} from "@research-video/db-cloud";
import { createMigratedCloudTestDatabase } from "./migrated-cloud-database.ts";

export async function createSourceKeywordGuardDatabase(): Promise<CloudDatabase> {
  const connectionString = process.env.VERA_1046_GUARD_DB_URL;
  if (!connectionString)
    return asCloudDatabase(await createMigratedCloudTestDatabase());
  const url = new URL(connectionString);
  if (
    process.platform !== "linux" ||
    process.getuid?.() === 0 ||
    !process.env.VERA_GATE_EXECUTION ||
    url.protocol !== "postgresql:" ||
    url.hostname !== "127.0.0.1" ||
    url.username !== "vera_keyword_1046_test" ||
    url.password ||
    url.search ||
    url.hash ||
    !/^\/vera50_test_1046_[a-z0-9_]+$/u.test(url.pathname)
  )
    throw new Error("Require isolated unprivileged managed RS-1046 PostgreSQL");
  const database = createPostgresCloudDatabase({
    connectionString,
    max: 3,
    connectionTimeoutMillis: 3000,
  });
  try {
    const existing = await database.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema='public'",
    );
    if (existing.rows.length)
      throw new Error("Require a fresh empty test database");
    await runCloudMigrations(database);
    return database;
  } catch (error) {
    await database.close();
    throw error;
  }
}
