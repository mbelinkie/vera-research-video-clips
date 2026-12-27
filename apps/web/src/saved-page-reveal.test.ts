import { describe, expect, it } from "vitest";
import { matchSavedPageReveal } from "./saved-page-reveal.ts";

const receipt = {
  itemId: "quote-a",
  savedPageId: "page-a",
  words: { start: 3, end: 6 },
};
const ready = {
  request: { sequence: 1, quoteId: receipt.itemId },
  quoteId: receipt.itemId,
  words: receipt,
  open: receipt,
  page: { id: receipt.savedPageId },
  wordCount: 20,
  hidden: false,
  locked: false,
  failed: false,
};

describe("saved quote reveal intent", () => {
  it("distinguishes repeated clicks even when the saved mark is identical", () => {
    expect(matchSavedPageReveal(ready)).toEqual({
      sequence: 1,
      pageId: "page-a",
      start: 3,
    });
    expect(
      matchSavedPageReveal({
        ...ready,
        request: { ...ready.request, sequence: 2 },
      }),
    ).toEqual({ sequence: 2, pageId: "page-a", start: 3 });
    expect(
      matchSavedPageReveal({ ...ready, request: undefined }),
    ).toBeUndefined();
  });
  it("waits for the new quote even when its first word is the same", () => {
    const next = { ...receipt, itemId: "quote-b", words: { start: 3, end: 8 } };
    const clicked = {
      ...ready,
      request: { sequence: 2, quoteId: next.itemId },
      quoteId: next.itemId,
    };
    expect(matchSavedPageReveal(clicked)).toBeUndefined();
    expect(matchSavedPageReveal({ ...clicked, words: next })).toBeUndefined();
    expect(
      matchSavedPageReveal({ ...clicked, words: next, open: next }),
    ).toEqual({ sequence: 2, pageId: "page-a", start: 3 });
  });
  it("never reveals an old page, stale range, missing receipt or invalid range", () => {
    expect(
      matchSavedPageReveal({ ...ready, page: { id: "page-b" } }),
    ).toBeUndefined();
    expect(
      matchSavedPageReveal({
        ...ready,
        open: { ...receipt, savedPageId: "page-b" },
      }),
    ).toBeUndefined();
    expect(
      matchSavedPageReveal({
        ...ready,
        words: { ...receipt, words: { start: 4, end: 6 } },
      }),
    ).toBeUndefined();
    expect(
      matchSavedPageReveal({ ...ready, words: undefined }),
    ).toBeUndefined();
    expect(matchSavedPageReveal({ ...ready, words: null })).toBeUndefined();
    expect(matchSavedPageReveal({ ...ready, wordCount: 6 })).toBeUndefined();
    expect(
      matchSavedPageReveal({ ...ready, wordCount: undefined }),
    ).toBeUndefined();
  });
  it("waits while hidden, locked or a read has failed", () => {
    for (const flag of ["hidden", "locked", "failed"] as const)
      expect(matchSavedPageReveal({ ...ready, [flag]: true })).toBeUndefined();
  });
});
