import { describe, expect, it } from "vitest";

import { countPages } from "./research-tab-counts.ts";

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
