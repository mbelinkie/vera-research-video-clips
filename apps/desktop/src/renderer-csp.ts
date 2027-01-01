// Only the named bundled OCR worker may compile WASM. No renderer or
// other asset gains that permission, and the worker cannot fetch remote data.
const rendererPolicy =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; frame-src https://www.youtube.com https://www.youtube-nocookie.com; connect-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'";
const ocrWorkerPolicy =
  "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src data:; object-src 'none'; base-uri 'none'; form-action 'none'";

export function rendererContentSecurityPolicy(path: string): string {
  return /^\/assets\/pdf-ocr-worker-[A-Za-z0-9_-]+\.js$/.test(path)
    ? ocrWorkerPolicy
    : rendererPolicy;
}
