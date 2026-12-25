import { expect, it } from "vitest";
import { MaxPdfBytes } from "@research-video/contracts";
import {
  firstPdfLine,
  pdfFixture,
} from "../../../tests/fixtures/pdf-document.ts";
import { inspectPdfPage, pdfProcessor } from "./pdf-documents.ts";

it("reads the real multi-page fixture without changing the original bytes", async () => {
  const bytes = pdfFixture();
  const original = Buffer.from(bytes);
  expect(await pdfProcessor.validate(bytes)).toBe(3);
  expect(bytes).toEqual(original);
});
it("rejects malformed and oversized input", async () => {
  await expect(
    pdfProcessor.validate(Buffer.from("%PDF-1.7\ninvalid")),
  ).rejects.toMatchObject({ code: "invalid_pdf" });
  await expect(
    pdfProcessor.validate(new Uint8Array(MaxPdfBytes + 1)),
  ).rejects.toMatchObject({ code: "invalid_pdf" });
});

it.each([8000, 14400] as const)(
  "renders a tall synthetic page (%i points) as a bounded readable PNG",
  async (height) => {
    const bytes = await pdfProcessor.renderPage(
      pdfFixture(firstPdfLine, false, height),
      1,
    );
    const png = Buffer.from(bytes);
    expect(png.subarray(0, 8)).toEqual(
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    );
    const width = png.readUInt32BE(16);
    const pictureHeight = png.readUInt32BE(20);
    expect(width).toBeGreaterThanOrEqual(700);
    expect(pictureHeight).toBeGreaterThan(2560);
    expect(width * pictureHeight).toBeLessThanOrEqual(5_010_000);
    expect(width / pictureHeight).toBeCloseTo(1440 / height, 3);
    expect(png.byteLength).toBeLessThanOrEqual(MaxPdfBytes);
  },
);

it("qualifies only exact full zero-origin native pages with uniform registration", async () => {
  const qualified = pdfFixture(
    undefined,
    false,
    undefined,
    undefined,
    "qualified",
  );
  expect(await inspectPdfPage(qualified, 1)).toEqual({
    width: 400,
    height: 500,
    rasterWidth: 2000,
    rasterHeight: 2500,
  });
  // The existing five-million-pixel cap, not the longest edge, limits
  // this fixture. The registration must agree with the actual PNG.
  const png = Buffer.from(await pdfProcessor.renderPage(qualified, 1));
  expect(png.readUInt32BE(16)).toBe(2000);
  expect(png.readUInt32BE(20)).toBe(2500);
  expect(await inspectPdfPage(qualified, 2)).toBeNull();
  expect(await inspectPdfPage(pdfFixture(), 1)).toBeNull(); // rounded registration
  expect(
    await inspectPdfPage(
      pdfFixture(undefined, false, undefined, undefined, "cropped"),
      1,
    ),
  ).toBeNull();
  expect(
    await inspectPdfPage(
      pdfFixture(undefined, false, undefined, undefined, "nondefault-unit"),
      1,
    ),
  ).toBeNull();
}, 30_000);
