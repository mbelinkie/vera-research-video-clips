import type {
  SourceKeywordHitsPage,
  SourceKeywordHitsQuery,
} from "@research-video/contracts";

export type KeywordTotal = SourceKeywordHitsPage["totals"][number];
export type SourceKeywordSort = Pick<
  SourceKeywordHitsQuery,
  "sort" | "direction"
>;
export const newestSources: SourceKeywordSort = {
  sort: "date",
  direction: "desc",
};

export function sortSourceKeywords(totals: readonly KeywordTotal[]) {
  return [...totals].sort(
    (a, b) =>
      b.occurrenceCount - a.occurrenceCount ||
      a.label.localeCompare(b.label) ||
      a.keywordId.localeCompare(b.keywordId),
  );
}

export function nextSourceSort(
  current: SourceKeywordSort,
  sort: SourceKeywordSort["sort"],
): SourceKeywordSort {
  return {
    sort,
    direction:
      current.sort === sort
        ? current.direction === "asc"
          ? "desc"
          : "asc"
        : sort === "title"
          ? "asc"
          : "desc",
  };
}

export function toggleSourceKeyword(ids: readonly string[], id: string) {
  return ids.includes(id)
    ? ids.filter((value) => value !== id)
    : [...ids, id].sort();
}

export function sourceKeywordCountLine(
  page: SourceKeywordHitsPage,
  hiddenCount: number,
) {
  const selected = page.query.selectedKeywordIds;
  if (!selected.length) return undefined;
  const names = selected
    .map((id) => page.totals.find((total) => total.keywordId === id)?.label)
    .filter(Boolean);
  const total =
    page.query.hidden === "only" ? hiddenCount : page.visibleSourceCount;
  return `${page.matchedSourceCount} of ${total} ${page.query.hidden === "only" ? "hidden " : ""}sources mention ${names.join(" or ")}`;
}

export function rowKeywordParts(
  row: SourceKeywordHitsPage["rows"][number]["hits"],
  totals: readonly KeywordTotal[],
) {
  const names = new Map(totals.map((entry) => [entry.keywordId, entry.label]));
  return [...row.counts]
    .sort(
      (a, b) =>
        b.occurrenceCount - a.occurrenceCount ||
        (names.get(a.keywordId) ?? "").localeCompare(
          names.get(b.keywordId) ?? "",
        ) ||
        a.keywordId.localeCompare(b.keywordId),
    )
    .map((entry) => ({ ...entry, label: names.get(entry.keywordId) ?? "" }));
}
