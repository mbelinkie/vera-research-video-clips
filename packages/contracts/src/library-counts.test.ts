import { describe, expect, it } from "vitest";

import {
  CreateSourceRequestSchema,
  LibrarySourceSchema,
  SourceCountsSchema,
  SourceListQuerySchema,
  SourceLoggedCountsSchema,
  UpdateSourceRequestSchema,
} from "./index.ts";

const source = {
  id: "00000000-0000-4000-8000-000000000001",
  projectId: "00000000-0000-4000-8000-000000000002",
  kind: "offline",
  bibliography: {},
  details: {},
  version: 1,
};

describe("Sources count contracts", () => {
  it("keeps the ordered counts optional on reads and off write contracts", () => {
    const counts = [
      { kind: "quote", count: 3 },
      { kind: "clip", count: 1 },
    ];
    expect(LibrarySourceSchema.parse(source)).not.toHaveProperty(
      "loggedCounts",
    );
    expect(
      LibrarySourceSchema.parse({ ...source, loggedCounts: [] }),
    ).toMatchObject({ loggedCounts: [] });
    expect(
      LibrarySourceSchema.parse({ ...source, loggedCounts: counts }),
    ).toMatchObject({ loggedCounts: counts });
    expect(
      CreateSourceRequestSchema.safeParse({
        kind: "offline",
        loggedCounts: counts,
      }).success,
    ).toBe(false);
    expect(
      UpdateSourceRequestSchema.safeParse({
        expectedVersion: 1,
        loggedCounts: counts,
      }).success,
    ).toBe(false);
    expect(
      SourceListQuerySchema.parse({ includeLoggedCounts: "true" })
        .includeLoggedCounts,
    ).toBe("true");
    expect(SourceListQuerySchema.parse({})).not.toHaveProperty(
      "includeLoggedCounts",
    );
    for (const value of ["false", "1", true, ["true"]]) {
      expect(
        SourceListQuerySchema.safeParse({ includeLoggedCounts: value }).success,
      ).toBe(false);
    }
  });

  it("rejects duplicate kinds, unknown keys and nonpositive or noninteger counts", () => {
    for (const invalid of [
      [
        { kind: "quote", count: 1 },
        { kind: "quote", count: 2 },
      ],
      [{ kind: "unknown", count: 1 }],
      [{ kind: "clip", count: 0 }],
      [{ kind: "clip", count: -1 }],
      [{ kind: "clip", count: 1.5 }],
      [{ kind: "clip", count: "1" }],
      [{ kind: "clip", count: 1, extra: true }],
      null,
    ]) {
      expect(SourceLoggedCountsSchema.safeParse(invalid).success).toBe(false);
      expect(
        LibrarySourceSchema.safeParse({ ...source, loggedCounts: invalid })
          .success,
      ).toBe(false);
    }
  });

  it("accepts exact nonnegative project totals, including zero and values above a page", () => {
    expect(SourceCountsSchema.parse({ visible: 104, hidden: 103 })).toEqual({
      visible: 104,
      hidden: 103,
    });
    expect(SourceCountsSchema.parse({ visible: 0, hidden: 0 })).toEqual({
      visible: 0,
      hidden: 0,
    });
    for (const invalid of [
      { visible: -1, hidden: 0 },
      { visible: 1, hidden: 0.5 },
      { visible: 1 },
      { visible: "1", hidden: 0 },
      { visible: 1, hidden: 0, extra: true },
    ])
      expect(SourceCountsSchema.safeParse(invalid).success).toBe(false);
  });
});

it("accepts an optional Library update cutoff without changing older queries", async () => {
  const { ItemListQuerySchema, ItemSnapshotQuerySchema } =
    await import("./library.ts");
  const updatedSince = "2026-12-18T12:00:00.000Z";
  expect(ItemListQuerySchema.parse({ updatedSince }).updatedSince).toBe(
    updatedSince,
  );
  expect(ItemSnapshotQuerySchema.parse({ updatedSince }).updatedSince).toBe(
    updatedSince,
  );
  expect(ItemListQuerySchema.parse({})).not.toHaveProperty("updatedSince");
  expect(
    ItemListQuerySchema.safeParse({ updatedSince: "yesterday" }).success,
  ).toBe(false);
});
