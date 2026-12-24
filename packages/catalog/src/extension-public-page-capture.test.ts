import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  ExtensionCaptureRequestSchema,
  type PageCaptureObservation,
  type PageCapturePiece,
  type PageCaptureWord,
} from "@research-video/contracts";
import {
  assessPublicPageCapture,
  enqueueExtensionPublicPageCapture,
} from "./extension-public-page-capture.ts";

const url = "https://example.org/article";
const words = (values: string): PageCaptureWord[] =>
  values.split(" ").map((text, n) => ({
    text,
    box: { x: 10 + n * 30, y: 10, width: 20, height: 10 },
  }));
const piece = (text: string): PageCapturePiece => ({
  pdf: Uint8Array.of(1),
  png: Uint8Array.of(2),
  rasterWidth: 300,
  rasterHeight: 200,
  documentTopPoints: 0,
  geometry: {
    pageIndex: 1,
    rotation: 0,
    userUnit: 1,
    playerRect: null,
    pageBox: { x: 0, y: 0, width: 600, height: 400 },
    logicalToPdf: { scaleX: 0.75, scaleY: 0.75, translateX: 0, translateY: 0 },
    logicalToRaster: {
      scaleX: 0.375,
      scaleY: 0.375,
      translateX: 0,
      translateY: 0,
    },
  },
  words: words(text),
});
const observation = (text: string): PageCaptureObservation => ({
  finalUrl: url,
  title: "Example article",
  capturedAt: "2026-12-24T00:00:00Z",
  documentHeightPoints: 400,
  top: piece(text),
  hidden: [],
  warnings: [],
});
const request = {
  url,
  widthPoints: 600,
  quote: {
    text: "selected phrase",
    surroundingWords: { before: "second", after: "end" },
  },
};

describe("extension public page capture matching", () => {
  it("uses context to attach only the exact second occurrence, not the first", () => {
    expect(
      assessPublicPageCapture(
        request,
        "Example article",
        observation("first selected phrase here second selected phrase end"),
      ),
    ).toEqual({
      state: "matched",
      quoteAnchor: { piece: "top", start: 5, end: 7 },
    });
  });
  it("rejects absent, repeated, and cross-piece ambiguous matches", () => {
    for (const seen of [
      observation("second selected words end"),
      observation("second selected phrase end second selected phrase end"),
      {
        ...observation("second selected phrase end"),
        passage: piece("second selected phrase end"),
      },
    ])
      expect(assessPublicPageCapture(request, "Example article", seen)).toEqual(
        {
          state: "not_matching",
          reason: "quote_not_unique",
        },
      );
    expect(
      assessPublicPageCapture(request, "Example article", {
        ...observation("intro"),
        passage: piece("second selected phrase end"),
      }),
    ).toEqual({
      state: "matched",
      quoteAnchor: { piece: "passage", start: 1, end: 3 },
    });
  });
  it("rejects changed addresses, changed titles and sign-in screens even if the phrase is present", () => {
    const seen = observation("second selected phrase end");
    for (const changed of [
      { ...seen, finalUrl: url + "/other" },
      { ...seen, finalUrl: url + "?different=1" },
      { ...seen, title: "Changed article" },
    ])
      expect(
        assessPublicPageCapture(request, "Example article", changed),
      ).toEqual({
        state: "not_matching",
        reason: "different_page",
      });
    expect(
      assessPublicPageCapture(request, "Example article", {
        ...seen,
        hidden: ["sign_in_box"],
      }),
    ).toEqual({
      state: "not_matching",
      reason: "sign_in_page",
    });
  });
  it("requires visible article evidence on page-only saves", () => {
    const page = { url, widthPoints: 600 };
    expect(
      assessPublicPageCapture(
        page,
        "Example article",
        observation("this is the article text"),
        "this is the article",
      ),
    ).toEqual({ state: "matched" });
    expect(
      assessPublicPageCapture(
        page,
        "Example article",
        observation("please subscribe"),
        "this is the article",
      ),
    ).toEqual({ state: "not_matching", reason: "different_page" });
    expect(
      assessPublicPageCapture(
        page,
        "Example article",
        observation("please subscribe"),
      ),
    ).toEqual({ state: "not_matching", reason: "different_page" });
  });
});

describe("extension public page queue admission", () => {
  const project = randomUUID();
  const base = {
    kind: "page",
    requestId: randomUUID(),
    url,
    metadata: { title: "Example article" },
    articleText: "This is an original public article",
  };
  it("does not queue old clients, repairs, audio or YouTube", async () => {
    const query = vi.fn();
    for (const input of [
      base,
      {
        ...base,
        publicPageCaptureRequested: true,
        repairCaptureId: randomUUID(),
      },
      {
        ...base,
        publicPageCaptureRequested: true,
        url: "https://www.youtube.com/watch?v=abc",
      },
      {
        ...base,
        publicPageCaptureRequested: true,
        url: "https://youtu.be/abc",
      },
      {
        ...base,
        publicPageCaptureRequested: true,
        url: "https://www.youtube-nocookie.com/embed/abc",
      },
      { kind: "audio", requestId: base.requestId, url, pageUrl: url },
    ])
      await enqueueExtensionPublicPageCapture(
        { query },
        project,
        ExtensionCaptureRequestSchema.parse(input),
      );
    expect(query).not.toHaveBeenCalled();
  });
  it("queues only the submitted page and minimal snapshot, not raster bytes or the metadata canonical address", async () => {
    const query = vi.fn();
    await enqueueExtensionPublicPageCapture(
      { query },
      project,
      ExtensionCaptureRequestSchema.parse({
        ...base,
        url: url + "#private-fragment",
        metadata: { ...base.metadata, url: "https://elsewhere.example/" },
        publicPageCaptureRequested: true,
        top: { data: "YQ==", width: 1, height: 1 },
      }),
    );
    expect(query).toHaveBeenCalledOnce();
    expect(query.mock.calls[0]![1]).toEqual([
      project,
      base.requestId,
      JSON.stringify({ url, widthPoints: 900, heightLimitPoints: 8000 }),
      "Example article",
      "This is an original public article",
    ]);
  });
});
