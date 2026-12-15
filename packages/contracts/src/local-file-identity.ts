import { z } from "zod";

export const LocalFileIdentitySchema = z.strictObject({
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  byteSize: z.number().int().positive(),
});
export type LocalFileIdentity = z.infer<typeof LocalFileIdentitySchema>;

export function sameLocalFile(a: LocalFileIdentity, b: LocalFileIdentity) {
  return a.sha256 === b.sha256 && a.byteSize === b.byteSize;
}

export const LocalFileFormatSchema = z.enum([
  "mp4",
  "mov",
  "mkv",
  "webm",
  "jpeg",
  "png",
  "webp",
  "mp3",
  "wav",
  "m4a",
  "flac",
  "ogg",
]);
export const LocalFileDetailsSchema = LocalFileIdentitySchema.extend({
  format: LocalFileFormatSchema,
});
export type LocalFileDetails = z.infer<typeof LocalFileDetailsSchema>;

export const LocalFilePickerRequestSchema = z.strictObject({
  projectId: z.uuid(),
  sourceId: z.uuid().optional(),
});

// The renderer receives a display name and opaque receipt, never a locator.
export const LocalFilePickRequestSchema = z.strictObject({
  projectId: z.uuid(),
});
export type LocalFilePickRequest = z.infer<typeof LocalFilePickRequestSchema>;
export const LocalFileSelectionReceiptSchema = z.strictObject({
  token: z.uuid(),
  name: z
    .string()
    .min(1)
    .max(1024)
    .regex(/^[^/\\\u0000-\u001f\u007f]+$/u),
});
export type LocalFileSelectionReceipt = z.infer<
  typeof LocalFileSelectionReceiptSchema
>;
export const LocalFileCommitRequestSchema = LocalFilePickRequestSchema.extend({
  token: z.uuid(),
});
export type LocalFileCommitRequest = z.infer<
  typeof LocalFileCommitRequestSchema
>;
export const LocalFileDiscardRequestSchema = LocalFileCommitRequestSchema;
export type LocalFileDiscardRequest = z.infer<
  typeof LocalFileDiscardRequestSchema
>;

export const LocalFileAvailabilitySchema = z.strictObject({
  status: z.enum(["available", "relink_required"]),
});

export const LocalFileThumbnailMaxBytes = 160 * 1024;
export const LocalFileThumbnailUploadMaxBytes = 420 * 1024;
export const LocalFileVideoPreviewMaxBytes = 1024 * 1024;
export const LocalFileVideoPreviewLimitMs = 15_000;
export const LocalFilePublicationMaxBodyBytes = 2_000_000;

export const LocalFilePreviewPath =
  /^\/api\/projects\/[0-9a-f-]{36}\/local-files\/[0-9a-f-]{36}\/preview$/iu;
export const LocalFileOriginalPath =
  /^\/api\/projects\/[0-9a-f-]{36}\/local-files\/[0-9a-f-]{36}\/original$/iu;
export const LocalFileNativeSelectionPath =
  /^\/api\/projects\/[0-9a-f-]{36}\/local-files\/native-selection$/iu;

const Title = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .regex(/^[^/\\\u0000-\u001f]+$/u);
const Dimension = z.number().int().positive().max(32_768);

// This maintenance command cannot carry a locator or alter file identity.
export const LocalVideoDimensionsRepairSchema = z.strictObject({
  expectedVersion: z.number().int().positive(),
  identity: LocalFileIdentitySchema.extend({
    format: z.enum(["mp4", "mov", "mkv", "webm"]),
  }),
  width: Dimension,
  height: Dimension,
});
export type LocalVideoDimensionsRepair = z.infer<
  typeof LocalVideoDimensionsRepairSchema
>;

const VisualFields = {
  title: Title,
  identity: LocalFileDetailsSchema,
  width: Dimension,
  height: Dimension,
  thumbnail: z
    .base64()
    .min(4)
    .max(Math.ceil(LocalFileThumbnailUploadMaxBytes / 3) * 4),
};
export const LocalFileVisualRegistrationSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...VisualFields, kind: z.literal("image") }),
  z.strictObject({
    ...VisualFields,
    kind: z.literal("local_video"),
    durationMs: z.number().int().positive(),
    preview: z
      .base64()
      .min(4)
      .max(Math.ceil(LocalFileVideoPreviewMaxBytes / 3) * 4),
  }),
]);

export function localFileRegistrationKey(identity: LocalFileIdentity) {
  return `local-file-${identity.sha256}-${identity.byteSize}`;
}
