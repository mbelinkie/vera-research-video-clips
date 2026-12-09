import type { LibraryItem, LibrarySource } from "@research-video/contracts";
import type { SqlDatabase } from "@research-video/db-cloud";
import { z } from "zod";
import {
  listLibraryItems,
  listLibrarySources,
} from "../../packages/catalog/src/library-queries.ts";
import { assertLibraryBindings } from "./project-export-csv.ts";

type ReadSession = Pick<SqlDatabase, "query">;

export function projectExportId(value: string): string {
  if (!z.uuid().safeParse(value).success)
    throw new Error("Select a valid project UUID");
  return value.toLowerCase();
}

function snapshotCount(value: unknown): number {
  if (typeof value !== "string" || !/^\d+$/u.test(value)) {
    throw new Error("Invalid Library snapshot count");
  }
  const count = Number(value);
  if (!Number.isSafeInteger(count))
    throw new Error("Invalid Library snapshot count");
  return count;
}

// Caller must supply one leased REPEATABLE READ READ ONLY transaction, not
// a pool or a session that can change connections between pages.
export async function readProjectLibrary(
  db: ReadSession,
  selectedProjectId: string,
) {
  const projectId = projectExportId(selectedProjectId);
  const {
    rows: [project],
  } = await db.query<{ id: string; name: string }>(
    "SELECT id, name FROM projects WHERE id = $1",
    [projectId],
  );
  if (!project || project.id !== projectId)
    throw new Error("Export project not found");

  const {
    rows: [expected],
  } = await db.query(
    `SELECT count(*)::text AS total,
      count(*) FILTER (WHERE kind = 'clip')::text AS clip,
      count(*) FILTER (WHERE kind = 'quote')::text AS quote,
      count(*) FILTER (WHERE kind = 'still')::text AS still,
      count(*) FILTER (WHERE kind = 'audio')::text AS audio,
      (SELECT count(*)::text FROM project_library_sources WHERE project_id = $1) AS sources
    FROM project_library_items WHERE project_id = $1`,
    [projectId],
  );
  const expectedCounts = {
    total: snapshotCount(expected?.total),
    clip: snapshotCount(expected?.clip),
    quote: snapshotCount(expected?.quote),
    still: snapshotCount(expected?.still),
    audio: snapshotCount(expected?.audio),
    sources: snapshotCount(expected?.sources),
  };
  const sources: LibrarySource[] = [];
  const items: LibraryItem[] = [];
  const limit = 100;
  for (let offset = 0; ; offset += limit) {
    const page = await listLibrarySources(db, projectId, { limit, offset });
    sources.push(...page);
    if (sources.length > expectedCounts.sources)
      throw new Error("Library export snapshot count mismatch");
    if (page.length < limit) break;
  }
  for (let offset = 0; ; offset += limit) {
    const page = await listLibraryItems(db, projectId, { limit, offset });
    items.push(...page);
    if (items.length > expectedCounts.total)
      throw new Error("Library export snapshot count mismatch");
    if (page.length < limit) break;
  }
  const counts = {
    ...assertLibraryBindings(projectId, sources, items),
    sources: sources.length,
  };
  for (const key of Object.keys(counts) as (keyof typeof counts)[]) {
    if (counts[key] !== expectedCounts[key])
      throw new Error("Library export snapshot count mismatch");
  }
  return { project, sources, items, counts };
}
