import { describe, expect, it } from "vitest";
import {
  MaxPdfBytes,
  MaxPdfPages,
  PdfDocumentManifestSchema,
  PdfFileImportSchema,
  PdfPageManifestSchema,
  PdfPreparationActionSchema,
  PdfPreparationStatusSchema,
  PdfQuoteRequestSchema,
  PdfTypedQuoteRequestSchema,
  PdfCropRequestSchema,
  PdfRemoveRequestSchema,
  PdfUrlImportSchema,
} from "./index.ts";
import { CreateItemRequestSchema } from "./library.ts";

const sha256 = "a".repeat(64);
const rectangle = { x: 0.1, y: 0.2, width: 0.3, height: 0.1 };
const content = {
  text: "  exact\npassage  ",
  highlight: { page: 1, rectangles: [rectangle] },
};
const request = { idempotencyKey: "retry", documentSha256: sha256, content };

describe("PDF contracts", () => {
  it("preserves original quote text and ordinary quote compatibility", () => {
    expect(PdfQuoteRequestSchema.parse(request).content).toEqual(content);
    expect(
      CreateItemRequestSchema.parse({
        kind: "quote",
        sourceId: "019fbb95-cd76-7920-93fa-e23ba755ee77",
        content: { text: content.text, highlight: { rectangles: [rectangle] } },
      }).content,
    ).toEqual({ text: content.text, highlight: { rectangles: [rectangle] } });
  });

  it("rejects missing or out-of-range page, bad rectangles and missing document digest", () => {
    for (const highlight of [
      { rectangles: [rectangle] },
      { page: 0, rectangles: [rectangle] },
      { page: MaxPdfPages + 1, rectangles: [rectangle] },
      { page: 1, rectangles: [] },
      { page: 1, rectangles: [{ ...rectangle, width: 1 }] },
      { page: 1, rectangles: Array(201).fill(rectangle) },
    ]) {
      expect(
        PdfQuoteRequestSchema.safeParse({
          ...request,
          content: { ...content, highlight },
        }).success,
      ).toBe(false);
    }
    expect(
      PdfQuoteRequestSchema.safeParse({ ...request, documentSha256: undefined })
        .success,
    ).toBe(false);
    expect(
      PdfQuoteRequestSchema.safeParse({ ...request, objectKey: "spoof" })
        .success,
    ).toBe(false);
  });

  it("rejects client supplied asset metadata, unsupported URLs and credentials", () => {
    const file = { title: "Report", idempotencyKey: "retry" };
    expect(PdfFileImportSchema.safeParse(file).success).toBe(true);
    for (const field of [
      "pageCount",
      "objectKey",
      "versionId",
      "sha256",
      "contentType",
    ])
      expect(
        PdfFileImportSchema.safeParse({ ...file, [field]: "spoof" }).success,
      ).toBe(false);
    for (const url of [
      "file:///tmp/report.pdf",
      "https://user:pass@example.org/report.pdf",
    ])
      expect(
        PdfUrlImportSchema.safeParse({ url, idempotencyKey: "retry" }).success,
      ).toBe(false);
    expect(
      PdfUrlImportSchema.safeParse({
        url: "https://example.org/report.pdf",
        idempotencyKey: "retry",
      }).success,
    ).toBe(true);
  });

  it("bounds public metadata and never includes storage keys", () => {
    const manifest = {
      sha256,
      byteSize: MaxPdfBytes,
      contentType: "application/pdf",
      pageCount: MaxPdfPages,
    };
    expect(PdfDocumentManifestSchema.safeParse(manifest).success).toBe(true);
    expect(
      PdfDocumentManifestSchema.safeParse({
        ...manifest,
        byteSize: MaxPdfBytes + 1,
      }).success,
    ).toBe(false);
    expect(
      PdfDocumentManifestSchema.safeParse({ ...manifest, versionId: "private" })
        .success,
    ).toBe(false);
    expect(
      PdfPageManifestSchema.safeParse({
        sha256,
        byteSize: 10,
        contentType: "image/png",
        page: 1,
      }).success,
    ).toBe(true);
  });
});

it("accepts only scoped preparation actions and bounded public status", () => {
  const action = { documentSha256: sha256, action: "retry" };
  expect(PdfPreparationActionSchema.parse(action)).toEqual(action);
  for (const input of [
    { ...action, action: "ready-text" },
    { ...action, documentSha256: "bad" },
    { ...action, claimToken: "spoof" },
  ])
    expect(PdfPreparationActionSchema.safeParse(input).success).toBe(false);
  const status = {
    documentSha256: sha256,
    pages: [{ page: 1, state: "ready-no-text", label: "iv" }],
    ready: 1,
    skipped: 0,
    failed: 0,
    open: true,
    stalled: false,
    thumbnailSha256: sha256,
  };
  expect(PdfPreparationStatusSchema.parse(status)).toEqual(status);
  expect(
    PdfPreparationStatusSchema.safeParse({
      ...status,
      pages: [{ page: 0, state: "queued", label: null }],
    }).success,
  ).toBe(false);
  expect(
    PdfPreparationStatusSchema.safeParse({ ...status, objectKey: "private" })
      .success,
  ).toBe(false);
});

it("separates typed PDF quotes and crop inputs from selected quote and generic bindings", () => {
  const typed = {
    idempotencyKey: "typed",
    documentSha256: sha256,
    page: 2,
    content: { text: "Entered text" },
  };
  expect(PdfTypedQuoteRequestSchema.parse(typed)).toMatchObject(typed);
  expect(
    PdfTypedQuoteRequestSchema.safeParse({ ...typed, content }).success,
  ).toBe(false);
  expect(
    PdfTypedQuoteRequestSchema.safeParse({ ...typed, page: 1001 }).success,
  ).toBe(false);
  expect(PdfQuoteRequestSchema.safeParse(typed).success).toBe(false);
  expect(
    CreateItemRequestSchema.safeParse({
      kind: "quote",
      sourceId: "019fbb95-cd76-7920-93fa-e23ba755ee77",
      content: { text: "Entered text", pdfTypedPage: { page: 2, label: null } },
    }).success,
  ).toBe(false);
  const crop = {
    idempotencyKey: "crop",
    title: "Caption",
    documentSha256: sha256,
    page: 2,
    crop: rectangle,
  };
  expect(PdfCropRequestSchema.safeParse(crop).success).toBe(true);
  expect(
    PdfCropRequestSchema.safeParse({ ...crop, picture: "forged" }).success,
  ).toBe(false);
  expect(
    PdfCropRequestSchema.safeParse({
      ...crop,
      crop: { ...rectangle, width: 1 },
    }).success,
  ).toBe(false);
  expect(
    PdfRemoveRequestSchema.safeParse({
      documentSha256: sha256,
      expectedVersion: 1,
      confirmed: false,
    }).success,
  ).toBe(false);
});
