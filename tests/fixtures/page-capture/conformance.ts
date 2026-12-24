import { describe, expect, it } from "vitest";
import {
  findCaptureQuote,
  type PageCaptureEngine,
  type PageCapturePiece,
  type PageCaptureInput,
} from "@research-video/contracts";
import { createPageCaptureCoordinator } from "@research-video/providers/page-capture";
import { captureFixtureUrl, type PageCaptureFixtureName } from "./pages.ts";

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
