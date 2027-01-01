import { expect, it, vi } from "vitest";
import { runPdfOcrWorker } from "./pdf-ocr-worker.ts";

class TestWorker extends EventTarget {
  actions: { action: string; payload: object }[] = [];
  terminate = vi.fn();
  constructor(private reply: "resolve" | "reject" | "silent" = "resolve") {
    super();
  }
  postMessage(message: {
    workerId: string;
    jobId: string;
    action: string;
    payload: object;
  }) {
    this.actions.push(message);
    if (this.reply === "silent") return;
    queueMicrotask(() => {
      this.dispatchEvent(
        new MessageEvent("message", {
          data: { ...message, status: "progress", data: { progress: 0.5 } },
        }),
      );
      this.dispatchEvent(
        new MessageEvent("message", {
          data: {
            ...message,
            status: this.reply,
            data: message.action === "recognize" ? { tsv: "recognized" } : {},
          },
        }),
      );
    });
  }
}
function recognize(
  worker: TestWorker,
  signal = new AbortController().signal,
  progress = vi.fn(),
  timeout = 1000,
) {
  return runPdfOcrWorker(
    worker as unknown as Worker,
    "rvc://app/assets/core.js",
    new Uint8Array([1, 2]),
    new Uint8Array([3, 4]),
    signal,
    progress,
    timeout,
  );
}
it("initializes with bundled language bytes, recognizes locally and terminates", async () => {
  const worker = new TestWorker();
  const progress = vi.fn();
  await expect(recognize(worker, undefined, progress)).resolves.toBe(
    "recognized",
  );
  expect(worker.actions.map(({ action }) => action)).toEqual([
    "load",
    "loadLanguage",
    "initialize",
    "recognize",
  ]);
  expect(worker.actions[1]?.payload).toEqual({
    langs: [{ code: "eng", data: new Uint8Array([1, 2]) }],
    options: { cacheMethod: "none", gzip: true, lstmOnly: true },
  });
  expect(worker.actions[3]?.payload).toMatchObject({
    image: new Uint8Array([3, 4]),
    output: { text: false, tsv: true },
  });
  expect(progress.mock.calls.map(([n]) => n)).toEqual(
    [...new Set(progress.mock.calls.map(([n]) => n))].sort((a, b) => a - b),
  );
  expect(worker.terminate).toHaveBeenCalledOnce();
});
it("rejects worker errors and terminates before recognition", async () => {
  const worker = new TestWorker("reject");
  await expect(recognize(worker)).rejects.toThrow("Recognition worker failed");
  expect(worker.actions).toHaveLength(1);
  expect(worker.terminate).toHaveBeenCalledOnce();
});
it("cancels a stalled initialization and terminates", async () => {
  const worker = new TestWorker("silent");
  const controller = new AbortController();
  const pending = recognize(worker, controller.signal);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(worker.terminate).toHaveBeenCalledOnce();
});

it("terminates a silent worker at the bounded timeout", async () => {
  const worker = new TestWorker("silent");
  await expect(
    recognize(worker, undefined, undefined, 10),
  ).rejects.toMatchObject({
    name: "TimeoutError",
  });
  expect(worker.terminate).toHaveBeenCalledOnce();
});

it("ignores stale or mismatched worker replies and aborts without publishing progress", async () => {
  const worker = new TestWorker("silent");
  const controller = new AbortController();
  const progress = vi.fn();
  const pending = recognize(worker, controller.signal, progress);
  const reply = (workerId: string, jobId: string, action: string) => {
    worker.dispatchEvent(
      new MessageEvent("message", {
        data: { workerId, jobId, action, status: "resolve", data: {} },
      }),
    );
  };
  reply("old-worker", "load", "load");
  reply("pdf-ocr", "recognize", "load");
  reply("pdf-ocr", "load", "recognize");
  await Promise.resolve();
  expect(worker.actions.map(({ action }) => action)).toEqual(["load"]);
  expect(progress.mock.calls).toEqual([[10]]);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  reply("pdf-ocr", "load", "load");
  expect(progress.mock.calls).toEqual([[10]]);
  expect(worker.terminate).toHaveBeenCalledOnce();
});
