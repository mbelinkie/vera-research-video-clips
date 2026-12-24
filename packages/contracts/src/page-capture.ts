import { z } from "zod";
import { MaxPdfBytes } from "./pdf.js";
import type {
  PageRect,
  PdfPageRepresentationV1,
} from "./pdf-page-representation.js";

export const PageCaptureTopPoints = 8000;
export const PageCaptureMaxPoints = 14400;
export const PageCaptureMaxPdfBytes = Math.min(16 * 1024 * 1024, MaxPdfBytes);
export const PageCaptureMaxRasterSide = 8192;
export const PageCaptureMaxRasterPixels = 24_000_000;
export const PageCaptureLimits = Object.freeze({
  pdfBytes: PageCaptureMaxPdfBytes,
  pngBytes: 16 * 1024 * 1024,
  wallMs: 30_000,
  memoryBytes: 1024 * 1024 * 1024,
});

const text = z
  .string()
  .min(1)
  .max(16_000)
  .refine((value) => Boolean(value.trim()));
const publicUrl = z
  .string()
  .max(4096)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        ["http:", "https:"].includes(url.protocol) &&
        !url.username &&
        !url.password
      );
    } catch {
      return false;
    }
  }, "Choose a public HTTP or HTTPS page.");

// A saved quote at the very start or end of an article has blank context there.
const context = z.string().max(16_000);

export const PageCaptureQuoteSchema = z.strictObject({
  text,
  surroundingWords: z
    .strictObject({
      before: context.optional(),
      after: context.optional(),
    })
    .optional(),
});
export const PageCaptureRequestSchema = z.strictObject({
  url: publicUrl,
  widthPoints: z.number().positive().max(PageCaptureMaxPoints),
  heightLimitPoints: z
    .number()
    .positive()
    .max(PageCaptureTopPoints)
    .default(PageCaptureTopPoints),
  quote: PageCaptureQuoteSchema.optional(),
});
export type PageCaptureRequest = z.output<typeof PageCaptureRequestSchema>;
export type PageCaptureInput = z.input<typeof PageCaptureRequestSchema>;
export type PageCaptureQuote = z.infer<typeof PageCaptureQuoteSchema>;

export const PageCaptureRefusalSchema = z.enum([
  "blocked_address",
  "timed_out",
  "too_large",
  "page_refused",
  "engine_unavailable",
]);
export type PageCaptureRefusal = z.infer<typeof PageCaptureRefusalSchema>;
export const PageCaptureRefusalMessages: Readonly<
  Record<PageCaptureRefusal, string>
> = {
  blocked_address: "This address is not available for public page capture.",
  timed_out: "The page capture timed out.",
  too_large: "The page is too large to capture within the limits.",
  page_refused: "The page could not be captured faithfully.",
  engine_unavailable:
    "A page capture engine is not available on this computer.",
};

const point = z.number().finite().nonnegative();
const positive = z.number().finite().positive();
const rect = z.strictObject({
  x: point,
  y: point,
  width: positive,
  height: positive,
});
const affine = z.strictObject({
  scaleX: positive,
  scaleY: positive,
  translateX: z.literal(0),
  translateY: z.literal(0),
});
export const PageCaptureGeometrySchema = z.strictObject({
  pageBox: rect,
  logicalToRaster: affine,
  logicalToPdf: affine,
  pageIndex: z.literal(1),
  rotation: z.literal(0),
  userUnit: z.literal(1),
  playerRect: z.null(),
});
/** Exact subset of the Timeline representation before artifact IDs/digests exist. */
export type PageCaptureGeometry = Pick<
  PdfPageRepresentationV1,
  | "pageBox"
  | "logicalToRaster"
  | "logicalToPdf"
  | "pageIndex"
  | "rotation"
  | "userUnit"
  | "playerRect"
>;
export const PageCaptureWordSchema = z.strictObject({
  text: z.string().min(1).max(1024).regex(/^\S+$/u),
  box: rect,
});
export type PageCaptureWord = z.infer<typeof PageCaptureWordSchema>;

export const PageCapturePieceSchema = z.strictObject({
  pdf: z.instanceof(Uint8Array),
  png: z.instanceof(Uint8Array),
  rasterWidth: z.int().positive().max(PageCaptureMaxRasterSide),
  rasterHeight: z.int().positive().max(PageCaptureMaxRasterSide),
  geometry: PageCaptureGeometrySchema,
  // Document coordinates are distinct from the local PDF coordinates of every word.
  documentTopPoints: point,
  words: z.array(PageCaptureWordSchema).max(100_000),
});
export type PageCapturePiece = z.infer<typeof PageCapturePieceSchema>;
export const PageCaptureObservationSchema = z.strictObject({
  finalUrl: publicUrl,
  title: z.string().max(1000),
  capturedAt: z.iso.datetime({ offset: true }),
  documentHeightPoints: positive,
  hidden: z.array(z.enum(["cookie_wall", "sign_in_box"])).max(100),
  warnings: z.array(z.string().max(1000)).max(100),
  top: PageCapturePieceSchema,
  passage: PageCapturePieceSchema.optional(),
});
export type PageCaptureObservation = z.infer<
  typeof PageCaptureObservationSchema
