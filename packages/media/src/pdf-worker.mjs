import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { createCanvas } from "@napi-rs/canvas";
import {
  AnnotationMode,
  getDocument,
  VerbosityLevel,
} from "pdfjs-dist/legacy/build/pdf.mjs";

const { bytes, page } = workerData;
const root = dirname(
  createRequire(import.meta.url).resolve("pdfjs-dist/package.json"),
);
const assetDirectory = (name) => join(root, name) + "/";
const loading = getDocument({
  data: bytes,
  cMapUrl: assetDirectory("cmaps"),
  standardFontDataUrl: assetDirectory("standard_fonts"),
  wasmUrl: assetDirectory("wasm"),
  stopAtErrors: true,
  // Hard image cap: 40 MP admits a 600 dpi letter/A4 scan (~33.7 MP) while
  // bounding decoded-image memory. Do not remove. Measured: rendering a 33.7 MP
  // page peaks ~440 MB above baseline RSS, almost all native buffers outside
  // the worker's 256 MB V8 old-generation limit (pdf-documents.ts); that limit
  // is not what bounds it (the render also passes at 64 MB). This cap and the
  // 15 s deadline are the real bounds.
  maxImageSize: 40_000_000,
  canvasMaxAreaInBytes: 64_000_000,
  verbosity: VerbosityLevel.ERRORS,
});

async function process() {
  const document = await loading.promise;
  if (
    !Number.isSafeInteger(document.numPages) ||
    document.numPages < 1 ||
    document.numPages > 1000
  )
    return { error: "Choose a PDF with 1 to 1,000 pages." };
  if (page === undefined) {
    await document.getPage(1);
    return { pageCount: document.numPages };
  }
  if (!Number.isSafeInteger(page) || page < 1 || page > document.numPages)
    return { error: "The selected page is outside this PDF." };
  const selected = await document.getPage(page);
  const size = selected.getViewport({ scale: 1 });
  const scale = Math.min(
    2560 / Math.max(size.width, size.height),
    Math.sqrt(5_000_000 / (size.width * size.height)),
  );
  const viewport = selected.getViewport({ scale });
  const width = Math.round(viewport.width);
  const height = Math.round(viewport.height);
  if (
    !Number.isFinite(scale) ||
    width < 1 ||
    height < 1 ||
    width > 2560 ||
    height > 2560
  )
    return { error: "This PDF page has unsupported dimensions." };
  const canvas = createCanvas(width, height);
  await selected.render({
    canvas: null,
    canvasContext: canvas.getContext("2d"),
    viewport,
    transform: [width / viewport.width, 0, 0, height / viewport.height, 0, 0],
    annotationMode: AnnotationMode.DISABLE,
  }).promise;
  return { picture: canvas.toBuffer("image/png") };
}

let result;
try {
  result = await process();
} catch (error) {
  result = {
    error:
      error?.name === "PasswordException"
        ? "Password-protected PDFs cannot be imported."
        : "This PDF is damaged or could not be read.",
  };
} finally {
  await loading.destroy();
}
parentPort.postMessage(result);
