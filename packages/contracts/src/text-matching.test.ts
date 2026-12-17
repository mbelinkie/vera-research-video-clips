import { describe, expect, it } from "vitest";
import { exactTextSpans } from "@research-video/contracts/text-matching";

describe("exact literal text spans", () => {
  it("enumerates overlapping matches in ascending order", () => {
    expect([...exactTextSpans("aaaa", "aa")]).toEqual([
      { start: 0, end: 2 },
      { start: 1, end: 3 },
      { start: 2, end: 4 },
    ]);
  });

  it("returns no matches for empty or missing text", () => {
    expect([...exactTextSpans("text", "")]).toEqual([]);
    expect([...exactTextSpans("", "text")]).toEqual([]);
    expect([...exactTextSpans("", "")]).toEqual([]);
    expect([...exactTextSpans("text", "missing")]).toEqual([]);
  });

  it("preserves case, punctuation, and whitespace literally", () => {
    expect([...exactTextSpans("A. a. A! A.", "A.")]).toEqual([
      { start: 0, end: 2 },
      { start: 9, end: 11 },
    ]);
    expect([...exactTextSpans("a b a\n b", "a\n b")]).toEqual([
      { start: 4, end: 8 },
    ]);
  });

  it("reports UTF-16 offsets rather than code point indexes", () => {
    expect([...exactTextSpans("😀x😀", "😀")]).toEqual([
      { start: 0, end: 2 },
      { start: 3, end: 5 },
    ]);
  });
});
