import { LibrarySourceSchema } from "@research-video/contracts";
import { buildLargeProject, type LargeProject } from "./large-project.ts";

export const KEYWORD_SOURCE_COUNT = 500;
export const keywordLabels = Array.from(
  { length: 50 },
  (_, index) => `fixturekeyword${String(index).padStart(2, "0")}`,
);
export const keywordSearch = "latekeywordfixture";

// A mixed catalog with real synthetic article text, not fabricated counts.
// No retained PDF/audio/transcript scan is presumed to exist in the read model.
export function buildKeywordProject(): LargeProject {
  const original = buildLargeProject();
  let article = 0;
  const sources = original.sources
    .slice(0, KEYWORD_SOURCE_COUNT)
    .map((source, index) => {
      if (source.kind !== "web_page") return source;
      const number = article++;
      const label = keywordLabels[number % 50]!;
      const common = number % 3 === 0 ? keywordLabels[0]! : "";
      const title =
        index >= 470
          ? source.bibliography.title!.value + " " + keywordSearch
          : source.bibliography.title!.value;
      return LibrarySourceSchema.parse({
        ...source,
        bibliography: {
          ...source.bibliography,
          title: { ...source.bibliography.title!, value: title },
        },
        details: {
          ...source.details,
          extraction: {
            status: "ready",
            text: [label, label, common].join(" "),
          },
        },
      });
    });
  const ids = new Set(sources.map((source) => source.id));
  const quotes = original.quotes.filter((quote) => ids.has(quote.sourceId));
  const quoteCounts = new Map(
    [...original.quoteCounts].filter(([id]) => ids.has(id)),
  );
  return { ...original, sources, quotes, quoteCounts };
}
