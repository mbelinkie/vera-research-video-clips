import { z } from "zod";
import {
  IdempotencyKeySchema,
  NotesSchema,
  QuoteContentSchema,
  TitleSchema,
  TopicsSchema,
  WebUrlSchema,
  StillCropRequestSchema,
} from "./library.js";

// Retain the bounded limits from the existing #85 implementation.
export const MaxPdfBytes = 20 * 1024 * 1024;
// The largest upload: one PDF at the limit, plus its metadata and form framing.
export const MaxPdfUploadBytes = MaxPdfBytes + 16 * 1024;
export const MaxPdfPages = 1000;
export const PdfPageNumberSchema = z.number().int().min(1).max(MaxPdfPages);
export const PdfSha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);

export const PdfFileImportSchema = z.strictObject({
  title: TitleSchema,
  idempotencyKey: IdempotencyKeySchema.unwrap(),
});
export const PdfUrlImportSchema = z.strictObject({
  url: WebUrlSchema.refine((value) => {
    const url = new URL(value);
    return !url.username && !url.password;
  }, "PDF URLs must not contain credentials."),
  idempotencyKey: IdempotencyKeySchema.unwrap(),
});
export const PdfQuoteContentSchema = QuoteContentSchema.pick({
  text: true,
  speaker: true,
  speakerTitle: true,
  location: true,
  surroundingWords: true,
  citationOverride: true,
}).extend({
  highlight: QuoteContentSchema.shape.highlight.unwrap().extend({
    page: PdfPageNumberSchema,
  }),
});
export const PdfQuoteRequestSchema = z.strictObject({
  idempotencyKey: IdempotencyKeySchema.unwrap(),
  documentSha256: PdfSha256Schema,
  content: PdfQuoteContentSchema,
  notes: NotesSchema.default(""),
  topics: TopicsSchema.default([]),
});
export type PdfQuoteRequest = z.infer<typeof PdfQuoteRequestSchema>;

// Typed words are not selected text and never carry a highlight.
export const PdfTypedQuoteRequestSchema = PdfQuoteRequestSchema.omit({
  content: true,
}).extend({
  page: PdfPageNumberSchema,
  content: PdfQuoteContentSchema.omit({ highlight: true, location: true }),
});
export type PdfTypedQuoteRequest = z.infer<typeof PdfTypedQuoteRequestSchema>;

export const PdfCropRequestSchema = StillCropRequestSchema.extend({
  /** The still's page is its name until somebody writes a caption. */
  title: StillCropRequestSchema.shape.title.optional(),
  page: PdfPageNumberSchema,
  documentSha256: PdfSha256Schema,
});
export type PdfCropRequest = z.infer<typeof PdfCropRequestSchema>;

// Public metadata only. Object keys and pinned storage versions stay private.
const PdfAssetMetadataSchema = z.strictObject({
  sha256: PdfSha256Schema,
  byteSize: z.number().int().positive().max(MaxPdfBytes),
});
export const PdfDocumentManifestSchema = PdfAssetMetadataSchema.extend({
  contentType: z.literal("application/pdf"),
  pageCount: PdfPageNumberSchema,
});
export const PdfPageManifestSchema = PdfAssetMetadataSchema.extend({
  contentType: z.literal("image/png"),
  page: PdfPageNumberSchema,
});
export type PdfDocumentManifest = z.infer<typeof PdfDocumentManifestSchema>;
export type PdfPageManifest = z.infer<typeof PdfPageManifestSchema>;

// Preparation is derivative work, not a retained quotation picture.
export const PdfPreparationStateSchema = z.enum([
  "queued",
  "running",
  "ready-text",
  "ready-no-text",
  "failed",
  "skipped",
]);
export const PdfPreparationPageSchema = z.strictObject({
  page: PdfPageNumberSchema,
  state: PdfPreparationStateSchema,
  label: z.string().max(256).nullable(),
});
export const PdfPreparationStatusSchema = z.strictObject({
  documentSha256: PdfSha256Schema,
  pages: z.array(PdfPreparationPageSchema).min(1).max(MaxPdfPages),
  ready: z.number().int().min(0).max(MaxPdfPages),
  skipped: z.number().int().min(0).max(MaxPdfPages),
  failed: z.number().int().min(0).max(MaxPdfPages),
  open: z.boolean(),
  stalled: z.boolean(),
  thumbnailSha256: PdfSha256Schema.nullable(),
});
export const PdfPreparationActionSchema = z.strictObject({
  documentSha256: PdfSha256Schema,
  action: z.enum(["retry", "skip"]),
});
export type PdfPreparationStatus = z.infer<typeof PdfPreparationStatusSchema>;
export type PdfPreparationAction = z.infer<typeof PdfPreparationActionSchema>;
export type PdfPreparationState = z.infer<typeof PdfPreparationStateSchema>;
export const MaxPdfThumbnailBytes = 256 * 1024;
export const MaxPdfThumbnailEdge = 192;

export const PdfRemoveRequestSchema = z.strictObject({
  documentSha256: PdfSha256Schema,
  expectedVersion: z.number().int().positive(),
  confirmed: z.literal(true),
});

/** A bounded, document-scoped map of pages with logged quotes. */
export const PdfQuotePageSummarySchema = z.strictObject({
  documentSha256: PdfSha256Schema,
  pages: z.array(PdfPageNumberSchema).max(MaxPdfPages),
  /** The pages among them where the person asking logged one. */
  ownPages: z.array(PdfPageNumberSchema).max(MaxPdfPages),
});
