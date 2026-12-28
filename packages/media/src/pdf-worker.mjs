import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import {
  maxPdfImagePixels,
  pdfPictureSize,
  registeredPdfPictureSize,
} from "@research-video/contracts/pdf-picture-sizing";
import { createCanvas } from "@napi-rs/canvas";
import {
  AnnotationMode,
  getDocument,
  VerbosityLevel,
} from "pdfjs-dist/legacy/build/pdf.mjs";

const { bytes, page, inspection } = workerData;
const inspectOnly = inspection === "native-page";
const inspectCapture = inspection === "capture";
const extractText = inspection === "text";
const prepare = inspection === "prepare";
// PDF.js may transfer the backing buffer. Preserve exact bytes for the
// independent page-box and import image-dictionary readers.
const validateImport = page === undefined && !inspectCapture && !extractText;
const original =
  inspectOnly || validateImport ? Uint8Array.from(bytes) : undefined;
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
  maxImageSize: maxPdfImagePixels,
  canvasMaxAreaInBytes: 64_000_000,
  verbosity: VerbosityLevel.ERRORS,
});

// Inspect image XObjects, including those in nested form resources and
// inherited page resources. This deliberately checks the declared resources
// conservatively, even if a particular drawing operation does not use one.
async function findOversizedImagePage(original, pageCount) {
  const { PDFDocument, PDFDict, PDFName, PDFNumber, PDFStream } =
    await import("pdf-lib");
  try {
    const inspected = await PDFDocument.load(original, {
      updateMetadata: false,
      throwOnInvalidObject: true,
    });
    if (inspected.getPageCount() !== pageCount)
      throw new Error("PDF page counts disagree.");
    const name = (value) => PDFName.of(value);
    const checked = new Set();
    for (const [index, page] of inspected.getPages().entries()) {
      const pending = [page.node.Resources()];
      while (pending.length) {
        const resources = pending.pop();
        if (!(resources instanceof PDFDict) || checked.has(resources)) continue;
        checked.add(resources);
        const xobjects = resources.lookup(name("XObject"));
        if (!(xobjects instanceof PDFDict)) continue;
        for (const key of xobjects.keys()) {
          const object = xobjects.lookup(key);
          if (!(object instanceof PDFStream) || checked.has(object)) continue;
          checked.add(object);
          const subtype = object.dict.lookup(name("Subtype"));
          if (subtype === name("Image")) {
            const width = object.dict.lookup(name("Width"));
            const height = object.dict.lookup(name("Height"));
            if (
              width instanceof PDFNumber &&
              height instanceof PDFNumber &&
              width.asNumber() * height.asNumber() > maxPdfImagePixels
            )
              return index + 1;
          } else if (subtype === name("Form")) {
            pending.push(object.dict.lookup(name("Resources")));
          }
        }
      }
    }
    return null;
  } catch {
    // PDF.js has already opened the file and resolved every declared page.
    // pdf-lib cannot decrypt permission-restricted PDFs and may fail to
    // inspect other readable files. Only this supplementary check is optional.
    return null;
  }
}

