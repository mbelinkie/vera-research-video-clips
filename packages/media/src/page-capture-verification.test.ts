import { expect, it } from "vitest";
import { PageCaptureRequestSchema } from "@research-video/contracts";
import {
  fakePageCaptureEngine,
  fixturePdf,
} from "../../../tests/fixtures/page-capture/engines/fake/index.ts";
import { captureFixtureUrl } from "../../../tests/fixtures/page-capture/pages.ts";
import { PageCaptureLimits } from "@research-video/contracts";
import { verifyPageCapturePiece } from "./page-capture-verification.ts";
import { pdfFixture } from "../../../tests/fixtures/pdf-document.ts";
it("independently decodes a real one-page fixture pair and refuses mismatched geometry or multiple pages", async () => {
  const result = await fakePageCaptureEngine().capture(
    PageCaptureRequestSchema.parse({
      url: captureFixtureUrl("cookie-wall"),
      widthPoints: 600,
    }),
    { signal: new AbortController().signal, limits: PageCaptureLimits },
  );
  if (result.status !== "captured") throw new Error("fixture refused");
  const piece = result.observation.top;
  await expect(verifyPageCapturePiece(piece)).resolves.toBeUndefined();
  await expect(
    verifyPageCapturePiece({ ...piece, pdf: fixturePdf(600, 402) }),
  ).rejects.toThrow();
  await expect(
    verifyPageCapturePiece({ ...piece, pdf: pdfFixture() }),
  ).rejects.toThrow();
  await expect(
    verifyPageCapturePiece({ ...piece, rasterHeight: 201 }),
  ).rejects.toThrow();
});
