import { describe, expect, it } from "vitest";
import {
  LibraryItemSchema,
  LibrarySourceSchema,
} from "@research-video/contracts";
import { itemPage, projectId } from "./large-project.ts";
import {
  addRefreshQuote,
  addRefreshSource,
  arrivingQuoteId,
  arrivingSourceId,
  buildRefreshProject,
  collaboratorId,
  editRefreshQuote,
  REFRESH_FILTER,
  refreshItemOrder,
  refreshSourceOrder,
} from "./refresh-project.ts";

describe("separate synthetic refresh project", () => {
  it("is deterministic, valid, and spans multiple pages without orphan items", () => {
    const fixture = buildRefreshProject();
    expect(fixture).toEqual(buildRefreshProject());
    expect(LibrarySourceSchema.array().parse(fixture.sources)).toHaveLength(
      300,
    );
    expect(LibraryItemSchema.array().parse(fixture.quotes)).toHaveLength(300);
    const ids = new Set(fixture.sources.map((source) => source.id));
    expect(ids.size).toBe(300);
    expect(new Set(fixture.quotes.map((quote) => quote.id)).size).toBe(300);
    expect(
      fixture.sources.every((source) => source.projectId === projectId),
    ).toBe(true);
    expect(
      fixture.quotes.every(
        (quote) => quote.projectId === projectId && ids.has(quote.sourceId),
      ),
    ).toBe(true);
    for (const source of fixture.sources)
      expect(fixture.quoteCounts.get(source.id) ?? 0).toBe(
        fixture.quotes.filter((quote) => quote.sourceId === source.id).length,
      );
    expect(
      itemPage(
        fixture,
        new URLSearchParams({ q: REFRESH_FILTER, limit: "100" }),
      ),
    ).toHaveLength(100);
    expect(
      itemPage(
        fixture,
        new URLSearchParams({ q: REFRESH_FILTER, limit: "100", offset: "100" }),
      ),
    ).toHaveLength(50);
  });

  it("adds exactly one collaborator record to each list with correct order and counts", () => {
    const baseline = buildRefreshProject();
    const sourceChanged = addRefreshSource(baseline);
    const itemChanged = addRefreshQuote(baseline);
    expect(baseline.sources).toHaveLength(300);
    expect(baseline.quotes).toHaveLength(300);
    expect(sourceChanged.sources).toHaveLength(301);
    expect(refreshSourceOrder(sourceChanged.sources, true)[0]).toMatchObject({
      id: arrivingSourceId,
      addedBy: collaboratorId,
    });
    expect(refreshSourceOrder(sourceChanged.sources, false).at(-1)?.id).toBe(
      arrivingSourceId,
    );
    expect(itemChanged.quotes).toHaveLength(301);
    const arrival = refreshItemOrder(itemChanged.quotes)[0]!;
    expect(arrival).toMatchObject({
      id: arrivingQuoteId,
      createdBy: collaboratorId,
    });
    expect(itemChanged.quoteCounts.get(arrival.sourceId)).toBe(
      (baseline.quoteCounts.get(arrival.sourceId) ?? 0) + 1,
    );
    expect(() => addRefreshQuote(itemChanged)).toThrow();
    expect(() => addRefreshSource(sourceChanged)).toThrow();
  });

  it("edits one existing record without changing identity or chronological order", () => {
    const baseline = buildRefreshProject();
    const quote = baseline.quotes[110]!;
    const changed = editRefreshQuote(baseline, quote.id);
    expect(changed.quotes[110]).toMatchObject({
      id: quote.id,
      createdBy: quote.createdBy,
      createdAt: quote.createdAt,
      version: quote.version + 1,
      notes: "Collaborator edit",
    });
    expect(
      changed.quotes.filter((q, i) => q !== baseline.quotes[i]),
    ).toHaveLength(1);
    expect(changed.quoteCounts).toEqual(baseline.quoteCounts);
    expect(() => editRefreshQuote(baseline, "unknown")).toThrow();
  });
});
