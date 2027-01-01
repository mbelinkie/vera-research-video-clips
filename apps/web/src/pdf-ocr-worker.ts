// Pinned Tesseract.js 6.0.1 worker protocol. We own the Worker directly:
// createWorker cannot terminate during initialization, and the desktop rvc:
// renderer cannot fetch a language URL. Pass bundled model bytes instead.
// The worker/core URLs are fixed app assets; no PDF bytes go over the network.
export async function runPdfOcrWorker(
  worker: Worker,
  corePath: string,
  model: Uint8Array,
  image: Uint8Array,
  signal: AbortSignal,
  onProgress: (percent: number) => void,
  timeoutMs = 120_000,
): Promise<string> {
  const stop = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  let previous = 0;
  const progress = (value: number) => {
    if (!stop.aborted && value > previous) {
      previous = value;
      onProgress(value);
    }
  };
  function call(
    action: string,
    payload: object,
    start: number,
    end: number,
  ): Promise<unknown> {
    stop.throwIfAborted();
    progress(start);
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        stop.removeEventListener("abort", abort);
        worker.removeEventListener("message", message);
        worker.removeEventListener("error", error);
        worker.removeEventListener("messageerror", error);
      };
      const abort = () => {
        cleanup();
        reject(stop.reason);
      };
      const error = () => {
        cleanup();
        reject(new Error("Recognition worker failed."));
      };
      const message = (event: MessageEvent) => {
        const data = event.data;
        if (
          data?.workerId !== "pdf-ocr" ||
          data.jobId !== action ||
          data.action !== action
        )
          return;
        if (data.status === "progress") {
          const fraction = data.data?.progress;
          if (typeof fraction === "number" && Number.isFinite(fraction))
            progress(
              Math.floor(
                start + (end - start) * Math.max(0, Math.min(1, fraction)),
              ),
            );
        } else if (data.status === "resolve") {
          cleanup();
          progress(end);
          resolve(data.data);
        } else if (data.status === "reject") error();
      };
      stop.addEventListener("abort", abort, { once: true });
      worker.addEventListener("message", message);
      worker.addEventListener("error", error);
      worker.addEventListener("messageerror", error);
      try {
        worker.postMessage({
          workerId: "pdf-ocr",
          jobId: action,
          action,
          payload,
        });
      } catch {
        error();
      }
    });
  }
  try {
    await call("load", { options: { lstmOnly: true, corePath } }, 10, 30);
    await call(
      "loadLanguage",
      {
        langs: [{ code: "eng", data: model }],
        options: { cacheMethod: "none", gzip: true, lstmOnly: true },
      },
      30,
      40,
    );
    await call("initialize", { langs: "eng", oem: 1, config: {} }, 40, 45);
    const data = await call(
      "recognize",
      {
        image,
        options: { tessedit_pageseg_mode: "3" },
        output: { text: false, tsv: true },
      },
      45,
      99,
    );
    stop.throwIfAborted();
    if (
      !data ||
      typeof data !== "object" ||
      !("tsv" in data) ||
      typeof data.tsv !== "string"
    )
      throw new Error("Recognition returned no text.");
    return data.tsv;
  } finally {
    worker.terminate();
  }
}
