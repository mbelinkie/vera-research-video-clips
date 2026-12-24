import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { createCanvas } from "@napi-rs/canvas";
import {
  AnnotationMode,
  getDocument,
  VerbosityLevel,
} from "pdfjs-dist/legacy/build/pdf.mjs";

const { bytes, page, inspectCapture } = workerData;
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
  isEvalSupported: false,
  enableXfa: false,
  maxImageSize: 16_000_000,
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
  if (inspectCapture) {
    if (document.numPages !== 1)
      return { error: "Capture must contain exactly one page." };
    const selected = await document.getPage(1);
    const [x, y, right, bottom] = selected.view;
    if (
      x !== 0 ||
      y !== 0 ||
      selected.rotate !== 0 ||
      selected.userUnit !== 1 ||
      !Number.isFinite(right) ||
      !Number.isFinite(bottom) ||
      right <= 0 ||
      bottom <= 0
    )
      return { error: "Unsupported capture page geometry." };
    return { pageBox: { x, y, width: right, height: bottom } };
  }
  if (page === undefined) {
    // Resolve every declared page while still inside the bounded worker.
    for (let n = 1; n <= document.numPages; n++) await document.getPage(n);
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
