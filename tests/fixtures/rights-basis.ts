import type { SharedProjectCatalog } from "@research-video/catalog";
import type { AuthenticatedActor } from "@research-video/contracts";
import type { CloudDatabase } from "@research-video/db-cloud";

/** Exports and paid online work need a confirmed basis (#335). */
export async function confirmRightsBasis(
  catalog: SharedProjectCatalog,
  producer: AuthenticatedActor,
  projectId: string,
) {
  return catalog.updateProjectRightsBasis(producer, projectId, {
    basis: "fair_use",
    expectedVersion: 0,
    idempotencyKey: `confirm-rights:${projectId}`,
  });
}

/** Every row of every table, so a refusal can prove that it wrote nothing. */
export async function everyRow(
  database: Pick<CloudDatabase, "query">,
): Promise<Record<string, unknown>> {
  const tables = await database.query<{ name: string }>(
    `SELECT tablename::text AS name FROM pg_tables
     WHERE schemaname = current_schema() ORDER BY 1`,
  );
  const rows: Record<string, unknown> = {};
  for (const { name } of tables.rows) {
    const table = await database.query<{ content: unknown }>(
      `SELECT json_agg(t ORDER BY t::text) AS content FROM "${name}" t`,
    );
    rows[name] = table.rows[0]?.content;
  }
  return rows;
}
