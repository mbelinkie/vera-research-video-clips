import { describe, expect, it } from "vitest";
import {
  isDesktopResearchImageRead,
  readSavedPageRequest,
  SavedPageMaxPictureBytes,
  SavedPageMaxRequestBytes,
  SavedPageMaxWords,
  SavedPageMaxWordsBytes,
  type SavedPageRequest,
} from "./index.ts";

const word = {
  text: "word",
  x: 0,
  y: 0,
  width: 10,
  height: 10,
  before: "",
  paragraph: 0,
  rtl: false,
};
const page = (change: Partial<SavedPageRequest> = {}): SavedPageRequest => ({
  version: 1,
  viewportWidth: 1440,
  documentHeight: 9000,
  scale: 2,
  raster: { width: 2880, height: 16000 },
  strips: [
    { top: 0, height: 8000, data: "AAAA" },
    { top: 8000, height: 8000, data: "AAAA" },
  ],
  paragraphs: [{ rtl: false }],
  words: [word],
  warnings: [],
  ...change,
});
const reason = (value: unknown) => {
  const result = readSavedPageRequest(value);
  return result.status === "refused" ? result.reason : "accepted";
};

describe("a saved page's rules", () => {
  it("accepts every browser zoom on common screens, with the page's own scale", () => {
    // Zoom steps from #905, on 1366, 3024, 3456 and 5120 pixel wide screens.
    for (const zoom of [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 2])
      for (const [pixels, density] of [
        [1366, 1],
        [3024, 2],
        [3456, 2],
        [5120, 2],
      ] as const) {
        const scale = density * zoom;
        const height = Math.floor(25_000_000 / pixels / 10);
        expect(
          reason(
            page({
              scale,
              viewportWidth: Math.floor(pixels / scale),
              raster: { width: pixels, height },
              strips: [{ top: 0, height, data: "AAAA" }],
            }),
          ),
          `${pixels}px at ${zoom}`,
        ).toBe("accepted");
      }
  });

  it("keeps the 25 megapixel limit for each strip", () => {
    const strip = (height: number) =>
      page({
        viewportWidth: 5000,
        scale: 1,
        raster: { width: 5000, height },
        strips: [{ top: 0, height, data: "AAAA" }],
      });
    expect(reason(strip(5000))).toBe("accepted");
    expect(reason(strip(5001))).toBe("too_much_data");
  });

  it("refuses a gap, an overlap, a missing last strip and no strips", () => {
    const strips = page().strips;
    expect(reason(page({ strips: [strips[1]!] }))).toBe("missing_strip");
    expect(reason(page({ strips: [strips[0]!] }))).toBe("missing_strip");
    expect(reason(page({ strips: [] }))).toBe("missing_strip");
    expect(
      reason(page({ strips: [strips[0]!, { ...strips[1]!, top: 7999 }] })),
    ).toBe("wrong_size");
    expect(
      reason(page({ strips: [strips[0]!, { ...strips[1]!, height: 8001 }] })),
    ).toBe("wrong_size");
    expect(
      reason(page({ strips: [strips[0]!, { ...strips[1]!, height: 0.5 }] })),
    ).toBe("invalid");
  });

  it("refuses a scale that doesn't match the picture", () => {
    expect(reason(page({ scale: 1 }))).toBe("wrong_size");
    expect(reason(page({ viewportWidth: 1430 }))).toBe("wrong_size");
  });

  it("refuses words past any edge but allows two-decimal rounding", () => {
    const at = (change: object) =>
      reason(page({ words: [{ ...word, ...change }] }));
    expect(at({ x: 1430.01, y: 7990.01 })).toBe("accepted");
    expect(at({ x: 1430.02 })).toBe("word_outside_page");
    expect(at({ y: 7990.02 })).toBe("word_outside_page");
    expect(at({ x: -1 })).toBe("invalid");
    expect(at({ width: 0 })).toBe("invalid");
  });

  it("refuses text that can't be stored exactly, and a broken paragraph order", () => {
    const words = (...changes: object[]) =>
      reason(
        page({ words: changes.map((change) => ({ ...word, ...change })) }),
      );
    for (const text of ["", "two words", "\ud800", "a\0b"])
      expect(words({ text })).toBe("invalid");
    expect(words({ before: "x" })).toBe("invalid");
    expect(words({ before: "\n\u200b\t" })).toBe("accepted");
    expect(words({ paragraph: 1 })).toBe("invalid");
    expect(words({}, { paragraph: 2 })).toBe("invalid");
    expect(reason(page({ paragraphs: [] }))).toBe("invalid");
    expect(reason(page({ paragraphs: [], words: [] }))).toBe("accepted");
  });

  it("refuses too many words, strips or bytes as too much, not as unreadable", () => {
    expect(
      reason(page({ words: Array(SavedPageMaxWords + 1).fill(word) })),
    ).toBe("too_much_data");
    const usual = { text: "usually", before: " ", x: 1234.56, y: 7654.32 };
    expect(
      reason(
        page({
          words: Array(SavedPageMaxWords).fill({
            ...word,
            ...usual,
            width: 45.67,
            height: 21.12,
          }),
        }),
      ),
    ).toBe("accepted");
    expect(
      reason(
        page({ words: Array(60_000).fill({ ...word, text: "é".repeat(60) }) }),
      ),
    ).toBe("too_much_data");
    const full = "A".repeat(
      4 * Math.ceil(SavedPageMaxPictureBytes / 2 / 3) + 8,
    );
    const strips = page().strips.map((strip) => ({ ...strip, data: full }));
    expect(reason(page({ strips }))).toBe("too_much_data");
    expect(reason(page({ strips: Array(41).fill(page().strips[0]) }))).toBe(
      "too_much_data",
    );
    // Every page within the limits fits in one request.
    expect(SavedPageMaxRequestBytes).toBeGreaterThan(
      (SavedPageMaxPictureBytes * 4) / 3 + SavedPageMaxWordsBytes,
    );
  });

  it("lets the desktop app show a strip and nothing around it", () => {
    const base = `/api/projects/${crypto.randomUUID()}/saved-pages/${crypto.randomUUID()}`;
    expect(isDesktopResearchImageRead(`${base}/strips/12`)).toBe(true);
    expect(isDesktopResearchImageRead(`${base}/words`)).toBe(false);
    expect(isDesktopResearchImageRead(`${base}/strips/12/x`)).toBe(false);
  });
});
