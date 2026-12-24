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

it("keeps the observed word distinct from the selectable PDF text layer", async () => {
  const result = await fakePageCaptureEngine().capture(
    PageCaptureRequestSchema.parse({
      url: captureFixtureUrl("long"),
      widthPoints: 600,
    }),
    { signal: new AbortController().signal, limits: PageCaptureLimits },
  );
  if (result.status !== "captured") throw new Error("fixture refused");
  const piece = result.observation.top;
  expect(piece.words.map(({ text }) => text)).toContain("element");
  expect(piece.words.map(({ text }) => text)).not.toContain("e0ement");
  expect(Buffer.from(piece.pdf).toString("latin1")).toContain("(e0ement) Tj");
  expect(Buffer.from(piece.pdf).toString("latin1")).not.toContain(
    "(element) Tj",
  );
});
