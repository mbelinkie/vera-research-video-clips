import { z } from "zod";
import {
  IdempotencyKeySchema,
  NotesSchema,
  QuoteContentSchema,
  TitleSchema,
  TopicsSchema,
  WebUrlSchema,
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
