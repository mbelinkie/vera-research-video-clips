import { expect, it } from "vitest";
import { MaxPdfBytes } from "@research-video/contracts";
import { pdfFixture } from "../../../tests/fixtures/pdf-document.ts";
import { pdfProcessor } from "./pdf-documents.ts";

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
