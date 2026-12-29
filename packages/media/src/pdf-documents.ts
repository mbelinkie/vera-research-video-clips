import type { QualifiedPdfPageGeometry } from "@research-video/contracts/research-pdf-page-manifest";
import { Worker } from "node:worker_threads";
import {
  MaxPdfBytes,
  PageCaptureMaxPdfBytes,
  PdfPageNumberSchema,
  type PdfPageRepresentationV1,
} from "@research-video/contracts";

export class InvalidPdf extends Error {
  readonly code = "invalid_pdf";
  readonly statusCode = 422;
}

export interface PdfProcessor {
  validate(bytes: Uint8Array): Promise<number>;
  renderPage(bytes: Uint8Array, page: number): Promise<Uint8Array>;
  preparePage?(bytes: Uint8Array, page: number): Promise<PreparedPdfPage>;
  inspectPage?(
    bytes: Uint8Array,
    page: number,
  ): Promise<QualifiedPdfPageGeometry | null>;
}

export type PreparedPdfPage = {
  hasText: boolean;
  label: string | null;
  thumbnail: Uint8Array | null;
};

type PdfResult =
  | { preparation: PreparedPdfPage }
  | { pageCount: number }
  | { picture: Uint8Array }
  | { textPages: string[] }
  | { geometry: QualifiedPdfPageGeometry | null }
  | { pageBox: PdfPageRepresentationV1["pageBox"] };

async function processPdf(
  bytes: Uint8Array,
  page?: number,
  inspection?: "native-page" | "capture" | "text" | "prepare",
): Promise<PdfResult> {
  if (
    bytes.byteLength > MaxPdfBytes ||
    Buffer.from(bytes.subarray(0, 5)).toString("ascii") !== "%PDF-"
  )
    throw new InvalidPdf("Choose a PDF file up to 20 MiB.");

  // PDF.js uses a fake worker in Node. Keep untrusted parsing and rendering
  // off the API event loop and terminate work that exceeds its deadline.
  const copy = Uint8Array.from(bytes);
  const worker = new Worker(new URL("./pdf-worker.mjs", import.meta.url), {
    workerData: { bytes: copy, page, inspection },
    transferList: [copy.buffer],
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 256 },
  });
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<PdfResult>((resolve, reject) => {
      const fail = () =>
        reject(new InvalidPdf("This PDF could not be processed."));
      deadline = setTimeout(fail, 15_000);
      worker.once("message", (result: PdfResult | { error: string }) => {
        if ("error" in result) reject(new InvalidPdf(result.error));
        else resolve(result);
      });
      worker.once("error", fail);
      worker.once("exit", fail);
    });
  } finally {
    clearTimeout(deadline);
    await worker.terminate();
  }
}

export async function validatePdf(bytes: Uint8Array) {
  const result = await processPdf(bytes);
  if (!("pageCount" in result)) throw new Error("Missing PDF page count.");
  return PdfPageNumberSchema.parse(result.pageCount);
}

export async function renderPdfPage(bytes: Uint8Array, page: number) {
  const result = await processPdf(bytes, page);
  if (!("picture" in result)) throw new Error("Missing PDF page picture.");
  return result.picture;
}

export async function inspectPdfPage(bytes: Uint8Array, page: number) {
  const result = await processPdf(bytes, page, "native-page");
  if (!("geometry" in result)) throw new Error("Missing PDF geometry result.");
  return result.geometry;
}

export async function inspectCapturePdf(bytes: Uint8Array) {
  if (bytes.byteLength > PageCaptureMaxPdfBytes)
    throw new InvalidPdf("Capture PDF exceeds its byte limit.");
  const result = await processPdf(bytes, undefined, "capture");
  if (!("pageBox" in result))
    throw new InvalidPdf("Missing capture page dimensions.");
  return result.pageBox;
}

export async function preparePdfPage(bytes: Uint8Array, page: number) {
  PdfPageNumberSchema.parse(page);
  const result = await processPdf(bytes, page, "prepare");
  if (!("preparation" in result)) throw new Error("Missing PDF preparation.");
  return result.preparation;
}

export const pdfProcessor: PdfProcessor = {
  validate: validatePdf,
  renderPage: renderPdfPage,
  inspectPage: inspectPdfPage,
  preparePage: preparePdfPage,
};

/** Read only retained text, in page order; no OCR, rendering or live fetch. */
export async function extractPdfText(bytes: Uint8Array): Promise<string[]> {
  const result = await processPdf(bytes, undefined, "text");
  if (!("textPages" in result)) throw new Error("Missing PDF text result.");
  return result.textPages;
}