>;

export type PageCaptureEngineResult =
  | { status: "captured"; observation: PageCaptureObservation }
  | { status: "refused"; reason: PageCaptureRefusal };
export type PageCaptureResult =
  | {
      status: "captured";
      observation: PageCaptureObservation;
      engine: { name: string; version: string };
    }
  | {
      status: "refused";
      reason: PageCaptureRefusal;
      detail?: "quote_not_unique" | "sign_in_page";
    };
export interface PageCaptureEngine {
  readonly name: string;
  readonly version: string;
  available(): boolean;
  /** Engine owns a disposable isolated public-page session and must enforce these
   * resource limits through cancellation and process-tree cleanup. No credentials. */
  capture(
    request: PageCaptureRequest,
    context: {
      signal: AbortSignal;
      limits: typeof PageCaptureLimits;
    },
  ): Promise<PageCaptureEngineResult>;
}

// Punctuation is ignored only at word edges; a punctuation-only word is kept.
// A minus sign (any dash, also before a currency sign) or a percent sign changes
// the value of a number, so it is kept too. The long dashes that open dialogue
// (em dash, horizontal bar) are the only dashes never read as a minus.
// Known limits (#887): a decorative wave dash before a number reads as a minus,
// and "(5)" or "5-" does not read as negative.
function bareWord(value: string): string {
  return (
    value
      .replace(/^(?:(?!(?![\u2014\u2015])\p{Pd}\p{Sc}?[.,]?\p{N})\p{P})+/u, "")
      .replace(/(?:(?![%‰‱٪؉％﹪])\p{P})+$/u, "") || value
  );
}

/** Saved context is the raw text on either side of the selection, so a mark that
 * touches the selection ("element" + ", which") belongs to the same page word.
 * Letters that touch are kept apart: that context was saved without its space. */
function touches(left: string, right: string): boolean {
  return (
    /\S$/u.test(left) &&
    /^\S/u.test(right) &&
    (/[^\p{L}\p{N}]$/u.test(left) || /^[^\p{L}\p{N}]/u.test(right))
  );
}

/** The page words a quote needs, and which of them hold the selection. */
function quoteWords(quote: PageCaptureQuote) {
  const { before = "", after = "" } = quote.surroundingWords ?? {};
  const selection = quote.text.trim();
  const lead = before + (touches(before, quote.text) ? "" : " ");
  const from = lead.length;
  const to = from + selection.length;
  const full =
    lead + selection + (touches(quote.text, after) ? "" : " ") + after;
  const words = [...full.matchAll(/\S+/gu)].map((match) => ({
    text: bareWord(match[0]),
    start: match.index,
    end: match.index + match[0].length,
  }));
  const contextBefore = words.filter((word) => word.end <= from).length;
  const contextAfter = words.filter((word) => word.start >= to).length;
  return {
    words: words.map((word) => word.text),
    contextBefore,
    contextAfter,
  };
}

/** Selected words and interior context must match whole words. Saved context
 * may start or end in the middle of a word; never guess from PDF text. */
export function findCaptureQuote(
  words: readonly PageCaptureWord[],
  quote: PageCaptureQuote,
): { start: number; end: number }[] {
  const { words: pattern, contextBefore, contextAfter } = quoteWords(quote);
  const matches: { start: number; end: number }[] = [];
  for (let i = 0; i + pattern.length <= words.length; i++) {
    if (
      pattern.every((word, j) => {
        const actual = bareWord(words[i + j]!.text);
        if (actual === word) return true;
        if (j === 0 && contextBefore) return actual.endsWith(word);
        if (j === pattern.length - 1 && contextAfter)
          return actual.startsWith(word);
        return false;
      })
    ) {
      matches.push({
        start: i + contextBefore,
        end: i + pattern.length - contextAfter,
      });
    }
  }
  return matches;
}

/** Timeline needs whole pixels at one exact scale. An engine may make a page up
 * to this much larger than the extent, with blank space past the document's end,
 * instead of rounding pixels: even point sizes are whole at half a pixel a point. */
export const PageCapturePaddingPoints = 2;
export const paddedPageCapturePoints = (points: number) =>
  Math.ceil(points / PageCapturePaddingPoints) * PageCapturePaddingPoints;

export function pageCaptureExtent(
  request: PageCaptureRequest,
  documentHeightPoints: number,
  quoteBox?: PageRect,
) {
  const topHeight = Math.min(request.heightLimitPoints, documentHeightPoints);
  if (!quoteBox || quoteBox.y + quoteBox.height <= topHeight)
    return { topHeight };
  if (quoteBox.y + quoteBox.height <= PageCaptureMaxPoints) {
    return { topHeight: quoteBox.y + quoteBox.height };
  }
  // Center a separate bounded page on the deep selection. Keep the selection whole.
  const height = Math.min(
    documentHeightPoints,
    PageCaptureMaxPoints,
    Math.max(request.heightLimitPoints, quoteBox.height),
  );
  const top = Math.max(
    0,
    Math.min(
      documentHeightPoints - height,
      quoteBox.y - (height - quoteBox.height) / 2,
    ),
  );
  return { topHeight, passage: { top, height } };
}

