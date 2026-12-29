// Where a keyword's first hit is. Only opening a hit needs it, so the web app
// loads it then and not with everything else.
import { z } from "zod";
import {
  SourceKeywordContentIdentitySchema,
  SourceKeywordHitsQuerySchema,
} from "./library.js";

const IdSchema = z.uuid();

export const SourceKeywordResolveRequestSchema = z.strictObject({
  sourceId: IdSchema,
  keywordSetVersion: z.number().int().positive(),
  query: SourceKeywordHitsQuerySchema,
  identity: SourceKeywordContentIdentitySchema,
});
export type SourceKeywordResolveRequest = z.infer<
  typeof SourceKeywordResolveRequestSchema
>;

const keywordTargetScope = {
  projectId: IdSchema,
  sourceId: IdSchema,
  aliasPhrase: z.string().min(1).max(160),
};
const hitDigest = z.string().regex(/^[a-f0-9]{64}$/);
const timedTarget = {
  ...keywordTargetScope,
  transcriptSha256: hitDigest,
  firstTerm: z.number().int().nonnegative(),
  seekMs: z.number().int().nonnegative(),
};
export const SourceKeywordTargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...keywordTargetScope,
    kind: z.literal("keyword"),
    providerMediaId: z.string().min(1),
    canonicalUrl: z.string().url(),
    seekMs: z.number().int().nonnegative(),
    timingPrecision: z.enum(["word", "cue", "estimated"]),
    trackId: IdSchema,
    transcriptVersionId: IdSchema,
    segmentIds: z.array(IdSchema).min(1).max(20),
  }),
  z.strictObject({
    ...keywordTargetScope,
    kind: z.literal("web_keyword"),
    textSha256: hitDigest,
    firstTerm: z.number().int().nonnegative(),
  }),
  z.strictObject({
    ...keywordTargetScope,
    kind: z.literal("saved_page_keyword"),
    savedPageId: IdSchema,
    wordsSha256: hitDigest,
    firstTerm: z.number().int().nonnegative(),
  }),
  z.strictObject({
    ...keywordTargetScope,
    kind: z.literal("pdf_keyword"),
    documentSha256: hitDigest,
    page: z.number().int().positive(),
    firstTerm: z.number().int().nonnegative(),
  }),
  z.strictObject({ ...timedTarget, kind: z.literal("audio_keyword") }),
  z.strictObject({ ...timedTarget, kind: z.literal("local_video_keyword") }),
]);
export type SourceKeywordTarget = z.infer<typeof SourceKeywordTargetSchema>;
