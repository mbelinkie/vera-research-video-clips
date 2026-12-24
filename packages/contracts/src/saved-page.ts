import { z } from "zod";

/**
 * A long web page saved from Chrome: a picture in strips, with every visible
 * word in its place (#904). The extension sends one of these for a capture it
 * has already saved; readers get the same data back, unchanged.
 *
 * A point is one CSS pixel of the page as it was shown. The capture starts at
 * the top of the page, so every `y` is measured from the page top. Multiply by
 * `scale` to get pixels in the joined picture.
 */
export const SavedPageVersion = 1;

/** Unchanged from a single saved picture. It applies to each strip. */
export const SavedPageMaxStripPixels = 25_000_000;
export const SavedPageMaxStripSide = 16_384;
export const SavedPageMaxStrips = 40;
export const SavedPageMaxPixels = 200_000_000;
export const SavedPageMaxPictureBytes = 24 * 1024 * 1024;
export const SavedPageMaxStripBytes = 20 * 1024 * 1024;
/** Fits the size limit below for ordinary words at two-decimal positions. */
export const SavedPageMaxWords = 60_000;
export const SavedPageMaxWordsBytes = 8 * 1024 * 1024;
/** Positions may be rounded to two decimals. */
export const SavedPageRounding = 0.01;

const base64Length = (bytes: number) => 4 * Math.ceil(bytes / 3);
/** The largest request: pictures as base64, the words, and room for the rest. */
export const SavedPageMaxRequestBytes =
  base64Length(SavedPageMaxPictureBytes) + SavedPageMaxWordsBytes + 64 * 1024;

export const SavedPageRefusalMessages = {
  too_much_data: "This page has more words or pictures than can be saved.",
  wrong_size: "The page's sizes don't match its pictures.",
  missing_strip: "Part of the page's picture is missing.",
  word_outside_page: "A word is outside the page's picture.",
  invalid: "The saved page couldn't be read.",
} as const;
export type SavedPageRefusal = keyof typeof SavedPageRefusalMessages;

const positive = z.number().positive();
const coordinate = z.number().nonnegative();
const wholePixels = z.int().positive();
const digest = z.string().regex(/^[0-9a-f]{64}$/u);

export const SavedPageWordSchema = z.strictObject({
  /**
   * Exactly as shown. No white space, NUL or broken surrogate pairs. Split a
   * longer run into pieces with an empty `before`. Invisible marks other than
   * U+200B, such as a soft hyphen, belong here and not in `before`.
   */
  text: z
    .string()
    .min(1)
    .max(2000)
    .regex(/^[^\s\0\p{Surrogate}]+$/u),
  /** The visible box in points, clipped to the captured picture. */
  x: coordinate,
  y: coordinate,
  width: positive,
  height: positive,
  /**
   * The exact white space or line break between this word and the one before,
   * or "" when they touch. Shorten a run past the limit. Every `before` + `text`, joined, is the page's text.
   */
  before: z
    .string()
    .max(1000)
    .regex(/^[\s\u200b]*$/u),
  /** Index into `paragraphs`. Starts at 0, then stays or goes up by one. */
  paragraph: z.int().nonnegative(),
  /** The word itself reads right to left. */
  rtl: z.boolean(),
});
/** The position in the list is the word's index in reading order. */
export type SavedPageWord = z.infer<typeof SavedPageWordSchema>;

export const SavedPageParagraphSchema = z.strictObject({
  /** The paragraph is laid out right to left (CSS direction). */
  rtl: z.boolean(),
});
export type SavedPageParagraph = z.infer<typeof SavedPageParagraphSchema>;

export const SavedPageWarningSchema = z.strictObject({
  code: z.enum([
    "page_longer_than_capture",
    "page_covered",
    "pictures_loading",
    "join_mismatch",
    /** The capture ended early because pictures stopped matching the words. */
    "stopped_early",
    /** The page scrolls inside a panel, so only its first screen was saved. */
    "inner_scroll",
    /** The selected quote is further down than the capture went. */
    "quote_below_capture",
  ]),
  /** Where on the page, in points, when it applies to one place. */
  y: coordinate.optional(),
});
export type SavedPageWarning = z.infer<typeof SavedPageWarningSchema>;

const geometry = {
  /** The window's width in points (`innerWidth`, a whole number). */
  viewportWidth: positive.max(SavedPageMaxStripSide * 4),
  /** The whole page's height, for information. It can change while saving. */
  documentHeight: positive.max(100_000_000),
  /**
   * Picture pixels per point: the page's `devicePixelRatio`, unrounded. Never
   * picture width / `innerWidth`, which drifts by many pixels down the page.
   */
  scale: positive.max(16),
  /** The joined picture, in whole pixels. */
  raster: z.strictObject({ width: wholePixels, height: wholePixels }),
};
const stripPlace = {
  /** Where the strip starts in the joined picture, in whole pixels. */
  top: z.int().nonnegative(),
  height: wholePixels,
};
const text = {
  paragraphs: z.array(SavedPageParagraphSchema).max(SavedPageMaxWords),
  words: z.array(SavedPageWordSchema).max(SavedPageMaxWords),
};
const warnings = z.array(SavedPageWarningSchema).max(100);

