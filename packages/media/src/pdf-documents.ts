import type { QualifiedPdfPageGeometry } from "@research-video/contracts/research-pdf-page-manifest";
import { Worker } from "node:worker_threads";
import { MaxPdfBytes, PdfPageNumberSchema } from "@research-video/contracts";

export class InvalidPdf extends Error {
  readonly code = "invalid_pdf";
  readonly statusCode = 422;
}

export interface PdfProcessor {
  validate(bytes: Uint8Array): Promise<number>;
  renderPage(bytes: Uint8Array, page: number): Promise<Uint8Array>;
  inspectPage?(
    bytes: Uint8Array,
    page: number,
  ): Promise<QualifiedPdfPageGeometry | null>;
}

type PdfResult =
  | { pageCount: number }
  | { picture: Uint8Array }
  | { geometry: QualifiedPdfPageGeometry | null };

async function processPdf(
  bytes: Uint8Array,
  page?: number,
  inspectOnly = false,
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
    workerData: { bytes: copy, page, inspectOnly },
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
  const result = await processPdf(bytes, page, true);
  if (!("geometry" in result)) throw new Error("Missing PDF geometry result.");
  return result.geometry;
}

export const pdfProcessor: PdfProcessor = {
  validate: validatePdf,
  renderPage: renderPdfPage,
  inspectPage: inspectPdfPage,
};