async function process() {
  const document = await loading.promise;
  if (
    !Number.isSafeInteger(document.numPages) ||
    document.numPages < 1 ||
    document.numPages > 1000
  )
    return { error: "Choose a PDF with 1 to 1,000 pages." };
  if (extractText) {
    const textPages = [];
    let characters = 0;
    for (let n = 1; n <= document.numPages; n++) {
      const selected = await document.getPage(n);
      const content = await selected.getTextContent();
      const parts = [];
      for (const item of content.items) {
        if (typeof item.str !== "string") continue;
        characters += item.str.length + 1;
        if (characters > 2_000_000)
          return { error: "PDF text exceeds the scanning limit." };
        parts.push(item.str + (item.hasEOL ? "\n" : " "));
      }
      textPages.push(parts.join(""));
      selected.cleanup();
    }
    return { textPages };
  }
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
    // Resolve every declared page in PDF.js, then inspect compressed image
    // dictionaries without decoding their pixels. A render probe is not
    // sufficient: PDF.js can resolve a render with an oversized image omitted.
    for (let n = 1; n <= document.numPages; n++) await document.getPage(n);
    const oversizedPage = await findOversizedImagePage(
      original,
      document.numPages,
    );
    if (oversizedPage !== null)
      return {
        error: `Page ${oversizedPage} contains an image resource that is too large to display. Reduce its resolution and try again.`,
      };
    return { pageCount: document.numPages };
  }
  if (!Number.isSafeInteger(page) || page < 1 || page > document.numPages)
    return { error: "The selected page is outside this PDF." };
  const selected = await document.getPage(page);
  const size = selected.getViewport({ scale: 1 });
  // Only a page Timeline could use as a PDF needs the exact-shape picture.
  const picture = (
    selected.rotate === 0 && selected.userUnit === 1
      ? registeredPdfPictureSize
      : pdfPictureSize
  )(size.width, size.height);
  if (!picture) return { error: "This PDF page has unsupported dimensions." };
  if (inspectOnly) {
    // The display API reports the effective intersection of MediaBox and
    // CropBox, not both boxes. Confirm each independently, and refuse rather
    // than infer a full-page registration from that intersection.
    try {
      if (
        document.numPages > 100 ||
        original.byteLength > 16 * 1024 * 1024 ||
        selected.rotate !== 0 ||
        selected.userUnit !== 1
      )
        return { geometry: null };
      const { PDFDocument } = await import("pdf-lib");
      const inspected = await PDFDocument.load(original, {
        updateMetadata: false,
        throwOnInvalidObject: true,
      });
      if (
        inspected.isEncrypted ||
        inspected.getPageCount() !== document.numPages
      )
        return { geometry: null };
      const inspectedPage = inspected.getPage(page - 1);
      const media = inspectedPage.getMediaBox();
      const crop = inspectedPage.getCropBox();
      if (
        inspectedPage.getRotation().angle !== 0 ||
        media.x !== 0 ||
        media.y !== 0 ||
        crop.x !== 0 ||
        crop.y !== 0 ||
        crop.width !== media.width ||
        crop.height !== media.height ||
        size.width !== media.width ||
        size.height !== media.height ||
        selected.view[0] !== 0 ||
        selected.view[1] !== 0 ||
        selected.view[2] !== media.width ||
        selected.view[3] !== media.height ||
        Math.abs(
          (picture.width / media.width) * media.height - picture.height,
        ) > 1e-7
      )
        return { geometry: null };
      return {
        geometry: {
          width: media.width,
          height: media.height,
          rasterWidth: picture.width,
          rasterHeight: picture.height,
        },
      };
    } catch {
      return { geometry: null };
    }
  }
  const { scale, width, height } = picture;
  const viewport = selected.getViewport({ scale });
  const canvas = createCanvas(width, height);
  await selected.render({
    canvas: null,
    canvasContext: canvas.getContext("2d"),
    viewport,
    transform: [width / viewport.width, 0, 0, height / viewport.height, 0, 0],
    annotationMode: AnnotationMode.DISABLE,
  }).promise;
  if (prepare) {
    // Stream text; no full-document text index or retained full-size raster.
    const reader = selected
      .streamTextContent({ disableNormalization: true })
      .getReader();
    let hasText = false;
    let itemsRead = 0;
    let streamFinished = false;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          streamFinished = true;
          break;
        }
        itemsRead += value.items.length;
        if (itemsRead > 200_000)
          return { error: "PDF page text exceeds its preparation limit." };
        if (
          value.items.some(
            (item) => typeof item.str === "string" && /\S/u.test(item.str),
          )
        ) {
          hasText = true;
          break;
        }
      }
    } finally {
      // PDF.js requires an Error reason for early stream cancellation.
      if (!streamFinished)
        await reader.cancel(new Error("PDF preparation text probe finished."));
    }
    const labels = await document.getPageLabels();
    const label = labels?.[page - 1]?.slice(0, 256) ?? null;
    let thumbnail = null;
    if (page === 1) {
      const ratio = Math.min(1, 192 / Math.max(width, height));
      const preview = createCanvas(
        Math.max(1, Math.round(width * ratio)),
        Math.max(1, Math.round(height * ratio)),
      );
      preview
        .getContext("2d")
        .drawImage(canvas, 0, 0, preview.width, preview.height);
      thumbnail = preview.toBuffer("image/png");
      if (thumbnail.byteLength > 256 * 1024)
        return { error: "PDF thumbnail exceeds its bound." };
    }
    return { preparation: { hasText, label, thumbnail } };
  }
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
