import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  SourceKeywordHitsPageSchema,
  SourceKeywordHitsQuerySchema,
  SourceKeywordHitsSchema,
  SourceListQuerySchema,
} from "./library.ts";

describe("#1046 source keyword hit contracts", () => {
  it("keeps the legacy request strict and bounds the new OR selection", () => {
    const keywordId = randomUUID();
    expect(SourceListQuerySchema.parse({ keywordId })).toMatchObject({
      keywordId,
    });
    expect(
      SourceListQuerySchema.safeParse({ selectedKeywordIds: [keywordId] })
        .success,
    ).toBe(false);
    expect(SourceKeywordHitsQuerySchema.parse({})).toEqual({
      hidden: "exclude",
      selectedKeywordIds: [],
      sort: "date",
      direction: "desc",
      limit: 50,
      offset: 0,
    });
    expect(
      SourceKeywordHitsQuerySchema.safeParse({
        selectedKeywordIds: [keywordId, keywordId.toUpperCase()],
      }).success,
    ).toBe(false);
    expect(
      SourceKeywordHitsQuerySchema.safeParse({
        selectedKeywordIds: Array.from({ length: 201 }, () => randomUUID()),
      }).success,
    ).toBe(false);
    expect(SourceKeywordHitsQuerySchema.safeParse({ keywordId }).success).toBe(
      false,
    );
  });

  it("distinguishes searched zero from unknown and rejects non-sparse or inconsistent counts", () => {
    const keywordId = randomUUID();
    const identity = {
      kind: "video",
      transcriptVersionId: randomUUID(),
      scanId: randomUUID(),
    };
    const complete = { state: "complete", total: 0, counts: [], identity };
    expect(SourceKeywordHitsSchema.safeParse(complete).success).toBe(true);
    expect(
      SourceKeywordHitsSchema.safeParse({
        state: "pending",
        total: null,
        counts: [],
        identity: null,
      }).success,
    ).toBe(true);
    expect(
      SourceKeywordHitsSchema.safeParse({ ...complete, state: "pending" })
        .success,
    ).toBe(false);
    expect(
      SourceKeywordHitsSchema.safeParse({
        ...complete,
        counts: [{ keywordId, occurrenceCount: 0 }],
      }).success,
    ).toBe(false);
    expect(
      SourceKeywordHitsSchema.safeParse({
        ...complete,
        total: 2,
        counts: [{ keywordId, occurrenceCount: 1 }],
      }).success,
    ).toBe(false);
    expect(
      SourceKeywordHitsSchema.safeParse({
        ...complete,
        total: 2,
        counts: [
          { keywordId, occurrenceCount: 1 },
          { keywordId, occurrenceCount: 1 },
        ],
      }).success,
    ).toBe(false);
    expect(
      SourceKeywordHitsSchema.safeParse({
        ...complete,
        identity: { ...identity, objectUrl: "https://example.test/private" },
      }).success,
    ).toBe(false);
  });

  it("rejects a foreign project row, disabled count, false matched count and incomplete selected hit", () => {
    const projectId = randomUUID(),
      keywordId = randomUUID();
    const query = SourceKeywordHitsQuerySchema.parse({
      selectedKeywordIds: [keywordId],
    });
    const source = {
      id: randomUUID(),
      projectId,
      kind: "youtube",
      bibliography: {},
      details: {},
      version: 1,
      hidden: false,
    };
    const hits = {
      state: "complete",
      total: 1,
      counts: [{ keywordId, occurrenceCount: 1 }],
      identity: {
        kind: "video",
        transcriptVersionId: randomUUID(),
        scanId: randomUUID(),
      },
    };
    const page = {
      projectId,
      keywordSetVersion: 1,
      query,
      revision: "a".repeat(64),
      visibleSourceCount: 1,
      visiblePendingSourceCount: 0,
      visibleErrorSourceCount: 0,
      matchedSourceCount: 1,
      totals: [
        { keywordId, label: "Canopy", occurrenceCount: 1, sourceCount: 1 },
      ],
      rows: [{ source, hits }],
    };
    expect(SourceKeywordHitsPageSchema.safeParse(page).success).toBe(true);
    expect(
      SourceKeywordHitsPageSchema.safeParse({
        ...page,
        rows: [{ source: { ...source, kind: "offline" }, hits }],
      }).success,
    ).toBe(false);
    expect(
      SourceKeywordHitsPageSchema.safeParse({
        ...page,
        rows: [{ source: { ...source, projectId: randomUUID() }, hits }],
      }).success,
    ).toBe(false);
    expect(
      SourceKeywordHitsPageSchema.safeParse({ ...page, totals: [] }).success,
    ).toBe(false);
    expect(
      SourceKeywordHitsPageSchema.safeParse({ ...page, matchedSourceCount: 0 })
        .success,
    ).toBe(false);
    expect(
      SourceKeywordHitsPageSchema.safeParse({
        ...page,
        rows: [
          {
            source,
            hits: { state: "pending", total: null, counts: [], identity: null },
          },
        ],
      }).success,
    ).toBe(false);
  });
});
