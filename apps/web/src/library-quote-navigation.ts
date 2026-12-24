import {
  LibraryQuoteLocationSchema,
  type LibraryEntry,
} from "@research-video/contracts";
import {
  includePages,
  projectPath,
  readResearch,
  ResearchScopeError,
  type ResearchRequest,
} from "./research-library-data.ts";
import type { QuoteItem } from "./typed-quote-model.ts";

export type LibraryQuoteTarget = {
  request: ResearchRequest;
  item: QuoteItem;
};

export function matchesLibraryQuote(
  target: QuoteItem,
  row: LibraryEntry,
): row is QuoteItem {
  return (
    row.kind === "quote" &&
    row.projectId === target.projectId &&
    row.sourceId === target.sourceId &&
    row.id === target.id &&
    row.version >= target.version
  );
}

/** A detail fetched in parallel must be at least as current as the page. */
export function matchesLocatedQuoteDetail(
  row: QuoteItem,
  detail: LibraryEntry,
): boolean {
  return (
    matchesLibraryQuote(row, detail) &&
    (row.hidden === true) === (detail.hidden === true)
  );
}

export async function locateLibraryQuote(
  target: LibraryQuoteTarget,
  signal: AbortSignal,
) {
  const { request, item } = target;
  const receipt = await readResearch(
    request,
    `${projectPath(item.projectId)}/items/${encodeURIComponent(item.id)}?locate=true&${new URLSearchParams([includePages])}`,
    LibraryQuoteLocationSchema,
    { signal },
  );
  if (!matchesLibraryQuote(item, receipt.item))
    throw new ResearchScopeError(
      "The Library quote did not match this source or version.",
    );
  return {
    item: receipt.item,
    hidden: receipt.item.hidden === true,
    page: receipt.page,
  };
}