/** What the extension sends. */
export const SavedPageRequestSchema = z.strictObject({
  version: z.literal(SavedPageVersion),
  ...geometry,
  /** In order, each starting where the last ended, all `raster.width` wide. */
  strips: z
    .array(
      z.strictObject({
        ...stripPlace,
        /** A PNG or JPEG, as base64. */
        data: z.string().min(4).max(base64Length(SavedPageMaxStripBytes)),
      }),
    )
    .max(SavedPageMaxStrips),
  ...text,
  warnings,
});
export type SavedPageRequest = z.infer<typeof SavedPageRequestSchema>;

/** The stored words file. */
export const SavedPageTextSchema = z.strictObject({
  version: z.literal(SavedPageVersion),
  ...text,
});
export type SavedPageText = z.infer<typeof SavedPageTextSchema>;

export type SavedPageLayout = Omit<SavedPageRequest, "strips"> & {
  strips: readonly { top: number; height: number }[];
};

/** The words file for a page. Its UTF-8 size counts against the words limit. */
export const savedPageText = (page: SavedPageText) =>
  JSON.stringify({
    version: SavedPageVersion,
    paragraphs: page.paragraphs,
    words: page.words,
  } satisfies SavedPageText);

/** Every rule a page must meet beyond its field types, or why it is refused. */
export function savedPageRefusal(
  page: SavedPageLayout,
): SavedPageRefusal | undefined {
  const { raster, scale, strips, words, paragraphs } = page;
  if (
    strips.length > SavedPageMaxStrips ||
    raster.width > SavedPageMaxStripSide ||
    raster.width * raster.height > SavedPageMaxPixels ||
    words.length > SavedPageMaxWords
  )
    return "too_much_data";
  let bottom = 0;
  for (const { top, height } of strips) {
    if (
      height > SavedPageMaxStripSide ||
      raster.width * height > SavedPageMaxStripPixels
    )
      return "too_much_data";
    if (top > bottom) return "missing_strip";
    if (top < bottom) return "wrong_size";
    bottom += height;
  }
  if (bottom < raster.height) return "missing_strip";
  if (bottom > raster.height) return "wrong_size";
  // `innerWidth` drops the part of a point the picture still shows.
  if (Math.abs(page.viewportWidth * scale - raster.width) >= scale + 1)
    return "wrong_size";
  const right = raster.width / scale + SavedPageRounding;
  const end = raster.height / scale + SavedPageRounding;
  let paragraph = -1;
  for (const word of words) {
    if (word.x + word.width > right || word.y + word.height > end)
      return "word_outside_page";
    const step = word.paragraph - paragraph;
    if (step !== 1 && (step !== 0 || paragraph < 0)) return "invalid";
    paragraph = word.paragraph;
  }
  if (paragraphs.length !== paragraph + 1) return "invalid";
  if (
    new TextEncoder().encode(savedPageText(page)).byteLength >
    SavedPageMaxWordsBytes
  )
    return "too_much_data";
  return undefined;
}

const length = (value: unknown) => (Array.isArray(value) ? value.length : 0);

/** Reads a request. A refusal never repeats any of the page's text. */
export function readSavedPageRequest(
  value: unknown,
):
  | { status: "accepted"; page: SavedPageRequest }
  | { status: "refused"; reason: SavedPageRefusal } {
  const refused = (reason: SavedPageRefusal) =>
    ({ status: "refused", reason }) as const;
  const input = (value ?? {}) as { strips?: unknown; words?: unknown };
  // Say "too much" rather than "invalid", before reading every entry.
  if (
    length(input.strips) > SavedPageMaxStrips ||
    length(input.words) > SavedPageMaxWords
  )
    return refused("too_much_data");
  let encoded = 0;
  if (Array.isArray(input.strips))
    for (const strip of input.strips as { data?: unknown }[]) {
      const size = typeof strip?.data === "string" ? strip.data.length : 0;
      encoded += size;
      if (
        size > base64Length(SavedPageMaxStripBytes) ||
        encoded >
          base64Length(SavedPageMaxPictureBytes) + 4 * length(input.strips)
      )
        return refused("too_much_data");
    }
  const parsed = SavedPageRequestSchema.safeParse(value);
  if (!parsed.success) return refused("invalid");
  const reason = savedPageRefusal(parsed.data);
  return reason ? refused(reason) : { status: "accepted", page: parsed.data };
}

/** One saved page as read back. It never changes; its id names this version. */
export const SavedPageSchema = z.strictObject({
  version: z.literal(SavedPageVersion),
  id: z.uuid(),
  projectId: z.uuid(),
  sourceId: z.uuid(),
  /** The Chrome save it came with. That save's quote may since be deleted. */
  captureId: z.uuid(),
  savedAt: z.iso.datetime(),
  /** Identifies the exact pictures, words and sizes together. */
  sha256: digest,
  ...geometry,
  /** What the picture covers, in points: `raster` / `scale`. */
  captured: z.strictObject({ width: positive, height: positive }),
  strips: z
    .array(
      z.strictObject({
        index: z.int().nonnegative(),
        ...stripPlace,
        width: wholePixels,
        mimeType: z.enum(["image/png", "image/jpeg"]),
        sha256: digest,
        byteCount: wholePixels,
      }),
    )
    .min(1),
  words: z.strictObject({
    count: z.int().nonnegative(),
    sha256: digest,
    byteCount: wholePixels,
  }),
  warnings,
});
export type SavedPage = z.infer<typeof SavedPageSchema>;
