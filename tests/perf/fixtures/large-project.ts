import {
  LibrarySourceSchema,
  LibraryItemSchema,
  PublishedEnglishTranscriptSchema,
  SourceListQuerySchema,
  LibraryEntryQuerySchema,
  type LibrarySource,
} from "@research-video/contracts";

export const SOURCE_COUNT = 2_000;
export const QUOTE_COUNT = 300;
export const WORD_COUNT = 30_000;
export const DURATION_MS = 10_800_000;
export const FIXTURE_SEED = 450;
export const FIXTURE_VERSION = 1;
export const now = "2026-11-25T12:00:00.000Z";
const id = (n: number) =>
  `019fbd01-1c70-72ea-8dbc-${n.toString().padStart(12, "0")}`;
export const projectId = id(1);
export const userId = id(2);
export const videoId = id(3);
export const providerMediaId = "M7lc1UVf-VE";
export const videoTitle = "Perf three hour transcript";
export const filterTerm = "latefixture";
export const firstWord = "firstfixtureword";
export const lastWord = "lastfixtureword";
export const findWord = "distantfixturehit";
export const findOrdinals = [100, 15_000, 29_900] as const;
const confirmed = (value: string) => ({ value, state: "confirmed" as const });

function seeded(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}

export function buildLargeProject(seed = FIXTURE_SEED, namespace = 0) {
  // Keep the original benchmark IDs unchanged; alternate projects share only the user.
  const fixtureId = (n: number) => id(n + namespace);
  const projectId = fixtureId(1);
  const videoId = fixtureId(3);
  const random = seeded(seed);
  const kinds = [
    "web_page",
    "offline",
    "image",
    "audio",
    "local_video",
    "pdf",
  ] as const;
  const sources: LibrarySource[] = [
    LibrarySourceSchema.parse({
      id: videoId,
      projectId,
      kind: "youtube",
      version: 1,
      bibliography: { title: confirmed(videoTitle) },
      sourceIdentity: {
        schemaVersion: 1,
        provider: "youtube",
        providerMediaId,
        canonicalUrl: `https://www.youtube.com/watch?v=${providerMediaId}`,
      },
      details: {},
      addedAt: now,
      addedBy: userId,
    }),
    ...Array.from({ length: SOURCE_COUNT - 1 }, (_, i) => {
      const kind = kinds[i % kinds.length]!;
      const suffix = i >= 1970 ? ` ${filterTerm}` : "";
      return LibrarySourceSchema.parse({
        id: fixtureId(100 + i),
        projectId,
        kind,
        version: 1,
        bibliography: {
          title: confirmed(`Perf ${kind} ${i} ${random() % 10000}${suffix}`),
          ...(kind === "web_page"
            ? { url: confirmed(`https://example.invalid/article-${i}`) }
            : {}),
        },
        details:
          kind === "web_page"
            ? {
                extraction: {
                  status: "ready",
                  text: `Synthetic article ${i}.`,
                },
              }
            : {},
        addedAt: now,
        addedBy: userId,
      });
    }),
  ];
  const quoteSources = sources.filter((s) => s.kind === "offline");
  const quotes = Array.from({ length: QUOTE_COUNT }, (_, i) =>
    LibraryItemSchema.parse({
      kind: "quote",
      id: fixtureId(3000 + i),
      projectId,
      sourceId: quoteSources[i % quoteSources.length]!.id,
      content: {
        text: `Synthetic quote ${i} with context ${random() % 10000}.`,
      },
      notes: "",
      topics: ["Evidence"],
      createdBy: userId,
      version: 1,
      createdAt: now,
      updatedAt: now,
    }),
  );
  const trackId = fixtureId(4001);
  const vocab = [
    "canopy",
    "council",
    "river",
    "archive",
    "evidence",
    "record",
    "street",
    "survey",
  ];
  const words = Array.from({ length: WORD_COUNT }, (_, i) =>
    i === 0
      ? firstWord
      : i === WORD_COUNT - 1
        ? lastWord
        : (findOrdinals as readonly number[]).includes(i)
          ? findWord
          : vocab[(random() >>> 16) % vocab.length]!,
  );
  const wordMs = DURATION_MS / WORD_COUNT;
  const segments = Array.from({ length: WORD_COUNT / 10 }, (_, i) => ({
    id: fixtureId(5000 + i),
    trackId,
    ordinal: i,
    startMs: i * 10 * wordMs,
    endMs: (i + 1) * 10 * wordMs,
    text: words.slice(i * 10, (i + 1) * 10).join(" "),
  }));
  const tokens = words.map((text, i) => ({
    id: fixtureId(10000 + i),
    segmentId: segments[Math.floor(i / 10)]!.id,
    ordinal: i,
    text,
    startMs: i * wordMs,
    endMs: (i + 1) * wordMs,
  }));
  const published = PublishedEnglishTranscriptSchema.parse({
    transcriptVersionId: fixtureId(4000),
    transcript: {
      track: {
        id: trackId,
        videoId: providerMediaId,
        language: "en",
        kind: "english",
        source: "youtube-manual",
        provider: "fixture",
        timingPrecision: "word",
        schemaVersion: 1,
        contentSha256: "0".repeat(64),
        version: 1,
      },
      segments,
      tokens,
    },
  });
  const quoteCounts = new Map<string, number>();
  for (const quote of quotes)
    quoteCounts.set(quote.sourceId, (quoteCounts.get(quote.sourceId) ?? 0) + 1);
  return { sources, quotes, published, quoteCounts };
}
export type LargeProject = ReturnType<typeof buildLargeProject>;

