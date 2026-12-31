import {
  LibraryItemSchema,
  libraryPageSize,
  LibraryQuoteLocationSchema,
  type LibraryEntry,
  type LibraryItem,
} from "@research-video/contracts";
import {
  includePages,
  projectPath,
  readItemSnapshot,
  readResearch,
  ResearchScopeError,
  ResearchRequestError,
  type ResearchRequest,
} from "./research-library-data.ts";
import type { LibraryAddress } from "./project-address.ts";
import type { QuoteItem } from "./typed-quote-model.ts";

/** What a source can open in Library: a quote, or a clip it just logged. */
export type LibraryTargetItem = LibraryItem;
export type LibraryItemTarget = {
  request: ResearchRequest;
  item: LibraryTargetItem;
};

export type LibraryNavigationTarget =
  | LibraryItemTarget
  | {
      request: ResearchRequest;
      address: LibraryAddress;
    };

export function libraryTargetProject(target: LibraryNavigationTarget) {
  return "address" in target ? target.address.projectId : target.item.projectId;
}

export type LibraryQuoteTarget = {
  request: ResearchRequest;
  item: QuoteItem;
};

export function matchesLibraryQuote<T extends LibraryTargetItem>(
  target: T,
  row: LibraryEntry,
): row is T {
  return (
    row.kind === target.kind &&
    row.projectId === target.projectId &&
    row.sourceId === target.sourceId &&
    row.id === target.id &&
    row.version >= target.version
  );
}

/** A detail fetched in parallel must be at least as current as the page. */
export function matchesLocatedQuoteDetail(
  row: LibraryTargetItem,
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

/** The clip as it is now, and its page in Library's default newest-first list:
 * its place among the items that are as hidden, or as visible, as it is. */
async function locateLibraryClip(
  {
    request,
    item,
  }: { request: ResearchRequest; item: Exclude<LibraryTargetItem, QuoteItem> },
  signal: AbortSignal,
) {
  const [latest, order] = await Promise.all([
    readResearch(
      request,
      `${projectPath(item.projectId)}/items/${encodeURIComponent(item.id)}`,
      LibraryItemSchema,
      { signal },
    ),
    readItemSnapshot(request, item.projectId, signal),
  ]);
  if (!matchesLibraryQuote(item, latest))
    throw new ResearchScopeError(
      "The Library item did not match this source or version.",
    );
  const hidden = latest.hidden === true;
  const place = order
    .filter((row) => row.hidden === hidden)
    .findIndex(
      (row) => row.id === latest.id && row.sourceId === latest.sourceId,
    );
  if (place < 0)
    throw new ResearchScopeError("This item is no longer in Library.");
  return { item: latest, hidden, page: Math.floor(place / libraryPageSize) };
}

export async function locateLibraryItem(
  { request, item }: LibraryItemTarget,
  signal: AbortSignal,
): Promise<{ item: LibraryTargetItem; hidden: boolean; page: number }> {
  return item.kind === "quote"
    ? locateLibraryQuote({ request, item }, signal)
    : locateLibraryClip({ request, item }, signal);
}

/** Resolve a bookmarked exact ID only after the destination workspace is admitted.
 * A missing original is ordinary Library navigation, not a source/neighbor lookup. */
export async function locateLibraryNavigation(
  target: LibraryNavigationTarget,
  signal: AbortSignal,
) {
  if ("item" in target) return locateLibraryItem(target, signal);
  const { request, address } = target;
  try {
    const item = await readResearch(
      request,
      `${projectPath(address.projectId)}/items/${encodeURIComponent(address.itemId)}`,
      LibraryItemSchema,
      { signal },
    );
    if (item.projectId !== address.projectId || item.id !== address.itemId)
      throw new ResearchScopeError(
        "Library address did not match the requested item.",
      );
    return await locateLibraryItem({ request, item }, signal);
  } catch (error) {
    if (error instanceof ResearchRequestError && error.status === 404)
      return null;
    throw error;
  }
}
