import { describe, expect, it } from "vitest";
import {
  recognizedPdfWords,
  retainRecognizedPdfPage,
} from "./pdf-ocr-model.ts";
import {
  indexPage,
  pageMatches,
  withRecognizedPdfPages,
} from "./pdf-search-index.ts";
import { pdfQuoteFromSelection } from "./pdf-selection.ts";

const rows = [
  "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
  "5\t1\t1\t1\t1\t1\t10\t20\t30\t10\t99\tScanned",
  "5\t1\t1\t1\t1\t2\t45\t20\t40\t10\t98\tevidence",
  "5\t1\t1\t1\t2\t1\t10\t40\t30\t10\t97\tToday",
];
const tsv = rows.join("\n");
describe("scanned page recognition", () => {
  it("keeps word order, line breaks and normalized physical geometry", () => {
    const words = recognizedPdfWords(tsv, 100, 100);
    expect(words).toEqual([
      {
        str: "Scanned ",
        hasEOL: false,
        x: 0.1,
        y: 0.2,
        width: 0.3,
        height: 0.1,
      },
      {
        str: "evidence",
        hasEOL: true,
        x: 0.45,
        y: 0.2,
        width: 0.4,
        height: 0.1,
      },
      { str: "Today", hasEOL: true, x: 0.1, y: 0.4, width: 0.3, height: 0.1 },
    ]);
    expect(recognizedPdfWords(tsv, 100, 100)).toEqual(words);
  });
  it("rejects no-text, invalid geometry and oversized output", () => {
    expect(() => recognizedPdfWords(rows[0]!, 100, 100)).toThrow();
    expect(() =>
      recognizedPdfWords(tsv.replace("\t45\t20", "\t95\t20"), 100, 100),
    ).toThrow();
    expect(() =>
      recognizedPdfWords(tsv.replace("\t10\t20", "\t-1\t20"), 100, 100),
    ).toThrow();
    expect(() => recognizedPdfWords(tsv, 0, 100)).toThrow();
    expect(() => recognizedPdfWords("x".repeat(4_000_001), 100, 100)).toThrow(
      "Invalid recognized page.",
    );
  });
  it("adds only image-only pages to Find and keyword matches, keeping native pages and misses", () => {
    const words = recognizedPdfWords(tsv, 100, 100);
    const native = indexPage(1, [{ str: "Native", hasEOL: false }]);
    const blank = indexPage(2, []);
    const index = {
      pages: [
        native,
        blank,
        indexPage(3, []),
        { page: 4, kind: "unavailable" as const, reason: "limit" as const },
      ],
      noTextPages: [2, 3],
      unavailablePages: [4],
    };
    const merged = withRecognizedPdfPages(
      index,
      new Map([
        [1, words],
        [2, words],
        [4, words],
      ]),
    );
    expect(merged.pages[0]).toBe(native);
    expect(merged.noTextPages).toEqual([3]);
    expect(merged.unavailablePages).toEqual([4]);
    expect(merged.pages[3]).toBe(index.pages[3]);
    expect(index.noTextPages).toEqual([2, 3]);
    expect(pageMatches(merged.pages, "Scanned evidence", "find")).toEqual([
      { page: 2, start: 0, end: 16 },
    ]);
    expect(pageMatches(merged.pages, "Scanned evidence", "keyword")).toEqual([
      { page: 2, start: 0, end: 16 },
    ]);
  });
  it("rejects excessive session retention without changing previously retained pages", () => {
    const word = recognizedPdfWords(tsv, 100, 100)[0]!;
    const words = Array.from({ length: 25_000 }, () => word);
    const pages = new Map([1, 2, 3, 4].map((page) => [page, words]));
    expect(() => retainRecognizedPdfPage(pages, 5, [word])).toThrow(
      "session limit",
    );
    expect(pages.size).toBe(4);
    expect(retainRecognizedPdfPage(pages, 4, words).size).toBe(4);
  });
  it("retains separate pages and uses the existing quote geometry contract", () => {
    const words = recognizedPdfWords(tsv, 100, 100);
    const first = retainRecognizedPdfPage(new Map(), 2, words);
    const second = retainRecognizedPdfPage(first, 3, words);
    expect([...first.keys()]).toEqual([2]);
    expect([...second.keys()]).toEqual([2, 3]);
    expect(
      pdfQuoteFromSelection(
        2,
        { left: 0, top: 0, right: 100, bottom: 100 },
        "Scanned evidence",
        [
          { left: 10, top: 20, right: 40, bottom: 30 },
          { left: 45, top: 20, right: 85, bottom: 30 },
        ],
      ),
    ).toEqual({
      text: "Scanned evidence",
      highlight: {
        page: 2,
        rectangles: [
          { x: 0.1, y: 0.2, width: 0.3, height: 0.1 },
          { x: 0.45, y: 0.2, width: 0.4, height: 0.1 },
        ],
      },
    });
  });
});
