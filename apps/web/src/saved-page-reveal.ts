import type { SavedPage, SavedPageQuote } from "@research-video/contracts";

/** A click, not a change to the quote's data. Sequences belong to one reader owner. */
export type SavedQuoteOpenRequest = { sequence: number; quoteId: string };
export type SavedPageRevealTarget = {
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
  const { start, end } = words.words;
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end < start ||
    end >= wordCount
  )
    return undefined;
  return { sequence: request.sequence, pageId: page.id, start };
}
