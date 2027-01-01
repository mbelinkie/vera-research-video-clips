import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { Worker as NodeWorker } from "node:worker_threads";
import { createCanvas } from "@napi-rs/canvas";
import { expect, it } from "vitest";
import { runPdfOcrWorker } from "./pdf-ocr-worker.ts";
import { recognizedPdfWords } from "./pdf-ocr-model.ts";

const require = createRequire(import.meta.url);

// Exercise the pinned library's real worker protocol using its Node adapter.
// Browser/desktop asset loading and selection gestures are separate acceptance.
it("recognizes actual synthetic raster text using the bundled English model", async () => {
  const canvas = createCanvas(640, 200);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, 640, 200);
  ctx.fillStyle = "black";
  ctx.font = "42px sans-serif";
  ctx.fillText("Scanned evidence", 30, 65);
  ctx.fillText("Local recognition", 30, 135);
  const model = await readFile(
    require.resolve("@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz"),
  );
  const worker = new NodeWorker(
    require.resolve("tesseract.js/src/worker-script/node/index.js"),
  );
  class WorkerBridge extends EventTarget {
    constructor() {
      super();
      worker.on("message", (data) =>
        this.dispatchEvent(new MessageEvent("message", { data })),
      );
      worker.on("error", () => this.dispatchEvent(new Event("error")));
    }
    postMessage(message: unknown) {
      worker.postMessage(message);
    }
    terminate() {
      void worker.terminate();
    }
  }
  const bridge = new WorkerBridge();
  try {
    const tsv = await runPdfOcrWorker(
      bridge as unknown as Worker,
      "",
      model,
      canvas.toBuffer("image/png"),
      new AbortController().signal,
      () => {},
      15_000,
    );
    const words = recognizedPdfWords(tsv, 640, 200);
    expect(words.map(({ str }) => str).join(" ")).toMatch(
      /Scanned\s+evidence/i,
    );
    expect(words.map(({ str }) => str).join(" ")).toMatch(
      /Local\s+recognition/i,
    );
    expect(words[0]?.x).toBeGreaterThan(0);
    expect(words[0]?.y).toBeLessThan(0.4);
  } finally {
    await worker.terminate();
  }
}, 20_000);
