import { describe, expect, it, vi } from "vitest";
import {
  PageCaptureLimits,
  type PageCaptureEngine,
  type PageCapturePiece,
} from "@research-video/contracts";
import { createPageCaptureCoordinator } from "./page-capture.ts";
import {
  fakePageCaptureEngine,
  fixturePdf,
  fixturePng,
} from "../../../tests/fixtures/page-capture/engines/fake/index.ts";
import { pageCaptureConformance } from "../../../tests/fixtures/page-capture/conformance.ts";
import { captureFixtureUrl } from "../../../tests/fixtures/page-capture/pages.ts";

// Deterministic unit fixture verification; the real independent byte verifier
// has its own media test and is the default for every real adapter.
const verifyFixture = async (piece: PageCapturePiece) => {
  expect(Buffer.from(piece.pdf)).toEqual(
    fixturePdf(piece.geometry.pageBox.width, piece.geometry.pageBox.height),
  );
  expect(Buffer.from(piece.png)).toEqual(
    fixturePng(piece.rasterWidth, piece.rasterHeight),
  );
};
pageCaptureConformance(fakePageCaptureEngine, captureFixtureUrl, verifyFixture);

describe("capture coordinator", () => {
  const input = { url: captureFixtureUrl("cookie-wall"), widthPoints: 600 };
  const unavailable: PageCaptureEngine = {
    name: "unavailable",
    version: "1",
    available: () => false,
    capture: vi.fn(),
  };
  it("selects the first supported engine, and does not retry a refusal", async () => {
    const fake = fakePageCaptureEngine();
    const capture = createPageCaptureCoordinator(
      [unavailable, fake],
      verifyFixture,
    );
    expect(await capture(input)).toMatchObject({
      status: "captured",
      engine: { name: "fixture", version: "1" },
    });
    expect(unavailable.capture).not.toHaveBeenCalled();
    const refused: PageCaptureEngine = {
      ...fake,
      capture: async () => ({ status: "refused", reason: "page_refused" }),
    };
    const next = { ...fake, capture: vi.fn(fake.capture) };
    expect(
      await createPageCaptureCoordinator([refused, next], verifyFixture)(input),
    ).toEqual({ status: "refused", reason: "page_refused" });
    expect(next.capture).not.toHaveBeenCalled();
  });
  it("reports no available engine and rejects mismatched bytes", async () => {
    expect(
      await createPageCaptureCoordinator([unavailable], verifyFixture)(input),
    ).toEqual({ status: "refused", reason: "engine_unavailable" });
    const fake = fakePageCaptureEngine();
    expect(
      await createPageCaptureCoordinator([fake], async () => {
        throw new Error("bad bytes");
      })(input),
    ).toEqual({ status: "refused", reason: "page_refused" });
  });
  it("times out and keeps its lane occupied until the old engine settles", async () => {
    vi.useFakeTimers();
    try {
      let finish!: (value: {
        status: "refused";
        reason: "page_refused";
      }) => void;
      let signal: AbortSignal | undefined;
      const engine: PageCaptureEngine = {
        name: "slow",
        version: "1",
        available: () => true,
        capture: async (_request, context) => {
          signal = context.signal;
          expect(context.limits).toBe(PageCaptureLimits);
          return new Promise((resolve) => {
            finish = resolve;
          });
        },
      };
      const capture = createPageCaptureCoordinator([engine], verifyFixture);
      const pending = capture(input);
      await vi.advanceTimersByTimeAsync(PageCaptureLimits.wallMs);
      expect(await pending).toEqual({ status: "refused", reason: "timed_out" });
      expect(signal?.aborted).toBe(true);
      expect(await capture(input)).toEqual({
        status: "refused",
        reason: "engine_unavailable",
      });
      finish({ status: "refused", reason: "page_refused" });
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
