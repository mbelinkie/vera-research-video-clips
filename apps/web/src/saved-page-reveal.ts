import type { SavedPage, SavedPageQuote } from "@research-video/contracts";

/** A click, not a change to the quote's data. Sequences belong to one reader owner. */
export type SavedQuoteOpenRequest = { sequence: number; quoteId: string };
export type SavedPageRevealTarget = {
  kind: "quote" | "local";
  sequence: number;
  pageId: string;
  start: number;
};

/** Resolve only when the selected quote, scoped receipt, displayed mark and
 * loaded page agree. The old mark can remain visible while a new read loads. */
export function matchSavedPageReveal({
  request,
  quoteId,
  words,
  open,
  page,
  wordCount,
  hidden,
  locked,
  failed,
}: {
  request: SavedQuoteOpenRequest | undefined;
  quoteId: string | undefined;
  words: SavedPageQuote | null | undefined;
  open: SavedPageQuote | undefined;
  page: Pick<SavedPage, "id"> | undefined;
  wordCount: number | undefined;
  hidden: boolean;
  locked: boolean;
  failed: boolean;
}): SavedPageRevealTarget | undefined {
  if (
    !request ||
    hidden ||
    locked ||
    failed ||
    !words ||
    !open ||
    !page ||
    request.quoteId !== quoteId ||
    words.itemId !== quoteId ||
    open.itemId !== quoteId ||
    words.savedPageId !== page.id ||
    open.savedPageId !== page.id ||
    open.words.start !== words.words.start ||
    open.words.end !== words.words.end ||
    wordCount === undefined
  )
    return undefined;
  if (!validRevealRange(words.words, wordCount)) return undefined;
  return {
    kind: "quote",
    sequence: request.sequence,
    pageId: page.id,
    start: words.words.start,
  };
}

export function validRevealRange(
  { start, end }: { start: number; end: number },
  wordCount: number,
) {
  return (
    Number.isInteger(start) &&
    Number.isInteger(end) &&
    start >= 0 &&
    end >= start &&
    end < wordCount
  );
}

/** A late acknowledgement cannot erase a newer click. */
export function clearRevealSequence<T extends { sequence: number }>(
  current: T | undefined,
  sequence: number,
): T | undefined {
  return current?.sequence === sequence ? undefined : current;
}

/** Layout may still be hidden or waiting for a ResizeObserver measurement. */
export function canRevealSavedPage(
  target: SavedPageRevealTarget | undefined,
  pageId: string,
  wordCount: number,
  layout: {
    hidden: boolean;
    scale: number;
    measuredWidth: number;
    width: number;
    height: number;
  },
  handled: Partial<Record<SavedPageRevealTarget["kind"], number>>,
): target is SavedPageRevealTarget {
  return (
    !!target &&
    target.pageId === pageId &&
    validRevealRange({ start: target.start, end: target.start }, wordCount) &&
    !layout.hidden &&
    Number.isFinite(layout.scale) &&
    layout.scale > 0 &&
    layout.width > 0 &&
    layout.height > 0 &&
    layout.measuredWidth === layout.width &&
    target.sequence > (handled[target.kind] ?? 0)
  );
}
