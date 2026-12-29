import { mkdir, mkdtemp, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";

import {
  ClaimedWordTimingJobSchema,
  CompleteWordTimingRequestSchema,
  WordTimingOutcomeSchema,
  type ClaimedWordTimingJob,
  type CompleteWordTimingRequest,
  type FailWordTimingRequest,
  type NormalizedTranscript,
  type WordTimingOutcome,
} from "@research-video/contracts";
import type { MediaAcquisitionProvider } from "@research-video/media";
import { AlignmentShutdownUnconfirmedError } from "@research-video/providers/alignment-local";

import type {
  createWorkerFailureLog,
  WorkerFailureStage,
} from "./failure-log.ts";
import {
  timeTranscriptStage,
  type TranscriptTimingSink,
} from "./transcript-timing.ts";
import {
  postWorkerJson,
  WorkerControlPlaneError,
  type ClaimingWorkerResult,
  type ClaimingWorkerRunner,
} from "./worker.ts";

export interface TranscriptAlignmentProvider {
  /** Measures the words of these lines only; every other word stays untimed. */
  align(input: {
    transcript: NormalizedTranscript;
    segmentIds: readonly string[];
    inputPath: string;
    scratchDirectory: string;
    signal: AbortSignal;
  }): Promise<NormalizedTranscript>;
}

export interface WordTimingControlPlane {
  /** Only clips last saved by `savedBefore` count; now when omitted. */
  claim(savedBefore?: Date): Promise<ClaimedWordTimingJob | undefined>;
  heartbeat(jobId: string, attempt: number): Promise<void>;
  complete(
    jobId: string,
    result: CompleteWordTimingRequest,
  ): Promise<WordTimingOutcome>;
  fail(jobId: string, failure: FailWordTimingRequest): Promise<void>;
}

class PreviousAlignmentPendingError extends Error {
  readonly code = "previous_alignment_pending";

  constructor() {
    super(
      "An earlier word alignment attempt must stop before retrying on this worker.",
    );
  }
}

async function alignExclusively(input: {
  alignment: TranscriptAlignmentProvider;
  transcript: NormalizedTranscript;
  segmentIds: readonly string[];
  inputPath: string;
  scratchDirectory: string;
  attemptMarker: string;
  signal: AbortSignal;
  timing?: TranscriptTimingSink | undefined;
}): Promise<NormalizedTranscript> {
  try {
    await mkdir(input.attemptMarker, { mode: 0o700 });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST")
      throw new PreviousAlignmentPendingError();
    throw error;
  }
  // A reclaimed lease can start another attempt before this process returns.
  // Keep the local marker when the engine's shutdown cannot be confirmed.
  let releaseMarker = true;
  try {
    input.signal.throwIfAborted();
    const aligned = await timeTranscriptStage(input.timing, "alignment", () =>
      input.alignment.align({
        transcript: input.transcript,
        segmentIds: input.segmentIds,
        inputPath: input.inputPath,
        scratchDirectory: input.scratchDirectory,
        signal: input.signal,
      }),
    );
    input.signal.throwIfAborted();
    return aligned;
  } catch (error) {
    releaseMarker = !(error instanceof AlignmentShutdownUnconfirmedError);
    throw error;
  } finally {
    if (releaseMarker) await rmdir(input.attemptMarker);
  }
}

export type WordTimingWorkerOptions = {
  controlPlane: WordTimingControlPlane;
  media: Pick<MediaAcquisitionProvider, "acquireAuthorizedSource">;
  alignment: () => Promise<TranscriptAlignmentProvider>;
  scratchRoot: string;
  heartbeatIntervalMs: number;
  /** Asked before every video: how far back to look, or nothing to wait. */
  schedule?: () => Promise<Date | undefined>;
  /** Stops an alignment in progress; unlike captions it can simply resume. */
  signal?: AbortSignal;
  timing?: TranscriptTimingSink;
  logFailure?: ReturnType<typeof createWorkerFailureLog>["report"];
  completionRetryMs?: number;
};

/** Measures the words of logged clips, one video at a time. It shares no lane
 * with transcription, so it never holds up the next pasted link. */
export class ClaimingWordTimingWorker implements ClaimingWorkerRunner {
  constructor(private readonly options: WordTimingWorkerOptions) {}

  async runOnce(): Promise<ClaimingWorkerResult> {
    const { controlPlane } = this.options;
    const savedBefore = await this.options.schedule?.();
    if (this.options.schedule && !savedBefore) return "idle";
    const job = await controlPlane.claim(savedBefore);
    if (!job) return "idle";

    const lease = new AbortController();
    let heartbeat: Promise<void> | undefined;
    const timer = setInterval(() => {
      heartbeat ??= controlPlane
        .heartbeat(job.jobId, job.attempt)
        .catch((error: unknown) => lease.abort(error))
        .finally(() => (heartbeat = undefined));
    }, this.options.heartbeatIntervalMs);
    timer.unref?.();
    const signal = this.options.signal
      ? AbortSignal.any([lease.signal, this.options.signal])
      : lease.signal;
    let stage: WorkerFailureStage = "getting the audio";
    try {
      const result = await this.measure(job, signal, (next) => (stage = next));
      stage = "saving the result";
      await this.complete(job.jobId, result, signal);
      return "processed";
    } catch (error) {
      try {
        this.options.logFailure?.(
          lease.signal.aborted ? lease.signal.reason : error,
          {
            stage,
            jobId: job.jobId,
            attempt: job.attempt,
            stopped:
              this.options.signal?.aborted === true &&
              signal.reason === this.options.signal.reason,
            heartbeatFailed: lease.signal.aborted,
          },
        );
      } catch {
        // An error in diagnostics must not prevent reporting the job failure.
      }
      try {
        await controlPlane.fail(job.jobId, failureFrom(error, job.attempt));
        return "failed";
      } catch {
        return "lease-lost";
      }
    } finally {
      clearInterval(timer);
      await heartbeat;
    }
  }

  private async measure(
    job: ClaimedWordTimingJob,
    signal: AbortSignal,
    setStage: (stage: WorkerFailureStage) => void,
  ): Promise<CompleteWordTimingRequest> {
    const { media, scratchRoot, timing } = this.options;
    await mkdir(scratchRoot, { recursive: true, mode: 0o700 });
    const scratch = await mkdtemp(
      join(scratchRoot, `${job.jobId}-a${job.attempt}-`),
    );
    let retainScratch = false;
    try {
      setStage("timing the words");
      const alignment = await this.options.alignment();
      setStage("getting the audio");
      const audio = await timeTranscriptStage(timing, "media-acquisition", () =>
        media.acquireAuthorizedSource(job.providerMediaId, scratch, signal),
      );
      signal.throwIfAborted();
      setStage("timing the words");
      const aligned = await alignExclusively({
        alignment,
        transcript: job.transcript,
        segmentIds: job.segmentIds,
        inputPath: audio.scratchPath,
        scratchDirectory: scratch,
        attemptMarker: join(scratchRoot, `.alignment-${job.jobId}`),
        signal,
        timing,
      });
      const asked = new Set(job.segmentIds);
      return CompleteWordTimingRequestSchema.parse({
        attempt: job.attempt,
        artifactId: aligned.track.alignment?.artifactId,
        ...(aligned.track.alignment?.audio
          ? { audio: aligned.track.alignment.audio }
          : {}),
        tokens: aligned.tokens
          .filter(({ segmentId }) => asked.has(segmentId))
          .map((token) =>
            token.alignmentStatus === "acoustic"
              ? {
                  tokenId: token.id,
                  status: "acoustic",
                  startMs: token.startMs,
                  endMs: token.endMs,
                }
              : {
                  tokenId: token.id,
                  status: "unaligned",
                  startMs: null,
                  endMs: null,
                },
          ),
      });
    } catch (error) {
      retainScratch = error instanceof AlignmentShutdownUnconfirmedError;
      throw error;
    } finally {
      if (!retainScratch) await rm(scratch, { recursive: true, force: true });
    }
  }

  /** Alignment can take many minutes; a dropped response must not repeat it.
   * The catalog answers a repeated completion with its first outcome. */
  private async complete(
    jobId: string,
    result: CompleteWordTimingRequest,
    signal: AbortSignal,
  ): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await this.options.controlPlane.complete(jobId, result);
        return;
      } catch (error) {
        const refused =
          error instanceof WorkerControlPlaneError && error.statusCode < 500;
        if (refused || attempt === 3 || signal.aborted) throw error;
        await new Promise((resolve) =>
          setTimeout(resolve, this.options.completionRetryMs ?? 2_000),
        );
      }
    }
  }
}

