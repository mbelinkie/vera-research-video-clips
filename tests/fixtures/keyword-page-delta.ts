import { createHash } from "node:crypto";
import {
  SourceKeywordHitsPageSchema,
  SourceKeywordHitsReadRequestSchema,
  type LibrarySource,
  type SourceKeywordHitsPage,
} from "@research-video/contracts";

/** Reading the Sources list with its keyword counts is a POST that saves
 * nothing: its query doesn't fit in an address. Tests that list what the app
 * saved leave it out. */
export const isKeywordRead = (url: string) =>
  /^\/(?:cloud-api\/)?api\/projects\/[^/]+\/sources\/keyword-(?:hits|first-hit)$/u.test(
    new URL(url, "http://fixture.invalid").pathname,
  );

/** That read's answer for a project with no keywords. */
export function sourcesWithoutKeywords(
  projectId: string,
  sources: readonly LibrarySource[],
  body: unknown,
) {
  const { known, ...query } = SourceKeywordHitsReadRequestSchema.parse(body);
  const words = query.q?.toLowerCase();
  const rows = sources.filter(
    (source) =>
      Boolean(source.hidden) === (query.hidden === "only") &&
      (!query.kind || source.kind === query.kind) &&
      (!words ||
        (source.bibliography.title?.value ?? "").toLowerCase().includes(words)),
  );
  const page = {
    projectId,
    query,
    keywordSetVersion: 1,
    visibleSourceCount: sources.filter((source) => !source.hidden).length,
    visiblePendingSourceCount: 0,
    visibleErrorSourceCount: 0,
    matchedSourceCount: rows.length,
    totals: [],
    rows: rows
      .slice(query.offset, query.offset + query.limit)
      .map((source) => ({
        source: {
          ...source,
          hidden: Boolean(source.hidden),
          loggedCounts: [],
        },
        hits: { state: "no_text", total: null, counts: [], identity: null },
      })),
  };
  return keywordPageDelta(
    SourceKeywordHitsPageSchema.parse({
      ...page,
      revision: createHash("sha256").update(JSON.stringify(page)).digest("hex"),
    }),
    known,
  );
}

export function keywordPageDelta(
  page: SourceKeywordHitsPage,
  known: string[] | undefined,
) {
  if (known === undefined) return page;
  return {
    ...page,
    rows: page.rows.map((row) => {
      const revision = createHash("sha256")
        .update(JSON.stringify(row))
        .digest("hex");
      return {
        id: row.source.id,
        revision,
        ...(known.includes(revision) ? {} : { row }),
      };
    }),
  };
}