const close = (a: number, b: number) => Math.abs(a - b) <= 1e-7;
// A page may use a neighboring whole point, or the padding above.
const pagePoints = (actual: number, expected: number) =>
  close(actual, expected) ||
  (Number.isInteger(actual) &&
    actual >= Math.floor(expected) &&
    actual < expected + PageCapturePaddingPoints);
function validPiece(
  value: PageCapturePiece,
  width: number,
  documentHeight: number,
): PageCaptureRefusal | undefined {
  const { geometry: g, rasterWidth, rasterHeight, pdf, png } = value;
  const box = g.pageBox;
  if (
    pdf.byteLength > PageCaptureLimits.pdfBytes ||
    png.byteLength > PageCaptureLimits.pngBytes ||
    rasterWidth * rasterHeight > PageCaptureMaxRasterPixels ||
    box.height > PageCaptureMaxPoints
  )
    return "too_large";
  if (
    !pdf.byteLength ||
    !png.byteLength ||
    box.x !== 0 ||
    box.y !== 0 ||
    !pagePoints(box.width, width) ||
    value.documentTopPoints + box.height >=
      documentHeight + PageCapturePaddingPoints ||
    !close(g.logicalToPdf.scaleX, 0.75) ||
    !close(g.logicalToPdf.scaleY, 0.75) ||
    !close(g.logicalToRaster.scaleX, g.logicalToRaster.scaleY) ||
    !close(rasterWidth, (box.width / 0.75) * g.logicalToRaster.scaleX) ||
    !close(rasterHeight, (box.height / 0.75) * g.logicalToRaster.scaleY) ||
    value.words.some(
      ({ box: w }) =>
        w.x + w.width > box.width + 1e-7 || w.y + w.height > box.height + 1e-7,
    )
  )
    return "page_refused";
  return undefined;
}

/** Validate metadata and shared coordinate invariants before any retention.
 * Actual PDF/PNG byte geometry must also be verified by the retaining caller. */
export function validatePageCaptureObservation(
  request: PageCaptureRequest,
  value: unknown,
):
  | { status: "captured"; observation: PageCaptureObservation }
  | {
      status: "refused";
      reason: PageCaptureRefusal;
      detail?: "quote_not_unique" | "sign_in_page";
    } {
  const parsed = PageCaptureObservationSchema.safeParse(value);
  if (!parsed.success) return { status: "refused", reason: "page_refused" };
  const observation = parsed.data;
  for (const p of [observation.top, observation.passage]) {
    if (!p) continue;
    const reason = validPiece(
      p,
      request.widthPoints,
      observation.documentHeightPoints,
    );
    if (reason) return { status: "refused", reason };
  }
  if (observation.top.documentTopPoints !== 0)
    return { status: "refused", reason: "page_refused" };
  const quote = request.quote;
  const topMatches = quote
    ? findCaptureQuote(observation.top.words, quote)
    : [];
  const passageMatches =
    quote && observation.passage
      ? findCaptureQuote(observation.passage.words, quote)
      : [];
  if (quote && topMatches.length + passageMatches.length !== 1)
    return {
      status: "refused",
      reason: "page_refused",
      detail: observation.hidden.includes("sign_in_box")
        ? "sign_in_page"
        : "quote_not_unique",
    };
  const matchPiece = passageMatches.length
    ? observation.passage!
    : observation.top;
  const match = passageMatches[0] ?? topMatches[0];
  const context = quote && quoteWords(quote);
  const selected =
    match && context
      ? matchPiece.words.slice(
          match.start - context.contextBefore,
          match.end + context.contextAfter,
        )
      : [];
  const quoteBox = selected.length
    ? {
        x: 0,
        y:
          Math.min(...selected.map((w) => w.box.y)) +
          matchPiece.documentTopPoints,
        width: request.widthPoints,
        height:
          Math.max(...selected.map((w) => w.box.y + w.box.height)) -
          Math.min(...selected.map((w) => w.box.y)),
      }
    : undefined;
  const extent = pageCaptureExtent(
    request,
    observation.documentHeightPoints,
    quoteBox,
  );
  if (
    !pagePoints(observation.top.geometry.pageBox.height, extent.topHeight) ||
    Boolean(extent.passage) !== Boolean(observation.passage) ||
    (extent.passage &&
      observation.passage &&
      (!pagePoints(observation.passage.documentTopPoints, extent.passage.top) ||
        !pagePoints(
          observation.passage.geometry.pageBox.height,
          extent.passage.height,
        )))
  )
    return { status: "refused", reason: "page_refused" };
  return { status: "captured", observation };
}