// Input order is recent order for same-timestamp fixture (id order); keep
// title sequence explicit and stable. Filter before slicing, not after.
function uniqueQuery(query: URLSearchParams) {
  const params = Object.fromEntries(query);
  if (Object.keys(params).length !== query.size)
    throw new Error("Duplicate fixture query parameter");
  return params;
}

export function sourcePage(fixture: LargeProject, query: URLSearchParams) {
  const {
    q,
    offset,
    limit,
    kind,
    topic,
    hidden,
    keywordId,
    includeLoggedCounts,
    ids,
  } = SourceListQuerySchema.parse(uniqueQuery(query));
  return fixture.sources
    .filter(
      (s) =>
        (!ids || ids.includes(s.id)) &&
        hidden !== "only" &&
        !keywordId &&
        (!kind || kind === s.kind) &&
        (!topic || (topic === "Evidence" && fixture.quoteCounts.has(s.id))) &&
        (s.bibliography.title?.value ?? "")
          .toLowerCase()
          .includes(q?.toLowerCase() ?? ""),
    )
    .slice(offset, offset + limit)
    .map((s) => {
      if (includeLoggedCounts !== "true") return s;
      const count = fixture.quoteCounts.get(s.id) ?? 0;
      return {
        ...s,
        loggedCounts: count ? [{ kind: "quote" as const, count }] : [],
      };
    });
}

export function itemPage(fixture: LargeProject, query: URLSearchParams) {
  const { offset, limit, ...filter } = LibraryEntryQuerySchema.parse(
    uniqueQuery(query),
  );
  return matchingItems(fixture, filter).slice(offset, offset + limit);
}

export function matchingItems(
  fixture: LargeProject,
  filter: Omit<
    ReturnType<typeof LibraryEntryQuerySchema.parse>,
    "offset" | "limit"
  >,
) {
  const { q, kind, topic, hidden, sourceId, logger } = filter;
  return fixture.quotes.filter(
    (item) =>
      hidden !== "only" &&
      (!kind || kind === item.kind) &&
      (!sourceId || sourceId === item.sourceId) &&
      (!logger || logger === item.createdBy) &&
      (!topic || item.topics.includes(topic)) &&
      (!q ||
        JSON.stringify(item.content).toLowerCase().includes(q.toLowerCase())),
  );
}
