import { AnnotationMode, type PDFDocumentProxy } from "pdfjs-dist";
import { pdfPictureSize } from "@research-video/contracts/pdf-picture-sizing";
import { loadOcrAssets } from "./pdf-ocr-assets.ts";
import { recognizedPdfWords } from "./pdf-ocr-model.ts";
import { runPdfOcrWorker } from "./pdf-ocr-worker.ts";

export async function recognizePdfPage(
  pdf: PDFDocumentProxy,
  page: number,
  signal: AbortSignal,
  onProgress: (percent: number) => void,
) {
  signal.throwIfAborted();
  const selected = await pdf.getPage(page);
  const native = await selected.getTextContent({ disableNormalization: true });
  signal.throwIfAborted();
  if (native.items.some((item) => "str" in item && item.str.trim()))
    throw new Error("This page already has selectable text.");
  const natural = selected.getViewport({ scale: 1 });
  const size = pdfPictureSize(natural.width, natural.height);
  if (!size) throw new Error("Unsupported PDF page size.");
  const canvas = document.createElement("canvas");
  canvas.width = size.width;
  canvas.height = size.height;
  try {
    const viewport = selected.getViewport({ scale: size.scale });
    const render = selected.render({
      canvas,
      viewport,
      annotationMode: AnnotationMode.DISABLE,
      transform: [
        size.width / viewport.width,
        0,
        0,
        size.height / viewport.height,
        0,
        0,
      ],
    });
    const cancel = () => render.cancel();
    signal.addEventListener("abort", cancel, { once: true });
    try {
      await render.promise;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
    signal.throwIfAborted();
    const blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((value) =>
        value
          ? resolve(value)
          : reject(new Error("Could not read page picture.")),
      ),
    );
    const image = new Uint8Array(await blob.arrayBuffer());
    onProgress(5);
    const { workerPath, corePath, model } = await loadOcrAssets(signal);
    signal.throwIfAborted();
    const worker = new Worker(workerPath);
    const tsv = await runPdfOcrWorker(
      worker,
      corePath,
      model,
      image,
      signal,
      onProgress,
    );
    signal.throwIfAborted();
    return recognizedPdfWords(tsv, size.width, size.height);
  } finally {
    canvas.width = canvas.height = 0;
  }
}
