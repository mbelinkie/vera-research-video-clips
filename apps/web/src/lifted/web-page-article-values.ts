import type { LibraryItem, LibrarySource } from "@research-video/contracts";
import { createElement, type Ref } from "react";

import { findExactQuoteSpan } from "../quote-spans.ts";
import { liftedCode } from "./web-page-article-code.generated.ts";
import type { LiftedWebPageArticleProps } from "./web-page-article.generated.tsx";

export type WebPageQuote = Extract<LibraryItem, { kind: "quote" }>;
type QuoteLike = Pick<WebPageQuote, "id" | "content">;

export type ArticleRun = {
  start: number;
  end: number;
  text: string;
  quoteIds: readonly string[];
  active: boolean;
};

/** Partition the canonical extraction without ever normalizing its text. */
export function articleRuns(
  text: string,
  quotes: readonly QuoteLike[],
  activeId?: string,
): ArticleRun[] {
  if (!text.length) return [];
  const spans = new Map<string, { start: number; end: number }>();
  for (const quote of quotes) {
    const span = findExactQuoteSpan(text, quote.content);
    if (span) spans.set(quote.id, span);
  }
  const boundaries = new Set([0, text.length]);
  for (const span of spans.values()) {
    boundaries.add(span.start);
    boundaries.add(span.end);
  }
  const sorted = [...boundaries].sort((a, b) => a - b);
  return sorted.slice(0, -1).map((start, index) => {
    const end = sorted[index + 1]!;
    const quoteIds = [...spans]
      .filter(([, span]) => span.start <= start && span.end >= end)
      .map(([id]) => id);
    return {
      start,
      end,
      text: text.slice(start, end),
      quoteIds,
      active: activeId !== undefined && quoteIds.includes(activeId),
    };
  });
}

export function articleByline(source: LibrarySource): string {
  const b = source.bibliography;
  return [b.authors?.value?.join(", "), b.publication?.value, b.date?.value]
    .filter(Boolean)
    .join(" · ");
}

export function webPageTitle(source: LibrarySource): string {
  return (
    source.bibliography.title?.value ??
    source.bibliography.url?.value ??
    source.sourceIdentity?.canonicalUrl ??
    "Web page"
  );
}

/** Never project a quote from a different source or project. */
export function webPageQuotes(
  source: LibrarySource,
  quotes: readonly WebPageQuote[],
): WebPageQuote[] {
  return [
    ...new Map(
      quotes
        .filter(
          (quote) =>
            quote.sourceId === source.id &&
            quote.projectId === source.projectId,
        )
        .map((quote) => [quote.id, quote]),
    ).values(),
  ];
}

export type ArticleValuesData = {
  source: LibrarySource;
  quotes: readonly WebPageQuote[];
  selectedQuote?: WebPageQuote | undefined;
  userId?: string | undefined;
  articleRef?: Ref<HTMLParagraphElement> | undefined;
  activeMarkRef?: Ref<HTMLElement> | undefined;
};

/** The lifted reading region uses one native selectable paragraph; spans keep
 * UTF-16 offsets and whitespace exact, including overlapping saved quotes.
 * Inline figures are not catalog data: page captures belong to Pictures.
 */
export function webPageArticleValues(
  data: ArticleValuesData,
): LiftedWebPageArticleProps {
  const { source, selectedQuote, userId } = data;
  const extraction =
    source.kind === "web_page" && "extraction" in source.details
      ? source.details.extraction
      : undefined;
  const text = extraction?.status === "ready" ? extraction.text : "";
  const quotes = webPageQuotes(source, [
    ...data.quotes,
    ...(selectedQuote ? [selectedQuote] : []),
  ]);
  const activeId =
    selectedQuote &&
    selectedQuote.sourceId === source.id &&
    selectedQuote.projectId === source.projectId
      ? selectedQuote.id
      : undefined;
  const runs = articleRuns(text, quotes, activeId);
  const mine = new Set(
    quotes
      .filter((quote) => userId !== undefined && quote.createdBy === userId)
      .map((quote) => quote.id),
  );
  // Reuse the locked design's run styling with real saved-quote membership.
  // No prototype search, caret, video or fabricated word indices are active.
  const design = liftedCode(
    runs.map(() => ({ gap: false })),
    (i: number) => runs[i]?.active === true,
    () => false,
    { ph: 0 },
    -1,
    { playing: false, tf: false },
    runs.map(() => 0),
    runs.map(() => false),
    runs.map((run) =>
      run.quoteIds.length
        ? { mine: run.quoteIds.some((id) => mine.has(id)) }
        : null,
    ),
    null,
  ) as unknown as { wst(index: number): string };
  const firstActive = runs.findIndex((run) => run.active);
  return {
    articleTitle: webPageTitle(source),
    articleByline: articleByline(source),
    articleRef: data.articleRef,
    blocks: text
      ? [
          {
            isFig: false,
            cap: "",
            isP: true,
            runs: runs.map((run, index) => ({
              c: run.start,
              // Preserve native Range offsets and visible literal whitespace.
              st:
                design.wst(index) +
                ";white-space:pre-wrap;overflow-wrap:anywhere",
              t: run.quoteIds.length
                ? createElement(
                    "mark",
                    {
                      "data-quote-ids": run.quoteIds.join(" "),
                      "data-active-quote": run.active ? "true" : undefined,
                      ref:
                        index === firstActive ? data.activeMarkRef : undefined,
                      style: { background: "transparent", color: "inherit" },
                    },
                    run.text,
                  )
                : run.text,
            })),
          },
        ]
      : [],
  };
}
