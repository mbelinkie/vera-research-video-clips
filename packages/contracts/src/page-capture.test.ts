import { describe, expect, it } from "vitest";
import {
  PageCaptureRequestSchema,
  PageCaptureMaxPdfBytes,
  PageCaptureLimits,
  PageCaptureMaxRasterSide,
  findCaptureQuote,
  paddedPageCapturePoints,
  pageCaptureExtent,
  validatePageCaptureObservation,
  type PageCaptureObservation,
  type PageCapturePiece,
  type PageCaptureWord,
} from "./page-capture.ts";
const request = PageCaptureRequestSchema.parse({
  url: "https://example.org/article",
  widthPoints: 600,
});
const word = (text: string, y: number, x = 0): PageCaptureWord => ({
  text,
  box: { x, y, width: 20, height: 12 },
});
const piece = (
  height: number,
  top = 0,
  words: PageCaptureWord[] = [],
): PageCapturePiece => {
  const scale = 0.375;
  return {
    pdf: Uint8Array.of(1),
    png: Uint8Array.of(2),
    rasterWidth: Math.round((600 / 0.75) * scale),
    rasterHeight: Math.round((height / 0.75) * scale),
    documentTopPoints: top,
    words,
    geometry: {
      pageBox: { x: 0, y: 0, width: 600, height },
      pageIndex: 1,
      rotation: 0,
      userUnit: 1,
      playerRect: null,
      logicalToPdf: {
        scaleX: 0.75,
        scaleY: 0.75,
        translateX: 0,
        translateY: 0,
      },
      logicalToRaster: {
        scaleX: scale,
        scaleY: scale,
        translateX: 0,
        translateY: 0,
      },
    },
  };
};
const observation = (
  top: PageCapturePiece,
  documentHeightPoints = 20000,
): PageCaptureObservation => ({
  finalUrl: request.url,
  title: "Article",
  capturedAt: "2026-12-24T00:00:00Z",
  documentHeightPoints,
  hidden: [],
  warnings: [],
  top,
});
describe("replaceable page capture contract", () => {
  it("pins the public request, standard height and smaller PDF limit", () => {
    expect(request.heightLimitPoints).toBe(8000);
    expect(PageCaptureMaxPdfBytes).toBe(16 * 1024 * 1024);
    expect(
      PageCaptureRequestSchema.safeParse({
        ...request,
        heightLimitPoints: 8001,
      }).success,
    ).toBe(false);
    expect(
      PageCaptureRequestSchema.safeParse({ ...request, url: "file:///page" })
        .success,
    ).toBe(false);
  });
  it("matches whole words and immediate context rather than extracted PDF text", () => {
    const words = ["a", "element", "here", "another", "element", "there"].map(
      (t, i) => word(t, 10, i * 20),
    );
    expect(findCaptureQuote(words, { text: "element" })).toEqual([
      { start: 1, end: 2 },
      { start: 4, end: 5 },
    ]);
    expect(
      findCaptureQuote(words, {
        text: "element",
        surroundingWords: { before: "another", after: "there" },
      }),
    ).toEqual([{ start: 4, end: 5 }]);
    expect(findCaptureQuote(words, { text: "e0ement" })).toEqual([]);
  });
  it("ignores edge punctuation and matches only the clipped outer context words partially", () => {
    const words = [
      "(element",
      "here",
      "the",
      "element,",
      "appears",
      "again.",
      "elsewhere",
    ].map((t, i) => word(t, 10, i * 30));
    expect(
      findCaptureQuote(words, {
        text: "the element",
        surroundingWords: { before: "ement here", after: "appears aga" },
      }),
    ).toEqual([{ start: 2, end: 4 }]);
    expect(findCaptureQuote(words, { text: "the elemen" })).toEqual([]);
    expect(
      findCaptureQuote(words, {
        text: "the element",
        surroundingWords: { before: "ement her" },
      }),
    ).toEqual([]);
    expect(
      findCaptureQuote(words, {
        text: "the element",
        surroundingWords: { after: "appear aga" },
      }),
    ).toEqual([]);
  });
  it("finds a quote whose saved context touches it with punctuation", () => {
    // Builds the context the way the web app's selectionQuote does.
    const find = (article: string, text: string) => {
      const start = article.indexOf(text);
      const end = start + text.length;
      const before = article.slice(Math.max(0, start - 120), start);
      const after = article.slice(end, end + 120);
      const words = article
        .split(/\s+/u)
        .map((value, index) => word(value, 8000 + index * 20));
      const { quote } = PageCaptureRequestSchema.parse({
        ...request,
        quote: { text, surroundingWords: { before, after } },
      });
      if (!quote) throw new Error("The saved quote was dropped.");
      const result = validatePageCaptureObservation(
        { ...request, quote },
        observation(
          piece(paddedPageCapturePoints(words.at(-1)!.box.y + 12), 0, words),
        ),
      );
      return {
        found: findCaptureQuote(words, quote).map((match) =>
          words
            .slice(match.start, match.end)
            .map((value) => value.text)
            .join(" "),
        ),
        status: result.status,
      };
    };
    const captured = (found: string) => ({
      found: [found],
      status: "captured",
    });
    expect(find("See the element, which appears again", "the element")).toEqual(
      captured("the element,"),
    );
    expect(find("One element here. Then another", "element here")).toEqual(
      captured("element here."),
    );
    expect(find("They said “the element” was here", "the element")).toEqual(
      captured("“the element”"),
    );
    expect(find("A note (the element) was here", "the element")).toEqual(
      captured("(the element)"),
    );
    expect(find("See the element.[1] Then another", "the element")).toEqual(
      captured("the element.[1]"),
    );
    expect(find("See the element — which appears", "the element")).toEqual(
      captured("the element"),
    );
    expect(find("the element, which appears", "the element")).toEqual(
      captured("the element,"),
    );
  });
  it("keeps the selected words whole when only punctuation precedes them", () => {
    const words = ["“bathe", "element,", "which"].map((t, i) =>
      word(t, 10, i * 30),
    );
    expect(
      findCaptureQuote(words, {
        text: "the element",
        surroundingWords: { before: "“", after: ", which" },
      }),
    ).toEqual([]);
  });
  it("pads an odd or fractional page so its pixels map exactly, and refuses rounded pixels", () => {
    expect(
      validatePageCaptureObservation(request, observation(piece(8000), 9001))
        .status,
    ).toBe("captured");
    const quote = { ...request, quote: { text: "element" } };
    const height = paddedPageCapturePoints(9001);
    expect(height).toBe(9002);
    const extended = observation(
      piece(height, 0, [word("element,", 8989)]),
      9001,
    );
    expect(validatePageCaptureObservation(quote, extended).status).toBe(
      "captured",
    );
    expect(validatePageCaptureObservation(request, extended).status).toBe(
      "refused",
    );
    // Timeline accepts only a raster its transform reproduces exactly.
    const { geometry, rasterWidth, rasterHeight } = extended.top;
    expect(
      (geometry.pageBox.width / 0.75) * geometry.logicalToRaster.scaleX,
    ).toBeCloseTo(rasterWidth, 7);
    expect(
      (geometry.pageBox.height / 0.75) * geometry.logicalToRaster.scaleY,
    ).toBeCloseTo(rasterHeight, 7);
    // The full raster budget rounds the width (546.07 pixels), so it is refused.
    const rounded = observation(piece(9001, 0, [word("element,", 8989)]), 9001);
    const scale = (PageCaptureMaxRasterSide * 0.75) / 9001;
    rounded.top.geometry.logicalToRaster.scaleX = scale;
    rounded.top.geometry.logicalToRaster.scaleY = scale;
    rounded.top.rasterWidth = Math.round((600 / 0.75) * scale);
    rounded.top.rasterHeight = PageCaptureMaxRasterSide;
    expect(validatePageCaptureObservation(quote, rounded).status).toBe(
      "refused",
    );
    // Padding is at most two points, past the quote or past the document.
    expect(
      validatePageCaptureObservation(
        quote,
        observation(piece(9004, 0, [word("element,", 8989)]), 20000),
      ).status,
    ).toBe("refused");
    expect(
      validatePageCaptureObservation(
        quote,
        observation(piece(9002, 0, [word("element,", 8988)]), 9000),
      ).status,
    ).toBe("refused");
    const fractional = observation(
      piece(paddedPageCapturePoints(9000.6), 0, [word("element", 8988.6)]),
    );
    expect(validatePageCaptureObservation(quote, fractional).status).toBe(
      "captured",
    );
  });
  it("keeps signs that change a number's value", () => {
    const words = ["was", "5", "degrees,", "up", "5", "now"].map((t, i) =>
      word(t, 10, i * 30),
    );
    expect(
      findCaptureQuote(words, {
        text: "-5",
        surroundingWords: { before: "was ", after: " degrees" },
      }),
    ).toEqual([]);
    expect(
      findCaptureQuote(words, {
        text: "5%",
        surroundingWords: { before: "up ", after: " now" },
      }),
    ).toEqual([]);
    expect(findCaptureQuote([word("(-5%).", 0)], { text: "-5%" })).toEqual([
      { start: 0, end: 1 },
    ]);
    expect(
      findCaptureQuote([word("—element", 0)], { text: "element" }),
    ).toEqual([{ start: 0, end: 1 }]);
    const one = (page: string, text: string) =>
      findCaptureQuote([word(page, 0)], { text }).length;
    for (const [page, text] of [
      ["$5", "-$5"],
      ["€5", "–€5"],
      ["$.50", "-$.50"],
      ["-$5", "$5"],
      ["５℃", "－５℃"],
      ["５", "５％"],
    ] as const)
      expect(one(page, text), `${text} on ${page}`).toBe(0);
    expect(one("(-$5),", "-$5")).toBe(1);
    // An em dash opens dialogue; it is not a minus sign.
    expect(one("—25", "25")).toBe(1);
    expect(one("―25", "25")).toBe(1);
    // Known limit (#887): refused, not guessed, once the decoration is gone.
    expect(one("〜２０２６年", "〜２０２６年")).toBe(1);
    expect(one("２０２６年", "〜２０２６年")).toBe(0);
    expect(one("«25", "—25")).toBe(1);
  });
  it("chooses a top cut, extends to the quote, or returns a separate deep piece", () => {
    expect(pageCaptureExtent(request, 20000)).toEqual({ topHeight: 8000 });
    expect(
      pageCaptureExtent(request, 20000, {
        x: 0,
        y: 8990,
        width: 40,
        height: 10,
      }),
    ).toEqual({ topHeight: 9000 });
    expect(
      pageCaptureExtent(request, 20000, {
        x: 0,
        y: 15990,
        width: 40,
        height: 20,
      }),
    ).toEqual({ topHeight: 8000, passage: { top: 12000, height: 8000 } });
    expect(pageCaptureExtent(request, 1000)).toEqual({ topHeight: 1000 });
  });
  it("validates exact registered geometry and refuses invalid extent or missing/ambiguous quote", () => {
    const normal = observation(piece(8000));
    expect(validatePageCaptureObservation(request, normal).status).toBe(
      "captured",
    );
    const bad = structuredClone(normal);
    bad.top.geometry.logicalToPdf.scaleX = 1;
    expect(validatePageCaptureObservation(request, bad)).toEqual({
      status: "refused",
      reason: "page_refused",
    });
    const out = observation(piece(8000, 0, [word("outside", 7999)]));
    expect(validatePageCaptureObservation(request, out).status).toBe("refused");
    const quote = { ...request, quote: { text: "element" } };
    expect(validatePageCaptureObservation(quote, normal)).toEqual({
      status: "refused",
      reason: "page_refused",
      detail: "quote_not_unique",
    });
    expect(
      validatePageCaptureObservation(
        quote,
        observation(piece(8000, 0, [word("element", 20), word("element", 50)])),
      ),
    ).toEqual({
      status: "refused",
      reason: "page_refused",
      detail: "quote_not_unique",
    });
    expect(
      validatePageCaptureObservation(
        quote,
        observation(piece(9000, 0, [word("element", 8988)])),
      ).status,
    ).toBe("captured");
    const deep = {
      ...normal,
      passage: piece(8000, 12000, [word("element", 3994)]),
    };
    expect(validatePageCaptureObservation(quote, deep).status).toBe("captured");
  });
  it("refuses over-limit bytes", () => {
    const over = observation(piece(8000));
    over.top.pdf = new Uint8Array(PageCaptureLimits.pdfBytes + 1);
    expect(validatePageCaptureObservation(request, over)).toEqual({
      status: "refused",
      reason: "too_large",
    });
  });
});
