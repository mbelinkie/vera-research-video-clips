import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { Plugin } from "vite";
import { hostedOcrAssetRoot } from "./src/pdf-ocr-asset-paths.ts";

const require = createRequire(import.meta.url);
const files = {
  "worker.min.js": ["tesseract.js/dist/worker.min.js", "text/javascript"],
  "tesseract-core-lstm.js": [
    "tesseract.js-core/tesseract-core-lstm.js",
    "text/javascript",
  ],
  "tesseract-core-lstm.wasm": [
    "tesseract.js-core/tesseract-core-lstm.wasm",
    "application/wasm",
  ],
  "eng.traineddata.gz": [
    "@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz",
    "application/gzip",
  ],
} as const;
const assets = new Map(
  Object.entries(files).map(([name, [specifier, contentType]]) => [
    hostedOcrAssetRoot + name,
    { path: require.resolve(specifier), contentType },
  ]),
);

export function hostedOcrAsset(
  url: string | undefined,
  method: string | undefined,
) {
  return method === "GET" && url ? assets.get(url) : undefined;
}

// Copy only these locked dependency assets unchanged. Use the identical URL
// layout in dev and production; do not expose arbitrary filesystem paths.
export function hostedOcrAssetsPlugin(): Plugin {
  let building = false;
  return {
    name: "vera-hosted-ocr-assets",
    configResolved(config) {
      building = config.command === "build";
    },
    buildStart() {
      if (!building) return;
      for (const [url, asset] of assets)
        this.emitFile({
          type: "asset",
          fileName: url.slice(1),
          source: readFileSync(asset.path),
        });
    },
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const asset = hostedOcrAsset(request.url, request.method);
        if (!asset) return next();
        response.setHeader("Content-Type", asset.contentType);
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.end(readFileSync(asset.path));
      });
    },
  };
}
