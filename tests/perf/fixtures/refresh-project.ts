import {
  LibraryItemSchema,
  LibrarySourceSchema,
  type LibraryItem,
  type LibrarySource,
} from "@research-video/contracts";
import {
  buildLargeProject,
  now,
  projectId,
  type LargeProject,
} from "./large-project.ts";

// Separate from #481: both lists cross the 100-record snapshot page boundary.
export const REFRESH_SOURCE_COUNT = 300;
export const REFRESH_QUOTE_COUNT = 300;
export const REFRESH_FIXTURE_SEED = 491;
export const REFRESH_FIXTURE_VERSION = 1;
export const REFRESH_FILTER = "refreshmatch";
export const collaboratorId = "019fbd01-1c70-72ea-8dbc-000000090001";
export const collaboratorName = "Perf Fixture Collaborator";
export const arrivingSourceId = "019fbd01-1c70-72ea-8dbc-000000090002";
export const arrivingQuoteId = "019fbd01-1c70-72ea-8dbc-000000090003";
export const arrivalTime = "2026-11-25T12:00:04.000Z";

function quoteCounts(quotes: readonly LibraryItem[]) {
  const counts = new Map<string, number>();
  for (const quote of quotes)
    counts.set(quote.sourceId, (counts.get(quote.sourceId) ?? 0) + 1);
  return counts;
}

export function buildRefreshProject(): LargeProject {
  const large = buildLargeProject(REFRESH_FIXTURE_SEED);
  const sources = large.sources.slice(0, REFRESH_SOURCE_COUNT);
  const offline = sources.filter((source) => source.kind === "offline");
  const quotes = large.quotes.slice(0, REFRESH_QUOTE_COUNT).map((quote, i) =>
    LibraryItemSchema.parse({
      ...quote,
      sourceId: offline[i % offline.length]!.id,
      content: {
        ...quote.content,
        text: `Synthetic quote ${i}${i % 2 === 0 ? " " + REFRESH_FILTER : ""}`,
      },
      // Stable ties across all snapshot pages at the baseline.
      createdAt: now,
      updatedAt: now,
    }),
  );
  return {
    sources,
    quotes,
    quoteCounts: quoteCounts(quotes),
    published: large.published,
  };
}

// SQL default source order is ID; displayed recent order is timestamp DESC,
// then ID. Items always use created_at DESC, ID. Return new arrays so changing
// the fixture out of band cannot mutate a previously returned response.
export function refreshSourceOrder(
  sources: readonly LibrarySource[],
  recent: boolean,
) {
  return [...sources].sort(
    (a, b) =>
      (recent ? (b.addedAt ?? "").localeCompare(a.addedAt ?? "") : 0) ||
      a.id.localeCompare(b.id),
  );
}

export function refreshItemOrder(items: readonly LibraryItem[]) {
  return [...items].sort(
    (a, b) =>
      b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id),
  );
}

export function addRefreshSource(fixture: LargeProject): LargeProject {
  if (fixture.sources.some((source) => source.id === arrivingSourceId))
    throw new Error("Collaborator source already added");
  const source = LibrarySourceSchema.parse({
    id: arrivingSourceId,
    projectId,
    kind: "offline",
    version: 1,
    bibliography: {
      title: { value: "Collaborator arrival", state: "confirmed" },
    },
    details: {},
    addedBy: collaboratorId,
    addedAt: arrivalTime,
  });
  return {
    ...fixture,
    sources: refreshSourceOrder([...fixture.sources, source], false),
  };
}

export function addRefreshQuote(fixture: LargeProject): LargeProject {
  if (fixture.quotes.some((quote) => quote.id === arrivingQuoteId))
    throw new Error("Collaborator quote already added");
  const source = fixture.sources.find((source) => source.kind === "offline");
  if (!source) throw new Error("Missing offline quote source");
  const quote = LibraryItemSchema.parse({
    id: arrivingQuoteId,
    projectId,
    sourceId: source.id,
    kind: "quote",
    content: { text: "Collaborator quote " + REFRESH_FILTER },
    notes: "",
    topics: ["Evidence"],
    createdBy: collaboratorId,
    version: 1,
    createdAt: arrivalTime,
    updatedAt: arrivalTime,
  });
  const quotes = refreshItemOrder([...fixture.quotes, quote]);
  return { ...fixture, quotes, quoteCounts: quoteCounts(quotes) };
}

export function editRefreshQuote(
  fixture: LargeProject,
  id: string,
): LargeProject {
  if (
    !fixture.quotes.some((quote) => quote.id === id && quote.kind === "quote")
  )
    throw new Error("Missing quote to edit");
  const quotes = fixture.quotes.map((quote) =>
    quote.id === id
      ? LibraryItemSchema.parse({
          ...quote,
          notes: "Collaborator edit",
          version: quote.version + 1,
          updatedAt: arrivalTime,
        })
      : quote,
  );
  return { ...fixture, quotes };
}
