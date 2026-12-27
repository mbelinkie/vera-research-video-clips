import { describe, expect, it } from "vitest";
import {
  matchSavedPageReveal,
  canRevealSavedPage,
  clearRevealSequence,
} from "./saved-page-reveal.ts";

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
      kind: "quote",
      sequence: 1,
      pageId: "page-a",
      start: 3,
    });
    expect(
      matchSavedPageReveal({
        ...ready,
        request: { ...ready.request, sequence: 2 },
      }),
    ).toEqual({ kind: "quote", sequence: 2, pageId: "page-a", start: 3 });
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
    ).toEqual({ kind: "quote", sequence: 2, pageId: "page-a", start: 3 });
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

describe("one-shot consumption", () => {
  const layout = {
    hidden: false,
    scale: 1,
    measuredWidth: 500,
    width: 500,
    height: 400,
  };
  const target = matchSavedPageReveal(ready)!;
  it("does not consume hidden, zero-size, stale measurements or a different page", () => {
    for (const invalid of [
      { hidden: true },
      { scale: 0 },
      { scale: Infinity },
      { width: 0 },
      { height: 0 },
      { measuredWidth: 400 },
    ])
      expect(
        canRevealSavedPage(target, "page-a", 20, { ...layout, ...invalid }, {}),
      ).toBe(false);
    expect(canRevealSavedPage(target, "page-b", 20, layout, {})).toBe(false);
    expect(canRevealSavedPage(target, "page-a", 3, layout, {})).toBe(false);
    expect(canRevealSavedPage(target, "page-a", 20, layout, {})).toBe(true);
  });
  it("ignores already handled turns but allows repeated clicks and local actions", () => {
    expect(canRevealSavedPage(target, "page-a", 20, layout, { quote: 1 })).toBe(
      false,
    );
    expect(canRevealSavedPage(target, "page-a", 20, layout, { quote: 2 })).toBe(
      false,
    );
    expect(
      canRevealSavedPage({ ...target, sequence: 2 }, "page-a", 20, layout, {
        quote: 1,
      }),
    ).toBe(true);
    expect(
      canRevealSavedPage({ ...target, kind: "local" }, "page-a", 20, layout, {
        quote: 1,
      }),
    ).toBe(true);
  });
  it("clears only the exact turn, so a late consumption cannot erase a newer click", () => {
    const newer = { ...ready.request, sequence: 2 };
    expect(clearRevealSequence(newer, 1)).toBe(newer);
    expect(clearRevealSequence(newer, 2)).toBeUndefined();
    expect(clearRevealSequence(undefined, 2)).toBeUndefined();
    expect(
      matchSavedPageReveal({
        ...ready,
        request: clearRevealSequence(ready.request, 1),
      }),
    ).toBeUndefined();
  });
});
