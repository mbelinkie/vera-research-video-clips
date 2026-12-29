// Keep observations numeric and allowlisted: never include IDs, input text,
// paths, URLs, provider errors or request/response objects.
export type TranscriptTimingStage =
  | "request-acknowledgment"
  | "verified-reuse-acknowledgment"
  | "ready-for-review-visibility"
  | "shared-store-open"
  | "verified-cache-reopen"
  | "claim"
  | "first-claim-age"
  | "retry-claim-age"
  | "caption-discovery"
  | "caption-acquisition"
  /** The direct download failed, so yt-dlp had to be started again. */
  | "caption-direct-download"
  | "caption-normalization"
  | "media-acquisition"
  | "audio-duration"
  | "speech-to-text"
  | "alignment"
  | "translation"
  | "upload-grant"
  | "artifact-encoding"
  | "artifact-upload"
  | "finalize"
  | "attempt";

export type TranscriptTimingSample = {
  stage: TranscriptTimingStage;
  durationMs: number;
  outcome: "ok" | "error";
};

export type TranscriptTimingSink = (sample: TranscriptTimingSample) => void;

export function emitTranscriptTiming(
  sink: TranscriptTimingSink | undefined,
  sample: TranscriptTimingSample,
): void {
  // Instrumentation must not affect the outcome of authorized processing.
  try {
    sink?.(sample);
  } catch {
    // A diagnostic consumer is not part of the publication transaction.
  }
}

export async function timeTranscriptStage<T>(
  sink: TranscriptTimingSink | undefined,
  stage: TranscriptTimingStage,
  operation: () => T | Promise<T>,
  clock: () => number = () => performance.now(),
): Promise<T> {
  if (!sink) return operation();
  const started = clock();
  let outcome: TranscriptTimingSample["outcome"] = "error";
  try {
    const result = await operation();
    outcome = "ok";
    return result;
  } finally {
    emitTranscriptTiming(sink, {
      stage,
      durationMs: Math.max(0, clock() - started),
      outcome,
    });
  }
}

/** Measure synchronous encoding without adding an asynchronous yield. */
export function timeTranscriptEncoding<T>(
  sink: TranscriptTimingSink | undefined,
  operation: () => T,
): T {
  if (!sink) return operation();
  const started = performance.now();
  let outcome: TranscriptTimingSample["outcome"] = "error";
  try {
    const result = operation();
    outcome = "ok";
    return result;
  } finally {
    emitTranscriptTiming(sink, {
      stage: "artifact-encoding",
      durationMs: performance.now() - started,
      outcome,
    });
  }
}

/** A numeric summary, retaining failed attempts rather than hiding them. */
export function summarizeTranscriptTimings(
  samples: readonly TranscriptTimingSample[],
) {
  const groups = new Map<TranscriptTimingStage, TranscriptTimingSample[]>();
  for (const sample of samples) {
    const group = groups.get(sample.stage) ?? [];
    group.push(sample);
    groups.set(sample.stage, group);
  }
  return Object.fromEntries(
    [...groups].map(([stage, group]) => {
      const sorted = group
        .map((sample) => sample.durationMs)
        .sort((a, b) => a - b);
      const percentile = (p: number) =>
        sorted[Math.ceil(p * sorted.length) - 1]!;
      return [
        stage,
        {
          count: group.length,
          failures: group.filter((sample) => sample.outcome === "error").length,
          p50Ms: percentile(0.5),
          p95Ms: percentile(0.95),
        },
      ];
    }),
  );
}
