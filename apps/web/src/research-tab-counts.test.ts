import { describe, expect, it } from "vitest";

import { countPages, researchTabCounts } from "./research-tab-counts.ts";

describe("countPages (Sources | Library counts, RS-DF-10)", () => {
  it("counts every row, a page of 100 at a time", async () => {
    const offsets: number[] = [];
    const total = await countPages(async (offset) => {
      offsets.push(offset);
      return Math.max(0, Math.min(100, 230 - offset));
    });
    expect(total).toBe(230);
    expect(offsets).toEqual([0, 100, 200]);
  });

  it("reads one more page when the last one is exactly full", async () => {
    const total = await countPages(async (offset) => (offset < 200 ? 100 : 0));
    expect(total).toBe(200);
  });

  it("is zero for an empty project", async () => {
    expect(await countPages(async () => 0)).toBe(0);
  });
});

describe("researchTabCounts", () => {
  it("reads exact totals from two server counts, never an item list", async () => {
    const paths: string[] = [];
    const request = async (path: string) => {
      paths.push(path);
      return Response.json(
        path.endsWith("/source-counts")
          ? { visible: 104, hidden: 103 }
          : { total: 203 },
      );
    };
    expect(
      await researchTabCounts(
        request,
        "019fbd01-1c70-72ea-8dbc-000000000001",
        new AbortController().signal,
      ),
    ).toEqual({ sources: 104, library: 203 });
    expect(paths.sort()).toEqual([
      "/api/projects/019fbd01-1c70-72ea-8dbc-000000000001/item-count?includePages=true",
      "/api/projects/019fbd01-1c70-72ea-8dbc-000000000001/source-counts",
    ]);
  });
});
