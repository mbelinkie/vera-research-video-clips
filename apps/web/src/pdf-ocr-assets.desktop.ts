import workerUrl from "tesseract.js/dist/worker.min.js?url";
import coreUrl from "tesseract.js-core/tesseract-core-lstm.wasm.js?url";

// The desktop's non-fetchable rvc: scheme needs the packaged, self-contained
// core and a lazy module for the model. Keep that exception out of hosted builds.
const models = import.meta.glob<string>(
  "../../../node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz",
  { query: "?url&inline", import: "default" },
);

export async function loadOcrAssets(signal: AbortSignal) {
  signal.throwIfAborted();
  const load = Object.values(models)[0];
  if (!load) throw new Error("Recognition language is unavailable.");
  const data = await load();
  signal.throwIfAborted();
  return {
    workerPath: new URL(workerUrl, location.href).href,
    corePath: new URL(coreUrl, location.href).href,
    model: Uint8Array.from(atob(data.slice(data.indexOf(",") + 1)), (byte) =>
      byte.charCodeAt(0),
    ),
  };
}
