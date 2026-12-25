import { z } from "zod";
import {
  IdempotencyKeySchema,
  NotesSchema,
  QuoteContentSchema,
  TopicsSchema,
} from "./library.js";
import { SavedPageMaxWords, type SavedPageWord } from "./saved-page.js";

/**
 * A quote made by selecting words on a saved web page (#865). It names one
 * saved page, which never changes, and the first and last selected word. The
 * page's words give its text and where to draw it, so neither is sent or
 * stored a second time.
 */
const wordIndex = z
  .int()
  .nonnegative()
  .max(SavedPageMaxWords - 1);
/** Both ends are included. A word's index is its place in `words`. */
export const SavedPageWordRangeSchema = z
  .strictObject({ start: wordIndex, end: wordIndex })
  .refine(
    ({ start, end }) => start <= end,
    "The last word is before the first.",
  );
export type SavedPageWordRange = z.infer<typeof SavedPageWordRangeSchema>;

export const SavedPageQuoteRequestSchema = z.strictObject({
  idempotencyKey: IdempotencyKeySchema.unwrap(),
  words: SavedPageWordRangeSchema,
  speaker: QuoteContentSchema.shape.speaker,
  speakerTitle: QuoteContentSchema.shape.speakerTitle,
  notes: NotesSchema.default(""),
  topics: TopicsSchema.default([]),
});
export type SavedPageQuoteRequest = z.infer<typeof SavedPageQuoteRequestSchema>;

/** Moves a quote to other words on the page it was made on. */
export const SavedPageQuoteUpdateSchema = z.strictObject({
  expectedVersion: z.int().positive(),
  words: SavedPageWordRangeSchema,
});
export type SavedPageQuoteUpdate = z.infer<typeof SavedPageQuoteUpdateSchema>;

/** Where a quote's words are. */
export const SavedPageQuoteSchema = z.strictObject({
  itemId: z.uuid(),
  savedPageId: z.uuid(),
  words: SavedPageWordRangeSchema,
});
export type SavedPageQuote = z.infer<typeof SavedPageQuoteSchema>;

/** The selected words exactly as the page has them. */
export function savedPageExcerpt(
  words: readonly Pick<SavedPageWord, "text" | "before">[],
  { start, end }: SavedPageWordRange,
) {
  let text = "";
  for (let i = start; i <= end; i++)
    text += (i > start ? words[i]!.before : "") + words[i]!.text;
  return text;
}
