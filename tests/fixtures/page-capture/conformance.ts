import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { renderPdfPage } from "@research-video/media/pdf-documents";
import {
  findCaptureQuote,
  type PageCaptureEngine,
  type PageCapturePiece,
  type PageCaptureInput,
} from "@research-video/contracts";
import { createPageCaptureCoordinator } from "@research-video/providers/page-capture";
import {
  captureFixtureUrl,
  lazyPictureMarker,
  type PageCaptureFixtureName,
} from "./pages.ts";

type Rect = PageCapturePiece["words"][number]["box"];

/** Inspect actual decoded colors in page-local PDF coordinates, regardless
 * of the native engine raster resolution or the PDF renderer's scale. */
async function pixels(bytes: Uint8Array, piece: PageCapturePiece) {
  const { data, info } = await sharp(Buffer.from(bytes))
    .flatten({ background: "white" })
    .removeAlpha()
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });
  const sx = info.width / piece.geometry.pageBox.width;
  const sy = info.height / piece.geometry.pageBox.height;
  return (
    box: Rect,
    predicate: (r: number, g: number, b: number) => boolean,
  ) => {
    let hits = 0;
    let count = 0;
    for (
      let y = Math.max(0, Math.floor(box.y * sy));
      y < Math.min(info.height, Math.ceil((box.y + box.height) * sy));
      y++
    ) {
      for (
        let x = Math.max(0, Math.floor(box.x * sx));
        x < Math.min(info.width, Math.ceil((box.x + box.width) * sx));
        x++
      ) {
        const i = (y * info.width + x) * info.channels;
        if (predicate(data[i]!, data[i + 1]!, data[i + 2]!)) hits++;
        count++;
      }
    }
    return hits / count;
  };
}
const dark = (r: number, g: number, b: number) => Math.max(r, g, b) < 220;
const blue = (r: number, g: number, b: number) => b > 150 && r < 100 && g < 100;

async function expectRegisteredContent(
  piece: PageCapturePiece,
  picture = false,
) {
  const png = await pixels(piece.png, piece);
  const pdf = await pixels(await renderPdfPage(piece.pdf, 1), piece);
  expect(piece.words.length).toBeGreaterThan(0);
  for (const { text, box } of piece.words) {
    const pngInk = png(box, dark);
    const pdfInk = pdf(box, dark);
    expect(pngInk, `PNG word ${text}`).toBeGreaterThan(0.02);
    expect(pdfInk, `PDF word ${text}`).toBeGreaterThan(0.02);
    expect(Math.abs(pngInk - pdfInk), `paired word ${text}`).toBeLessThan(0.35);
  }
  const blank = {
    x: piece.geometry.pageBox.width - 40,
    y: 30,
    width: 20,
    height: 20,
  };
  expect(png(blank, dark)).toBeLessThan(0.01);
  expect(pdf(blank, dark)).toBeLessThan(0.01);
  if (picture) {
    expect(png(lazyPictureMarker, blue)).toBeGreaterThan(0.8);
    expect(pdf(lazyPictureMarker, blue)).toBeGreaterThan(0.8);
  }
}

/** Every adapter runs the same fixture requests through the actual coordinator.
 * Real engines must supply their isolated fixture URL mapping and additionally
 * qualify visual registration against the corpus. The byte verifier defaults
 * to the production PDF/PNG inspection, independent of the engine. */
export function pageCaptureConformance(
  createEngine: () => PageCaptureEngine,
  fixtureUrl: (name: PageCaptureFixtureName) => string = captureFixtureUrl,
  verifyPiece?: (piece: PageCapturePiece) => Promise<void>,
) {
  describe("shared public page capture conformance", () => {
    const capture = async (
      name: PageCaptureFixtureName,
      quote?: PageCaptureInput["quote"],
    ) =>
      createPageCaptureCoordinator(
        [createEngine()],
        verifyPiece,
      )({
        url: fixtureUrl(name),
        widthPoints: 600,
        ...(quote ? { quote } : {}),
      });
    const captured = async (
      name: PageCaptureFixtureName,
      quote?: PageCaptureInput["quote"],
    ) => {
      const result = await capture(name, quote);
      expect(result.status).toBe("captured");
      if (result.status !== "captured") throw new Error("Fixture refused");
      expect(result.observation.top.geometry.pageIndex).toBe(1);
      return result.observation;
    };
    it("cuts the long article at 8000 points", async () => {
      const result = await captured("long");
      expect(result.top.geometry.pageBox.height).toBe(8000);
      expect(result.passage).toBeUndefined();
      await expectRegisteredContent(result.top);
      expect(
        findCaptureQuote(result.top.words, { text: "First element here" }),
      ).toHaveLength(1);
    });
    it("extends up to the required quote, then uses a separate piece for deep text", async () => {
      const mid = await captured("long", { text: "Middle marker" });
      expect(mid.top.geometry.pageBox.height).toBeGreaterThan(8000);
      expect(mid.top.geometry.pageBox.height).toBeLessThanOrEqual(14400);
      const deep = await captured("long", {
        text: "element",
        surroundingWords: { before: "Deep", after: "there" },
      });
      expect(deep.top.geometry.pageBox.height).toBe(8000);
      expect(deep.passage).toBeDefined();
      expect(
        findCaptureQuote(deep.passage!.words, {
          text: "element",
          surroundingWords: { before: "Deep", after: "there" },
        }),
      ).toHaveLength(1);
    });
    it("keeps sticky text once, lazy-picture content and the following article", async () => {
      const sticky = await captured("sticky");
      expect(
        findCaptureQuote(sticky.top.words, { text: "Sticky heading" }),
      ).toHaveLength(1);
      const lazy = await captured("lazy");
      expect(
        findCaptureQuote(lazy.top.words, { text: "Lazy picture" }),
      ).toHaveLength(1);
      const hero = await captured("full-height");
      expect(
        findCaptureQuote(hero.top.words, { text: "Following article" }),
      ).toHaveLength(1);
    });
    it("renders the deep quote in its local piece in both outputs", async () => {
      const deep = await captured("long", {
        text: "element",
        surroundingWords: { before: "Deep", after: "there" },
      });
      expect(deep.passage).toBeDefined();
      await expectRegisteredContent(deep.passage!);
    });
    it("renders the lazy picture marker and registers its word boxes in both outputs", async () => {
      const lazy = await captured("lazy");
      await expectRegisteredContent(lazy.top, true);
    });
    it("reports dismissed cookie walls and retains the article", async () => {
      const result = await captured("cookie-wall");
      expect(result.hidden).toContain("cookie_wall");
      expect(
        findCaptureQuote(result.top.words, { text: "Visible article" }),
      ).toHaveLength(1);
      expect(
        findCaptureQuote(result.top.words, { text: "Accept cookies" }),
      ).toHaveLength(0);
    });
    it("refuses blocked redirect and frame fixture cases", async () => {
      for (const fixture of ["blocked-redirect", "blocked-frame"] as const)
        expect(await capture(fixture)).toEqual({
          status: "refused",
          reason: "blocked_address",
        });
    });
  });
}
