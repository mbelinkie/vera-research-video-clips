import { expect, it } from "vitest";
import {
  LibraryItemSchema,
  StillCropSchema,
  PdfPreparationStatusSchema,
} from "@research-video/contracts";
import {
  initialPdfBox,
  pdfCaptureAllowed,
  matchesPdfCropReceipt,
  matchesTypedPdfReceipt,
  nudgePdfBox,
  pdfBoxBetween,
  pdfPoint,
} from "./pdf-box-model.ts";
import type { StillAssetManifest } from "@research-video/contracts";

it("normalizes reverse drags at arbitrary zoom, clips to the page and refuses tiny or empty boxes", () => {
  const page = { left: 100, top: 200, width: 400, height: 800 };
  expect(
    pdfBoxBetween(pdfPoint(400, 800, page), pdfPoint(200, 400, page)),
  ).toEqual(initialPdfBox);
  expect(
    pdfBoxBetween(pdfPoint(-10, 0, page), pdfPoint(600, 1200, page)),
  ).toEqual({ x: 0, y: 0, width: 1, height: 1 });
  expect(pdfBoxBetween({ x: 0.5, y: 0.5 }, { x: 0.5, y: 0.6 })).toBeUndefined();
  expect(
    pdfBoxBetween({ x: 0.5, y: 0.5 }, { x: 0.501, y: 0.501 }),
  ).toBeUndefined();
});

it("admits only writers on the exact prepared page, with typed quotes limited to scans", () => {
  const digest = "a".repeat(64);
  const prep = PdfPreparationStatusSchema.parse({
    documentSha256: digest,
    ready: 2,
    skipped: 1,
    failed: 0,
    open: true,
    stalled: false,
    thumbnailSha256: digest,
    pages: [
      { page: 1, state: "ready-text", label: null },
      { page: 2, state: "ready-no-text", label: "i" },
      { page: 3, state: "skipped", label: null },
    ],
  });
  expect(pdfCaptureAllowed(true, digest, prep, 1, "box")).toBe(true);
  expect(pdfCaptureAllowed(true, digest, prep, 1, "typed")).toBe(false);
  expect(pdfCaptureAllowed(true, digest, prep, 2, "box")).toBe(true);
  expect(pdfCaptureAllowed(true, digest, prep, 2, "typed")).toBe(true);
  expect(pdfCaptureAllowed(false, digest, prep, 2, "typed")).toBe(false);
  expect(pdfCaptureAllowed(false, digest, prep, 1, "box")).toBe(false);
  expect(pdfCaptureAllowed(true, "b".repeat(64), prep, 2, "box")).toBe(false);
  expect(pdfCaptureAllowed(true, digest, prep, 3, "box")).toBe(false);
  expect(pdfCaptureAllowed(true, digest, prep, 4, "box")).toBe(false);
  expect(
    pdfCaptureAllowed(true, digest, { ...prep, open: false }, 2, "typed"),
  ).toBe(false);
});

it("keeps keyboard movement and resizing positive and within the page", () => {
  let box = initialPdfBox;
  for (const key of ["ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown"]) {
    for (const resize of [false, true]) {
      for (let i = 0; i < 150; i++) {
        box = nudgePdfBox(box, key, resize);
        expect(StillCropSchema.safeParse(box).success).toBe(true);
      }
    }
  }
});

it("rejects crop receipts for a different page, digest, kind or normalized box", () => {
  const digest = "a".repeat(64);
  const manifest = {
    provenance: {
      kind: "pdf_page_crop",
      pdfPage: { page: 2, documentSha256: digest },
      crop: initialPdfBox,
    },
  } as StillAssetManifest;
  expect(matchesPdfCropReceipt(manifest, 2, digest, initialPdfBox)).toBe(true);
  expect(matchesPdfCropReceipt(manifest, 1, digest, initialPdfBox)).toBe(false);
  expect(
    matchesPdfCropReceipt(manifest, 2, "b".repeat(64), initialPdfBox),
  ).toBe(false);
  expect(
    matchesPdfCropReceipt(manifest, 2, digest, { ...initialPdfBox, x: 0.1 }),
  ).toBe(false);
  expect(
    matchesPdfCropReceipt(
      {
        ...manifest,
        provenance: { ...manifest.provenance, kind: "page_picture" },
      },
      2,
      digest,
      initialPdfBox,
    ),
  ).toBe(false);
});

it("requires the exact typed words and physical page, with no manufactured highlight", () => {
  const item = LibraryItemSchema.parse({
    id: "019fbd01-1c70-72ea-8dbc-000000000004",
    projectId: "019fbd01-1c70-72ea-8dbc-000000000001",
    sourceId: "019fbd01-1c70-72ea-8dbc-000000000002",
    kind: "quote",
    createdBy: "019fbd01-1c70-72ea-8dbc-000000000005",
    version: 1,
    notes: "",
    topics: [],
    content: { text: "Typed words", pdfTypedPage: { page: 2, label: "i" } },
    createdAt: "2026-11-19T12:00:00.000Z",
    updatedAt: "2026-11-19T12:00:00.000Z",
  });
  expect(matchesTypedPdfReceipt(item, 2, "Typed words")).toBe(true);
  expect(matchesTypedPdfReceipt(item, 1, "Typed words")).toBe(false);
  expect(matchesTypedPdfReceipt(item, 2, "Other words")).toBe(false);
  if (item.kind !== "quote") throw new Error("fixture");
  expect(
    matchesTypedPdfReceipt(
      {
        ...item,
        content: {
          ...item.content,
          highlight: { page: 2, rectangles: [initialPdfBox] },
        },
      },
      2,
      "Typed words",
    ),
  ).toBe(false);
});
