import { describe, expect, it } from "vitest";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { pdfFixture } from "../../../tests/fixtures/pdf-document.ts";
import {
  advanceMatch,
  collectPdfPages,
  currentPdfSearchResult,
  groupKeywordMatches,
  indexPage,
  matchItemRanges,
  pageMatches,
  samePdfTextItems,
  scanPdfMatches,
  type PdfTextDocument,
  type PdfTextItem,
} from "./pdf-search-index.ts";

const item = (str: string, hasEOL = false): PdfTextItem => ({ str, hasEOL });
const page = (number: number, text: string) => indexPage(number, [item(text)]);
const immediate = async () => {};
function fakeDocument(
  count: number,
  read: (number: number) => Promise<PdfTextItem[]>,
): PdfTextDocument {
  return {
    numPages: count,
    async getPage(number) {
      const items = await read(number);
      return {
        streamTextContent(options) {
          expect(options).toEqual({ disableNormalization: true });
          return new ReadableStream({
            start(controller) {
              controller.enqueue({ items });
              controller.close();
            },
          });
        },
      };
    },
  };
}

describe("PDF search index", () => {
  it("matches in physical page order, wraps, and never crosses pages", () => {
    const pages = [
      page(1, "Storm surge. Storm surge"),
      page(2, ""),
      page(3, "Storm surge"),
      page(4, "storm"),
      page(5, "surge"),
    ];
    expect(pageMatches(pages, "storm surge", "keyword")).toEqual([
      { page: 1, start: 0, end: 12 },
      { page: 1, start: 13, end: 24 },
      { page: 3, start: 0, end: 11 },
    ]);
    expect(pageMatches(pages, "storm sur", "find")).toHaveLength(3);
    expect(pageMatches(pages, "storm sur", "keyword")).toHaveLength(0);
    expect(advanceMatch(3, 2, 1)).toBe(0);
    expect(advanceMatch(3, 0, -1)).toBe(2);
    expect(advanceMatch(3, undefined, -1)).toBe(2);
    expect(advanceMatch(3, undefined, 1)).toBe(0);
    expect(advanceMatch(0, undefined, 1)).toBeUndefined();
  });

  it("finds the end of the first word, the start of the last, and any part of a single word", () => {
    const pages = [page(1, "Sea-level rise. Levels rising; level, then rise")];
    const found = (query: string) =>
      pageMatches(pages, query, "find").map(({ start, end }) => [start, end]);
    expect(found("level rise")).toEqual([[0, 15]]);
    expect(found("sea-level ris")).toEqual([[0, 15]]);
    expect(found("evel")).toEqual([
      [0, 9],
      [16, 22],
      [31, 37],
    ]);
    expect(found("level then ri")).toEqual([[31, 47]]);
    expect(found("levels then rise")).toEqual([]);
    // One character on its own still means the start of a word.
    expect(found("e")).toEqual([]);
    // Keywords stay whole words.
    expect(pageMatches(pages, "level rise", "keyword")).toEqual([]);
  });

  it("counts a keyword's other phrases under the keyword, once for each place", async () => {
    const index = {
      pages: [
        page(1, "Storm surge, then a surge. Storm surge"),
        page(2, "Tidal flood"),
      ],
      noTextPages: [],
      unavailablePages: [],
    };
    const keywords = [
      {
        label: "Coastal flooding",
        phrases: ["Coastal flooding", "Storm surge"],
      },
      { label: "Surge", phrases: ["Surge", "Storm surge", "Tidal flood"] },
      { label: "Heat", phrases: ["Heat", "Hot day"] },
    ];
    const found = await scanPdfMatches(
      index,
      keywords.flatMap(({ phrases }) => phrases),
      "keyword",
      new AbortController().signal,
      immediate,
    );
    const grouped = groupKeywordMatches(found, keywords);
    expect([...grouped.keys()]).toEqual(["Coastal flooding", "Surge", "Heat"]);
    expect(grouped.get("Coastal flooding")).toEqual([
      { page: 1, start: 0, end: 12 },
      { page: 1, start: 27, end: 38 },
    ]);
    expect(grouped.get("Surge")).toEqual([
      { page: 1, start: 0, end: 12 },
      { page: 1, start: 20, end: 26 },
      { page: 1, start: 27, end: 38 },
      { page: 2, start: 0, end: 11 },
    ]);
    expect(grouped.get("Heat")).toEqual([]);
  });

  it("maps split words, marked content, empty items, EOL and partial item offsets", () => {
    const indexed = indexPage(7, [
      item("A storm"),
      { type: "beginMarkedContent" },
      item(""),
      item(" surge fin"),
      item("ding.", true),
      { type: "endMarkedContent" },
      item("Next line"),
    ]);
    expect(indexed.kind).toBe("text");
    if (indexed.kind !== "text") throw new Error("Expected text");
    expect(indexed.text).toBe("A storm surge finding.\nNext line");
    const matches = pageMatches([indexed], "finding next", "find");
    expect(matches).toEqual([{ page: 7, start: 14, end: 27 }]);
    expect(matchItemRanges(indexed, matches[0]!)).toEqual([
      { item: 2, start: 7, end: 10 },
      { item: 3, start: 0, end: 5 },
      { item: 4, start: 0, end: 4 },
    ]);
    expect(
      samePdfTextItems(indexed, [
        "A storm",
        "",
        " surge fin",
        "ding.",
        "Next line",
      ]),
    ).toBe(true);
    expect(
      samePdfTextItems(indexed, [
        "A storm",
        " surge fin",
        "ding.",
        "Next line",
      ]),
    ).toBe(false);
    expect(
      samePdfTextItems(indexed, [
        "A storm",
        "",
        " surge fin",
        "Ding.",
        "Next line",
      ]),
    ).toBe(false);
    expect(matchItemRanges(indexed, { ...matches[0]!, page: 8 })).toEqual([]);
    expect(matchItemRanges(indexed, { ...matches[0]!, end: 999 })).toEqual([]);
  });

  it("normalizes comparison only, not ligature, combining or surrogate offsets", () => {
    const indexed = indexPage(2, [item("😀 ca"), item("fe\u0301 ﬁnding —")]);
    expect(pageMatches([indexed], "CAFÉ finding", "keyword")).toEqual([
      { page: 2, start: 3, end: 15 },
    ]);
    const [match] = pageMatches([indexed], "finding", "find");
    expect(matchItemRanges(indexed, match!)).toEqual([
      { item: 1, start: 4, end: 10 },
    ]);
    expect(pageMatches([indexed], "—", "keyword")).toEqual([]);
    expect(pageMatches([indexed], "—", "find")).toEqual([]);
    expect(pageMatches([indexed], "  ", "find")).toEqual([]);
  });

  it("preserves failure versus image-only and reports an oversized page honestly", async () => {
    const pdf = fakeDocument(4, async (number) => {
      if (number === 2) throw new Error("unavailable");
      return [
        item(
          number === 1 ? "finding" : number === 3 ? "  " : "x".repeat(200_001),
        ),
      ];
    });
    const progress: number[] = [];
    const index = await collectPdfPages(
      pdf,
      new AbortController().signal,
      ({ completed, total }) => {
        expect(total).toBe(4);
        progress.push(completed);
      },
      immediate,
    );
    expect(index.pages.map((p) => p.kind)).toEqual([
      "text",
      "unavailable",
      "no-text",
      "unavailable",
    ]);
    expect(index.noTextPages).toEqual([3]);
    expect(index.unavailablePages).toEqual([2, 4]);
    expect(index.pages[3]).toEqual({
      page: 4,
      kind: "unavailable",
      reason: "limit",
    });
    expect(progress).toEqual([1, 2, 3, 4]);
    expect(pageMatches(index.pages, "finding", "find")).toHaveLength(1);
  });

  it("does not publish a late getPage or start more work after abort", async () => {
    const controller = new AbortController();
    let started = 0;
    const pdf = fakeDocument(300, async () => {
      started++;
      controller.abort();
      return [item("late result")];
    });
    const progress: number[] = [];
    await expect(
      collectPdfPages(
        pdf,
        controller.signal,
        (p) => progress.push(p.completed),
        immediate,
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(started).toBe(1);
    expect(progress).toEqual([]);
  });

  it("cancels an in-flight text stream, without publishing the old page", async () => {
    const controller = new AbortController();
    let cancelCount = 0;
    let cancelReason: unknown;
    let startRead!: () => void;
    const reading = new Promise<void>((resolve) => {
      startRead = resolve;
    });
    const pdf: PdfTextDocument = {
      numPages: 2,
      async getPage() {
        return {
          streamTextContent() {
            return new ReadableStream({
              pull() {
                startRead();
              },
              cancel(reason) {
                cancelReason = reason;
                cancelCount++;
              },
            });
          },
        };
      },
    };
    const progress: number[] = [];
    const task = collectPdfPages(
      pdf,
      controller.signal,
      (p) => progress.push(p.completed),
      immediate,
    );
    await reading;
    controller.abort();
    await expect(task).rejects.toMatchObject({ name: "AbortError" });
    expect(cancelCount).toBe(1);
    expect(cancelReason).toBeInstanceOf(Error);
    expect(progress).toEqual([]);
  });

  it("cancels an oversized live text stream with a PDF.js-compatible reason", async () => {
    const cancellationReasons: unknown[] = [];
    const pdf: PdfTextDocument = {
      numPages: 1,
      async getPage() {
        return {
          streamTextContent() {
            return new ReadableStream({
              start(controller) {
                controller.enqueue({ items: [item("x".repeat(200_001))] });
              },
              cancel(reason) {
                cancellationReasons.push(reason);
              },
            });
          },
        };
      },
    };
    const index = await collectPdfPages(
      pdf,
      new AbortController().signal,
      () => {},
      immediate,
    );
    expect(index.pages).toEqual([
      { page: 1, kind: "unavailable", reason: "limit" },
    ]);
    expect(cancellationReasons).toHaveLength(1);
    expect(cancellationReasons[0]).toBeInstanceOf(Error);
  });

  it("indexes 300 fake pages serially, yielding and checking exact whole-PDF totals", async () => {
    let active = 0;
    let highWater = 0;
    let pauses = 0;
    const progress: number[] = [];
    const pdf = fakeDocument(300, async (number) => {
      highWater = Math.max(highWater, ++active);
      await Promise.resolve();
      active--;
      return [item(number % 10 === 0 ? "" : "storm surge finding finding")];
    });
    const index = await collectPdfPages(
      pdf,
      new AbortController().signal,
      (p) => progress.push(p.completed),
      async () => {
        pauses++;
      },
    );
    expect(highWater).toBe(1);
    expect(pauses).toBe(300);
    expect(progress).toEqual(Array.from({ length: 300 }, (_, i) => i + 1));
    expect(index.noTextPages).toEqual(
      Array.from({ length: 30 }, (_, i) => (i + 1) * 10),
    );
    expect(index.unavailablePages).toEqual([]);
    const queries = [
      "storm surge",
      "finding",
      "absent",
      ...Array.from({ length: 27 }, (_, i) => "missing " + i),
    ];
    let scans = 0;
    const results = await scanPdfMatches(
      index,
      queries,
      "keyword",
      new AbortController().signal,
      async () => {
        scans++;
      },
    );
    expect(scans).toBeGreaterThan(1);
    expect(results.size).toBe(30);
    expect(results.get("storm surge")).toHaveLength(270);
    expect(results.get("finding")).toHaveLength(540);
    expect(results.get("absent")).toEqual([]);
    expect(results.get("finding")?.at(-1)?.page).toBe(299);
    const controller = new AbortController();
    await expect(
      scanPdfMatches(
        index,
        ["finding"],
        "find",
        controller.signal,
        async () => {
          controller.abort();
        },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("suppresses old source, document, access-scope, and query results at render time", () => {
    const document = fakeDocument(1, async () => []);
    const identity = {
      document,
      scope: "project/source/v1/digest/user/viewer",
    };
    const result = { identity, revision: '["first"]', value: ["first match"] };
    expect(currentPdfSearchResult(result, identity, '["first"]')).toEqual([
      "first match",
    ]);
    expect(
      currentPdfSearchResult(result, identity, '["second"]'),
    ).toBeUndefined();
    expect(
      currentPdfSearchResult(
        result,
        { ...identity, scope: "project/source/v2/digest/user/viewer" },
        '["first"]',
      ),
    ).toBeUndefined();
    expect(
      currentPdfSearchResult(
        result,
        { ...identity, scope: "project/source/v1/digest/user/editor" },
        '["first"]',
      ),
    ).toBeUndefined();
    expect(
      currentPdfSearchResult(
        result,
        { ...identity, document: fakeDocument(1, async () => []) },
        '["first"]',
      ),
    ).toBeUndefined();
    expect(
      currentPdfSearchResult(result, undefined, '["first"]'),
    ).toBeUndefined();
  });

  it("extracts the existing actual PDF fixture, including a rotated page and no-text page", async () => {
    const loading = getDocument({
      data: new Uint8Array(pdfFixture()),
      useSystemFonts: true,
    });
    try {
      const pdf = await loading.promise;
      const index = await collectPdfPages(
        pdf,
        new AbortController().signal,
        () => {},
        immediate,
      );
      const hits = pageMatches(index.pages, "finding", "keyword");
      expect(hits.map((hit) => hit.page)).toEqual([1, 1, 2]);
      expect(index.noTextPages).toEqual([3]);
      expect(index.unavailablePages).toEqual([]);
      const rotated = await pdf.getPage(2);
      expect(rotated.rotate).toBe(90);
      for (const number of [1, 2]) {
        const proxy = await pdf.getPage(number);
        const content = await proxy.getTextContent({
          disableNormalization: true,
        });
        const strings = content.items.flatMap((entry) =>
          "str" in entry ? [entry.str] : [],
        );
        const indexed = index.pages[number - 1]!;
        expect(samePdfTextItems(indexed, strings)).toBe(true);
        for (const hit of hits.filter((entry) => entry.page === number)) {
          expect(
            matchItemRanges(indexed, hit)
              .map(({ item, start, end }) => strings[item]!.slice(start, end))
              .join(""),
          ).toMatch(/^finding\.?$/);
        }
      }
    } finally {
      await loading.destroy();
    }
  });
});

it("does not extract a page explicitly opened without preparation", async () => {
  const read: number[] = [];
  const pdf = fakeDocument(3, async (number) => {
    read.push(number);
    return [item("finding")];
  });
  const index = await collectPdfPages(
    pdf,
    new AbortController().signal,
    () => {},
    immediate,
    new Set([2]),
  );
  expect(read).toEqual([1, 3]);
  expect(index.pages[1]).toEqual({
    page: 2,
    kind: "unavailable",
    reason: "skipped",
  });
  expect(index.unavailablePages).toEqual([2]);
  expect(index.noTextPages).toEqual([]);
  expect(
    pageMatches(index.pages, "finding", "find").map((m) => m.page),
  ).toEqual([1, 3]);
});
