import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import {
  ExtensionCaptureRequestSchema,
  PageCaptureRequestSchema,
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

// Exercise the shipped content listener against compact DOM markup, not
// manually repaired strings. The synthetic range supplies ordinary layout
// rectangles; context extraction uses actual detached DOM clones.
async function chromeArticle(quote?: string) {
  const { document, Node, Element, HTMLElement } = parseHTML(
    `<html><head><title>Headline - Site Name</title><meta property="og:title" content="Headline"></head><body><article><h1>Headline</h1><p>By Example Author today</p><p>One two three four five six seven eight nine.</p><p>Previous end.</p><p id="target">Next selected phrase, which continues.</p><p>Afterward.</p><aside>Private sidebar</aside></article></body></html>`,
  );
  const target = document.querySelector("#target")!.firstChild!;
  const offset = quote ? target.textContent!.indexOf(quote) : 0;
  const range = {
    startContainer: target,
    endContainer: target,
    startOffset: offset,
    endOffset: offset + (quote?.length ?? 0),
    cloneRange() {
      return this;
    },
    getClientRects() {
      return [{ left: 10, top: 10, width: 100, height: 20 }];
    },
  };
  let listener!: (
    message: { type: string },
    sender: unknown,
    respond: (value: any) => void,
  ) => void;
  runInNewContext(
    readFileSync(
      new URL("../../../apps/chrome-extension/content.js", import.meta.url),
      "utf8",
    ),
    {
      URL,
      location: new URL(url),
      document,
      Node,
      Element,
      HTMLElement,
      performance: { timeOrigin: 1, getEntriesByType: () => [] },
      window: {
        innerWidth: 800,
        innerHeight: 600,
        scrollX: 0,
        scrollY: 0,
        getSelection: () => ({
          rangeCount: 1,
          isCollapsed: false,
          type: "Range",
          getRangeAt: () => range,
          toString: () => quote,
        }),
      },
      getComputedStyle: () => ({ overflowX: "visible", overflowY: "visible" }),
      chrome: {
        runtime: {
          onMessage: {
            addListener: (fn: typeof listener) => {
              listener = fn;
            },
          },
        },
      },
    },
  );
  const response = await new Promise<any>((resolve) =>
    listener(
      { type: quote ? "vera.capture.prepare-quote" : "vera.capture.page" },
      null,
      resolve,
    ),
  );
  expect(response.ok).toBe(true);
  return response.value;
}

const compactArticleWords =
  "Headline By Example Author today One two three four five six seven eight nine. Previous end. Next selected phrase, which continues. Afterward.";

async function queuedChromeArticle(quote?: string) {
  const core = await chromeArticle(quote);
  const query = vi.fn();
  await enqueueExtensionPublicPageCapture(
    { query },
    randomUUID(),
    ExtensionCaptureRequestSchema.parse({
      kind: quote ? "quote" : "page",
      requestId: randomUUID(),
      url: core.url,
      metadata: core.metadata,
      documentTitle: core.documentTitle,
      articleText: core.articleText,
      publicPageCaptureRequested: true,
      ...(quote && {
        quote: { text: core.text, surroundingWords: core.surroundingWords },
      }),
    }),
  );
  expect(query).toHaveBeenCalledOnce();
  const [, , serialized, title, sample] = query.mock.calls[0]![1];
  return {
    core,
    request: PageCaptureRequestSchema.parse(JSON.parse(serialized)),
    title,
    sample,
  };
}

describe("compact markup in actual Chrome content payload", () => {
  const captured = () => ({
    ...observation(compactArticleWords),
    title: "Headline - Site Name",
  });
  it("uses the exact document title without replacing Open Graph citation metadata", async () => {
    const { core, request, title, sample } = await queuedChromeArticle();
    expect(core.metadata.title).toBe("Headline");
    expect(title).toBe("Headline - Site Name");
    expect(assessPublicPageCapture(request, title, captured(), sample)).toEqual(
      { state: "matched" },
    );
    expect(
      assessPublicPageCapture(
        request,
        title,
        { ...captured(), title: "Different article - Site Name" },
        sample,
      ),
    ).toEqual({ state: "not_matching", reason: "different_page" });
  });
  it.each(["selected phrase", "Next selected phrase"])(
    "preserves paragraph context and punctuation for %s",
    async (quote) => {
      const { core, request, title } = await queuedChromeArticle(quote);
      expect(core.surroundingWords.before).toMatch(/Previous end\.\s+/u);
      expect(core.surroundingWords.before).not.toContain("end.Next");
      expect(core.surroundingWords.after).toMatch(
        /^, which continues\.\s+Afterward\./u,
      );
      const result = assessPublicPageCapture(request, title, captured());
      expect(result).toEqual({
        state: "matched",
        quoteAnchor: {
          piece: "top",
          start: quote.startsWith("Next") ? 16 : 17,
          end: 19,
        },
      });
    },
  );
  it("samples twelve distinct words rather than gluing the headline and byline", async () => {
    const { core, request, title, sample } = await queuedChromeArticle();
    expect(core.articleText).not.toContain("HeadlineBy");
    expect(core.articleText).not.toContain("Private sidebar");
    expect(sample).toBe(
      "Headline By Example Author today One two three four five six seven",
    );
    expect(assessPublicPageCapture(request, title, captured(), sample)).toEqual(
      { state: "matched" },
    );
  });
});
