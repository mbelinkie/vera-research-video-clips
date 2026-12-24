import { describe, expect, it } from "vitest";
import {
  PageCaptureRequestSchema,
  PageCaptureMaxPdfBytes,
  PageCaptureLimits,
  findCaptureQuote,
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
): PageCapturePiece => ({
  pdf: Uint8Array.of(1),
  png: Uint8Array.of(2),
  rasterWidth: 300,
  rasterHeight: height / 2,
  documentTopPoints: top,
  words,
  geometry: {
    pageBox: { x: 0, y: 0, width: 600, height },
    pageIndex: 1,
    rotation: 0,
    userUnit: 1,
    playerRect: null,
    logicalToPdf: { scaleX: 0.75, scaleY: 0.75, translateX: 0, translateY: 0 },
    logicalToRaster: {
      scaleX: 0.375,
      scaleY: 0.375,
      translateX: 0,
      translateY: 0,
    },
  },
});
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
    expect(validatePageCaptureObservation(quote, normal).status).toBe(
      "refused",
    );
    expect(
      validatePageCaptureObservation(
        quote,
        observation(piece(8000, 0, [word("element", 20), word("element", 50)])),
      ).status,
    ).toBe("refused");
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
