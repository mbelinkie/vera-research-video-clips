import { expect, it } from "vitest";
import { MaxPdfBytes } from "@research-video/contracts";
import {
  firstPdfLine,
  pdfFixture,
  restrictedPdfFixture,
  scannedPdfFixture,
} from "../../../tests/fixtures/pdf-document.ts";
import {
  inspectPdfPage,
  preparePdfPage,
  pdfProcessor,
} from "./pdf-documents.ts";

it("reads the real multi-page fixture without changing the original bytes", async () => {
  const bytes = pdfFixture();
  const original = Buffer.from(bytes);
  expect(await pdfProcessor.validate(bytes)).toBe(3);
  expect(bytes).toEqual(original);
});
it("imports a permission-restricted PDF with encrypted object streams", async () => {
  const bytes = restrictedPdfFixture();
  const original = Buffer.from(bytes);
  expect(await pdfProcessor.validate(bytes)).toBe(3);
  expect(bytes).toEqual(original);
  const png = Buffer.from(await pdfProcessor.renderPage(bytes, 1));
  expect(png.subarray(0, 8)).toEqual(
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  );
  expect(png.readUInt32BE(16)).toBe(2000);
  expect(png.readUInt32BE(20)).toBe(2500);
  // Even this otherwise qualifying geometry cannot be registered natively.
  expect(await inspectPdfPage(bytes, 1)).toBeNull();
  expect(bytes).toEqual(original);
}, 30_000);

it("still refuses PDFs requiring a user password", async () => {
  await expect(
    pdfProcessor.validate(restrictedPdfFixture("user-password")),
  ).rejects.toMatchObject({
    code: "invalid_pdf",
    statusCode: 422,
    message: "Password-protected PDFs cannot be imported.",
  });
});

it.each([
  { label: "direct", options: {}, page: 1 },
  { label: "later page", options: { leadingBlank: true }, page: 2 },
  {
    label: "nested form",
    options: { leadingBlank: true, nestedForm: true },
    page: 2,
  },
  {
    label: "inherited resources",
    options: { inheritedResources: true },
    page: 1,
  },
])(
  "refuses a 600 dpi letter scan ($label) at import and names page $page",
  async ({ options, page }) => {
    const bytes = scannedPdfFixture(600, options);
    expect(bytes.byteLength).toBeLessThan(MaxPdfBytes);
    await expect(pdfProcessor.validate(bytes)).rejects.toMatchObject({
      code: "invalid_pdf",
      statusCode: 422,
      message: expect.stringMatching(new RegExp(`page ${page}.*image`, "i")),
    });
  },
);

it("accepts a 300 dpi letter scan within the image limit", async () => {
  expect(await pdfProcessor.validate(scannedPdfFixture(300))).toBe(1);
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
  // US Letter, the commonest page, registers exactly at a slightly smaller size.
  const letter = pdfFixture(undefined, false, undefined, undefined, "letter");
  expect(await inspectPdfPage(letter, 1)).toEqual({
    width: 612,
    height: 792,
    rasterWidth: 1955,
    rasterHeight: 2530,
  });
  const letterPng = Buffer.from(await pdfProcessor.renderPage(letter, 1));
  expect(letterPng.readUInt32BE(16)).toBe(1955);
  expect(letterPng.readUInt32BE(20)).toBe(2530);
  // Metric A4 has no whole-pixel size of its exact shape: rounded registration.
  const a4 = pdfFixture(undefined, false, undefined, undefined, "a4");
  expect(await inspectPdfPage(a4, 1)).toBeNull();
  const a4Png = Buffer.from(await pdfProcessor.renderPage(a4, 1));
  expect(a4Png.readUInt32BE(16)).toBe(1810);
  expect(a4Png.readUInt32BE(20)).toBe(2560);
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

it("extracts bounded retained text by page, never OCRing image-only pages", async () => {
  const { extractPdfText } = await import("./pdf-documents.ts");
  const pages = await extractPdfText(pdfFixture(firstPdfLine, true));
  expect(pages).toHaveLength(3);
  expect(pages[0]).toContain(firstPdfLine);
  expect(pages[1]).toContain("Rotated finding.");
  expect(pages[2]).toBe("");
  expect(await extractPdfText(scannedPdfFixture(300))).toEqual([""]);
  await expect(
    extractPdfText(Buffer.from("%PDF-1.7\ninvalid")),
  ).rejects.toMatchObject({ code: "invalid_pdf" });
  await expect(
    extractPdfText(new Uint8Array(MaxPdfBytes + 1)),
  ).rejects.toMatchObject({ code: "invalid_pdf" });
});
it("prepares actual text, printed labels, and image-only pages without retaining full rasters", async () => {
  const bytes = pdfFixture(
    firstPdfLine,
    false,
    undefined,
    undefined,
    undefined,
    true,
  );
  const first = await preparePdfPage(bytes, 1);
  expect(first).toMatchObject({ hasText: true, label: "iv" });
  const thumbnail = Buffer.from(first.thumbnail!);
  expect(thumbnail.subarray(0, 8)).toEqual(
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  );
  expect(thumbnail.readUInt32BE(16)).toBe(160);
  expect(thumbnail.readUInt32BE(20)).toBe(192);
  expect(thumbnail.length).toBeLessThanOrEqual(256 * 1024);
  expect(await preparePdfPage(bytes, 2)).toEqual({
    hasText: true,
    label: "v",
    thumbnail: null,
  });
  expect(await preparePdfPage(bytes, 3)).toEqual({
    hasText: false,
    label: "vi",
    thumbnail: null,
  });
  const scan = await preparePdfPage(scannedPdfFixture(300), 1);
  expect(scan.hasText).toBe(false);
  expect(scan.thumbnail).not.toBeNull();
  await expect(preparePdfPage(bytes, 4)).rejects.toMatchObject({
    code: "invalid_pdf",
  });
}, 30_000);