function failureFrom(error: unknown, attempt: number): FailWordTimingRequest {
  // Provider errors may embed private paths or URLs: persist fixed codes only.
  if (
    error instanceof AlignmentShutdownUnconfirmedError ||
    error instanceof PreviousAlignmentPendingError
  )
    return { attempt, code: error.code, retryable: false };
  return { attempt, code: "word_timing_failed", retryable: true };
}

export class HttpWordTimingControlPlane implements WordTimingControlPlane {
  constructor(
    private readonly options: {
      baseUrl: string;
      authorization: string;
      leaseSeconds: number;
      fetcher?: typeof fetch;
    },
  ) {}

  async claim(savedBefore?: Date) {
    const claimed = await this.post("claim", {
      leaseSeconds: this.options.leaseSeconds,
      ...(savedBefore ? { savedBefore: savedBefore.toISOString() } : {}),
    });
    return claimed === undefined
      ? undefined
      : ClaimedWordTimingJobSchema.parse(claimed);
  }

  async heartbeat(jobId: string, attempt: number) {
    const { leaseSeconds } = this.options;
    await this.post(
      `${encodeURIComponent(jobId)}/heartbeat`,
      { attempt, leaseSeconds },
      AbortSignal.timeout(Math.floor((leaseSeconds * 1_000) / 3)),
    );
  }

  async complete(jobId: string, result: CompleteWordTimingRequest) {
    return WordTimingOutcomeSchema.parse(
      await this.post(`${encodeURIComponent(jobId)}/complete`, result),
    );
  }

  async fail(jobId: string, failure: FailWordTimingRequest) {
    await this.post(`${encodeURIComponent(jobId)}/fail`, failure);
  }

  private post(path: string, body: unknown, signal?: AbortSignal) {
    return postWorkerJson(
      this.options,
      `/api/transcription-jobs/word-timing/${path}`,
      body,
      signal,
    );
  }
}
