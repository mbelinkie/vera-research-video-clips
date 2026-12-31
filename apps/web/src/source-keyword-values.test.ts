import { describe, expect, it, vi } from "vitest";
import { SourceKeywordHitsQuerySchema } from "@research-video/contracts";
import { ResearchScopeError } from "./research-library-data.ts";
import { readSourceKeywordHits } from "./source-keyword-read.ts";
import {
  newestSources,
  nextSourceSort,
  rowKeywordParts,
  sortSourceKeywords,
  sourceKeywordCountLine,
  toggleSourceKeyword,
} from "./source-keyword-values.ts";
import {
  keywordCatalogFixture,
  keywordFixture,
  keywordId,
  keywordProject,
} from "./test-support/keyword-fixtures.ts";
import { visibleKeywordFixture } from "./test-support/source-keyword-fixtures.ts";

const catalog = keywordCatalogFixture([
  keywordFixture(11, "Council", true, 2),
  keywordFixture(10, "Canopy", true, 7),
  keywordFixture(12, "Zero"),
]);
const query = SourceKeywordHitsQuerySchema.parse({ limit: 1 });
const page = visibleKeywordFixture(catalog, query);

describe("Sources keyword projection UI", () => {
  it("orders chips and row parts by current counts, composes OR and reverses each sort", () => {
    expect(sortSourceKeywords(page.totals).map((t) => t.label)).toEqual([
      "Canopy",
      "Council",
      "Zero",
    ]);
    expect(
      rowKeywordParts(page.rows[0]!.hits, page.totals).map((t) => t.label),
    ).toEqual(["Canopy", "Council"]);
    const ids = toggleSourceKeyword(
      toggleSourceKeyword([], keywordId(11)),
      keywordId(10),
    );
    expect(ids).toEqual([keywordId(10), keywordId(11)]);
    expect(toggleSourceKeyword(ids, keywordId(11))).toEqual([keywordId(10)]);
    expect(
      sourceKeywordCountLine(
        { ...page, query: { ...query, selectedKeywordIds: ids } },
        0,
      ),
    ).toBe("1 of 1 sources mention Canopy or Council");
    expect(nextSourceSort(newestSources, "date")).toEqual({
      sort: "date",
      direction: "asc",
    });
    expect(nextSourceSort(newestSources, "title")).toEqual({
      sort: "title",
      direction: "asc",
    });
    expect(
      nextSourceSort({ sort: "title", direction: "asc" }, "title"),
    ).toEqual({ sort: "title", direction: "desc" });
    expect(nextSourceSort(newestSources, "hits")).toEqual({
      sort: "hits",
      direction: "desc",
    });
  });
  it("sends scoped POST and refuses foreign, stale query, malformed and canceled responses", async () => {
    const controller = new AbortController();
    const request = vi.fn(async () => Response.json(page));
    expect(
      await readSourceKeywordHits(
        request,
        keywordProject,
        query,
        controller.signal,
      ),
    ).toEqual(page);
    expect(request).toHaveBeenCalledWith(
      `/api/projects/${keywordProject}/sources/keyword-hits`,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify(query),
        signal: controller.signal,
      }),
      undefined,
    );
    await expect(
      readSourceKeywordHits(
        async () => Response.json(page),
        keywordId(99),
        query,
        controller.signal,
      ),
    ).rejects.toBeInstanceOf(ResearchScopeError);
    await expect(
      readSourceKeywordHits(
        async () => Response.json(page),
        keywordProject,
        { ...query, sort: "hits" },
        controller.signal,
      ),
    ).rejects.toBeInstanceOf(ResearchScopeError);
    await expect(
      readSourceKeywordHits(
        async () =>
          Response.json({
            ...page,
            rows: [
              {
                ...page.rows[0],
                source: { ...page.rows[0]!.source, projectId: keywordId(99) },
              },
            ],
          }),
        keywordProject,
        query,
        controller.signal,
      ),
    ).rejects.toBeInstanceOf(ResearchScopeError);
    await expect(
      readSourceKeywordHits(
        async () => {
          controller.abort();
          return Response.json(page);
        },
        keywordProject,
        query,
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});
