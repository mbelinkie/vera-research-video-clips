import { z } from "zod";

export const YouTubeCommentSchema = z.object({
  id: z.string().min(1).max(256),
  author: z.string().max(1000),
  avatar: z.url({ protocol: /^https$/ }).optional(),
  text: z.string().max(20000),
  publishedAt: z.iso.datetime({ offset: true }),
});
export const YouTubeCommentCardSchema = z.object({
  reservationId: z.uuid(),
  videoId: z.string().regex(/^[A-Za-z0-9_-]{11}$/),
  title: z.string().min(1).max(1000),
  comment: YouTubeCommentSchema,
  more: z.number().int().nonnegative(),
  faces: z
    .array(YouTubeCommentSchema.pick({ author: true, avatar: true }))
    .max(3),
  showGuidance: z.boolean(),
});
export const YouTubeCommentPreferencesSchema = z.object({
  enabled: z.boolean(),
});
export type YouTubeComment = z.infer<typeof YouTubeCommentSchema>;
export type YouTubeCommentCard = z.infer<typeof YouTubeCommentCardSchema>;
