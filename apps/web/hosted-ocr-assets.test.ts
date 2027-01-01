import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { expect, it } from "vitest";
import { hostedOcrAsset } from "./hosted-ocr-assets.ts";
import { hostedOcrAssetRoot } from "./src/pdf-ocr-asset-paths.ts";

const require = createRequire(import.meta.url);

it("serves only the four pinned OCR assets as unchanged files in one versioned directory", () => {
  for (const [name, specifier, contentType] of [
    ["worker.min.js", "tesseract.js/dist/worker.min.js", "text/javascript"],
    [
      "tesseract-core-lstm.js",
      "tesseract.js-core/tesseract-core-lstm.js",
      "text/javascript",
    ],
    [
      "tesseract-core-lstm.wasm",
      "tesseract.js-core/tesseract-core-lstm.wasm",
      "application/wasm",
    ],
    [
      "eng.traineddata.gz",
      "@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz",
      "application/gzip",
    ],
  ] as const) {
    const asset = hostedOcrAsset(hostedOcrAssetRoot + name, "GET");
    expect(asset).toEqual({ path: require.resolve(specifier), contentType });
    expect(readFileSync(asset!.path).length).toBeGreaterThan(0);
  }
  const worker = new URL(
    hostedOcrAssetRoot + "worker.min.js",
    "https://example.test",
  );
  expect(new URL("tesseract-core-lstm.wasm", worker).pathname).toBe(
    hostedOcrAssetRoot + "tesseract-core-lstm.wasm",
  );
});

it("does not accept other files, path traversal, query strings or non-GET requests", () => {
  for (const url of [
    hostedOcrAssetRoot + "other.js",
    hostedOcrAssetRoot + "../worker.min.js",
    hostedOcrAssetRoot + "%2e%2e/worker.min.js",
    hostedOcrAssetRoot + "worker.min.js?other=1",
    "/assets/worker.min.js",
  ])
    expect(hostedOcrAsset(url, "GET")).toBeUndefined();
  expect(
    hostedOcrAsset(hostedOcrAssetRoot + "worker.min.js", "POST"),
  ).toBeUndefined();
});
