import { describe, expect, it } from "vitest";
import { findExactQuoteSpan, selectionQuote } from "./quote-spans.ts";

describe("article quote locations", () => {
  it("preserves exact whitespace and finds the original span", () => {
    const text = "Before\n A  quote\n with spaces.\nAfter";
    const end = text.indexOf("After");
    const quote = selectionQuote(text, 7, end);
    expect(quote.text).toBe(" A  quote\n with spaces.\n");
    expect(findExactQuoteSpan(text, quote)).toEqual({ start: 7, end });
  });

  it("requires context when a passage appears more than once", () => {
    const text = "One: repeat. Two: repeat.";
    expect(findExactQuoteSpan(text, { text: "repeat" })).toBeUndefined();
    expect(
      findExactQuoteSpan(text, {
        text: "repeat",
        surroundingWords: { before: "Two: " },
      }),
    ).toEqual({ start: 18, end: 24 });
    expect(findExactQuoteSpan(text, { text: "missing" })).toBeUndefined();
    expect(() => selectionQuote(text, -1, 3)).toThrow(RangeError);
  });

  it("counts overlapping occurrences and keeps contextual disambiguation", () => {
    expect(findExactQuoteSpan("aaa", { text: "aa" })).toBeUndefined();
    expect(
      findExactQuoteSpan("aaa", {
        text: "aa",
        surroundingWords: { before: "a" },
      }),
    ).toEqual({ start: 1, end: 3 });
    expect(
      findExactQuoteSpan("xaaa xaaa", {
        text: "aa",
        surroundingWords: { before: "x" },
      }),
    ).toBeUndefined();
  });

  it("falls back to a sole literal match when saved context changed", () => {
    expect(
      findExactQuoteSpan("new: quote!", {
        text: "quote",
        surroundingWords: { before: "old: ", after: "." },
      }),
    ).toEqual({ start: 5, end: 10 });
    expect(
      findExactQuoteSpan("quote quote", {
        text: "quote",
        surroundingWords: { before: "old: " },
      }),
    ).toBeUndefined();
    expect(findExactQuoteSpan("quote", { text: "" })).toBeUndefined();
  });
});
