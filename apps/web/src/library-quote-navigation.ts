import type { LibraryItem } from "@research-video/contracts";
import {
  catalogDetailReader,
  listAllItems,
  researchPageSize,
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
  row: LibraryItem,
): row is QuoteItem {
  return (
    row.kind === "quote" &&
    row.projectId === target.projectId &&
    row.sourceId === target.sourceId &&
    row.id === target.id &&
    row.version >= target.version
  );
}

export async function locateLibraryQuote(
  target: LibraryQuoteTarget,
  signal: AbortSignal,
) {
  const { request, item } = target;
  const receipt = await catalogDetailReader(
    request,
    item.projectId,
    item.id,
  )(signal);
  if (!matchesLibraryQuote(item, receipt))
    throw new ResearchScopeError(
      "The Library quote did not match this source or version.",
    );
  const hidden = receipt.hidden === true;
  const rows = await listAllItems(request, item.projectId, signal, {
    hidden: hidden ? "only" : "exclude",
  });
  const index = rows.findIndex(
    (row) =>
      matchesLibraryQuote(receipt, row) && (row.hidden === true) === hidden,
  );
  if (index < 0)
    throw new Error(
      "This quote is not in the current Library list. Try again from the source.",
    );
  return { item: receipt, hidden, page: Math.floor(index / researchPageSize) };
}
