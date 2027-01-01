import { hostedOcrAssetRoot } from "./pdf-ocr-asset-paths.ts";

// Hosted binary assets are loaded only on recognition, not encoded into JS.
// The worker and the core's WASM must share a directory: Emscripten resolves
// its binary relative to the worker's location, not the imported core script.
export async function loadOcrAssets(signal: AbortSignal) {
  signal.throwIfAborted();
  const root = new URL(hostedOcrAssetRoot, location.href);
  const response = await fetch(new URL("eng.traineddata.gz", root), {
    signal,
    mode: "same-origin",
    redirect: "error",
  });
  if (!response.ok) throw new Error("Recognition language is unavailable.");
  return {
    workerPath: new URL("worker.min.js", root).href,
    corePath: new URL("tesseract-core-lstm.js", root).href,
    model: new Uint8Array(await response.arrayBuffer()),
  };
}
