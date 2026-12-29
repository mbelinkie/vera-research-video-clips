import {
  LibrarySourceSchema,
  SourceKeywordHitsPageSchema,
  SourceKeywordHitsQuerySchema,
  type ProjectKeywordCatalog,
  type SourceKeywordHitsPage,
  type SourceKeywordHitsQuery,
} from "@research-video/contracts";
import { keywordId } from "./keyword-fixtures.ts";

export function visibleKeywordFixture(
  catalog: ProjectKeywordCatalog,
  input: Partial<SourceKeywordHitsQuery> = {},
): SourceKeywordHitsPage {
  const query = SourceKeywordHitsQuerySchema.parse(input);
  const totals = catalog.keywords
    .filter((k) => k.enabled)
    .map((k) => ({
      keywordId: k.id,
      label: k.label,
      occurrenceCount: k.matchCount,
      sourceCount: k.sourceCount,
    }));
  const counts = totals
    .filter((t) => t.occurrenceCount > 0)
    .map((t) => ({
      keywordId: t.keywordId,
      occurrenceCount: t.occurrenceCount,
    }));
  const pending = catalog.counts.updating;
  const rows: SourceKeywordHitsPage["rows"] =
    counts.length || pending
      ? [
          {
            source: LibrarySourceSchema.parse({
              id: keywordId(901),
              projectId: catalog.projectId,
              version: 1,
              kind: "web_page",
              bibliography: {},
              details: {},
              hidden: false,
              loggedCounts: [],
            }),
            hits: counts.length
              ? {
                  state: "complete",
                  total: counts.reduce(
                    (sum, entry) => sum + entry.occurrenceCount,
                    0,
                  ),
                  counts,
                  identity: {
                    kind: "web_page",
                    contentKey: "a".repeat(64),
                    matcherVersion: 1,
                  },
                }
              : { state: "pending", total: null, counts: [], identity: null },
          },
        ]
      : [];
  return SourceKeywordHitsPageSchema.parse({
    projectId: catalog.projectId,
    query,
    keywordSetVersion: catalog.keywordSetVersion,
    revision: "a".repeat(64),
    totals,
    visibleSourceCount: rows.length,
    visiblePendingSourceCount: pending ? 1 : 0,
    visibleErrorSourceCount: 0,
    matchedSourceCount: rows.length,
    rows: rows.slice(query.offset, query.offset + query.limit),
  });
}
