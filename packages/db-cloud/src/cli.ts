import { PGlite } from "@electric-sql/pglite";

import {
  createPostgresCloudDatabase,
  inventorySourceIdentityIssues,
  runCloudMigrations,
} from "./index.ts";

// Explicit operator-only inventory. It never applies migrations or mutates the
// catalog; the transaction itself is read-only. Do not run against a retained
// catalog without the separate migration-review/operational authorization.
if (process.argv.includes("--source-identity-inventory")) {
  if (process.argv.includes("--test"))
    throw new Error("Choose exactly one cloud database operation.");
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString)
    throw new Error(
      "An explicit DATABASE_URL is required for source identity inventory.",
    );
  const database = createPostgresCloudDatabase({
    connectionString,
    application_name: "vera-source-identity-inventory",
    connectionTimeoutMillis: 5000,
  });
  try {
    const issues = await database.transaction(
      () => inventorySourceIdentityIssues(database),
      { readOnly: true, repeatableRead: true },
    );
    process.stdout.write(JSON.stringify({ issues }, null, 2) + "\n");
    if (issues.length) process.exitCode = 1;
  } finally {
    await database.close();
  }
} else {
  if (!process.argv.includes("--test")) {
    throw new Error(
      "Only the embedded --test migration target exists in Milestone 0",
    );
  }

  const database = new PGlite();
  try {
    const applied = await runCloudMigrations(database);
    const result = await database.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'projects'",
    );
    if (result.rows.length !== 1)
      throw new Error("Cloud migration validation did not create projects");
    process.stdout.write(
      `Cloud migrations valid (${applied.length} newly applied)\n`,
    );
  } finally {
    await database.close();
  }
}
