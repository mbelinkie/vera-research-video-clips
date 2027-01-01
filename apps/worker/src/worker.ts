import { sharedClaimRunner } from "./shared-worker-admission.ts";
import type { SharedProcessAdmission } from "../../../scripts/pilot-host/shared-process-admission.ts";
import {
  ApiErrorSchema,
  ClaimedTranscriptionJobSchema,
  TranscriptSourcePlanSchema,
  WorkerClaimRequestSchema,
  WorkerFailureRequestSchema,
  type SpeechProgress,
  WorkerHeartbeatRequestSchema,
  WorkerHeartbeatResponseSchema,
  WorkerObserveLanguageEvidenceRequestSchema,
  WorkerObserveLanguageEvidenceResponseSchema,
  WorkerSourcePlanRequestSchema,
  type ClaimedTranscriptionJob,
  type Job,
  type TranscriptSourcePlan,
  type WorkerFailureRequest,
  type WorkerLease,
  type WorkerObserveLanguageEvidenceRequest,
  type WorkerObserveLanguageEvidenceResponse,
  type WorkerProgressStage,
  rightsBasisRequiredMessage,
} from "@research-video/contracts";
import { workCanceledCode } from "@research-video/providers";
import type { JobQueue } from "@research-video/sync";

import { budgetDenialMessage, isBudgetDenialCode } from "./budget-denial.ts";

import {
  emitTranscriptTiming,
  timeTranscriptStage,
  type TranscriptTimingSink,
} from "./transcript-timing.ts";

export type JobExecutor = (job: Job) => Promise<void>;

export type QueueWorkerOptions = {
  visibilitySeconds?: number;
  visibilityRenewalMs?: number;
};

export class Worker {
  readonly #visibilitySeconds: number;
  readonly #visibilityRenewalMs: number;

  constructor(
    private readonly queue: JobQueue<Job>,
    private readonly execute: JobExecutor,
    options: QueueWorkerOptions = {},
  ) {
    this.#visibilitySeconds = options.visibilitySeconds ?? 120;
    this.#visibilityRenewalMs = options.visibilityRenewalMs ?? 40_000;
  }

  async runOnce(): Promise<"idle" | "completed" | "released"> {
    const message = await this.queue.receive();
    if (!message) return "idle";

    let renewal: Promise<void> | undefined;
    const renew = () => {
      if (renewal) return;
      renewal = this.queue
        .extendVisibility(message.receipt, this.#visibilitySeconds)
        .then(() => undefined)
        .catch(() => undefined)
        .finally(() => {
          renewal = undefined;
        });
    };
    const timer = setInterval(renew, this.#visibilityRenewalMs);
    timer.unref?.();

    try {
      await this.execute(message.payload);
      clearInterval(timer);
      await renewal;
      await this.queue.acknowledge(message.receipt);
      return "completed";
    } catch {
      clearInterval(timer);
      await renewal;
      await this.queue.release(message.receipt);
      return "released";
    }
  }
}

export interface TranscriptionWorkerControlPlane {
  claim(): Promise<ClaimedTranscriptionJob | undefined>;
  heartbeat(
    jobId: string,
    attempt: number,
    stage: WorkerProgressStage,
    progress?: SpeechProgress,
  ): Promise<WorkerLease>;
  recordSourcePlan(
    jobId: string,
    attempt: number,
    plan: TranscriptSourcePlan,
  ): Promise<void>;
  observeLanguageEvidence(
    jobId: string,
    request: WorkerObserveLanguageEvidenceRequest,
  ): Promise<WorkerObserveLanguageEvidenceResponse>;
  fail(jobId: string, failure: WorkerFailureRequest): Promise<void>;
  /** Puts a claimed job back in line for the lane that runs speech work. */
  sendToSpeechLane?(jobId: string, attempt: number): Promise<void>;
}

export interface WorkerVisibilityLease {
  renew(
    jobId: string,
    attempt: number,
    visibilitySeconds: number,
  ): Promise<void>;
}

export type TranscriptionExecutionContext = {
  signal: AbortSignal;
  timing?: TranscriptTimingSink;
  setStage(stage: WorkerProgressStage): Promise<void>;
  /** Tells Research how much of the speech is done, `reachedMs` after starting. */
  reportProgress(percent: number, reachedMs: number): void;
  recordSourcePlan(plan: TranscriptSourcePlan): Promise<void>;
  observeLanguageEvidence(
    request: WorkerObserveLanguageEvidenceRequest,
  ): Promise<WorkerObserveLanguageEvidenceResponse>;
};

/** The catalog has persisted an actionable language state and released the lease. */
export class ActionableLanguageGateError extends Error {
  readonly code = "language_gate_actionable";
  constructor() {
    super("Language evidence requires researcher action before provider work.");
  }
}

/** This lane only reads captions, and the job needs the video's audio. */
export class SpeechLaneRequiredError extends Error {
  readonly code = "speech_lane_required";
  constructor() {
    super("This job needs the lane that runs speech work.");
  }
}

export type TranscriptionJobExecutor = (
  claimed: ClaimedTranscriptionJob,
  context: TranscriptionExecutionContext,
) => Promise<void>;

export type ClaimingWorkerOptions = {
  timing?: TranscriptTimingSink;
  heartbeatIntervalMs?: number;
  visibilitySeconds?: number;
};

export class ClaimingTranscriptionWorker {
  readonly #heartbeatIntervalMs: number;
  readonly #timing: TranscriptTimingSink | undefined;
  readonly #visibilitySeconds: number;

  constructor(
    private readonly controlPlane: TranscriptionWorkerControlPlane,
    private readonly execute: TranscriptionJobExecutor,
    private readonly visibility?: WorkerVisibilityLease,
    options: ClaimingWorkerOptions = {},
  ) {
    this.#timing = options.timing;
    this.#heartbeatIntervalMs = options.heartbeatIntervalMs ?? 40_000;
    this.#visibilitySeconds = options.visibilitySeconds ?? 120;
  }

  async runOnce(): Promise<
    | "idle"
    | "processed"
    | "actionable"
    | "failed"
    | "lease-lost"
    | "sent-to-speech"
  > {
    const claimed = await timeTranscriptStage(this.#timing, "claim", () =>
      this.controlPlane.claim(),
    );
    if (!claimed) return "idle";

    const { id: jobId } = claimed.job;
    const { attempt } = claimed.lease;
    // Elapsed age, not pure queue wait: retry age includes prior attempts/backoff.
    const age =
      Date.parse(claimed.lease.claimedAt) - Date.parse(claimed.job.createdAt);
    if (Number.isFinite(age) && age >= 0) {
      emitTranscriptTiming(this.#timing, {
        stage: attempt === 1 ? "first-claim-age" : "retry-claim-age",
        durationMs: age,
        outcome: "ok",
      });
    }
    const abortController = new AbortController();
    let stage: WorkerProgressStage = "resolving";
    let progress:
      { percent: number; reachedMs: number; at: number } | undefined;
    let heartbeatFailure: unknown;
    let heartbeat: Promise<void> | undefined;
    let observingLanguageEvidence = false;
    let actionable = false;

    const renew = () => {
      if (heartbeat || heartbeatFailure || observingLanguageEvidence)
        return heartbeat;
      heartbeat = (async () => {
        try {
          await this.controlPlane.heartbeat(
            jobId,
            attempt,
            stage,
            progress && {
              percent: progress.percent,
              reachedMs: progress.reachedMs,
              elapsedMs:
                progress.reachedMs +
                Math.round(performance.now() - progress.at),
            },
          );
          await this.visibility
            ?.renew(jobId, attempt, this.#visibilitySeconds)
            .catch(() => undefined);
        } catch (error) {
          heartbeatFailure = error;
          abortController.abort(error);
        } finally {
          heartbeat = undefined;
        }
      })();
      return heartbeat;
    };

    const timer = setInterval(() => void renew(), this.#heartbeatIntervalMs);
    timer.unref?.();
    const context: TranscriptionExecutionContext = {
      signal: abortController.signal,
      ...(this.#timing ? { timing: this.#timing } : {}),
      setStage: async (nextStage) => {
        stage = nextStage;
        await renew();
        if (heartbeatFailure) throw heartbeatFailure;
      },
      reportProgress: (percent, reachedMs) => {
        progress = {
          percent,
          reachedMs: Math.round(reachedMs),
          at: performance.now(),
        };
        void renew();
      },
      recordSourcePlan: async (plan) => {
        await this.controlPlane.recordSourcePlan(jobId, attempt, plan);
      },
      observeLanguageEvidence: async (request) => {
        observingLanguageEvidence = true;
        try {
          const observed = await this.controlPlane.observeLanguageEvidence(
            jobId,
            request,
          );
          actionable = observed.gate.state !== "ready";
          return observed;
        } finally {
          observingLanguageEvidence = false;
        }
      },
    };

    const started = performance.now();
    let outcome: "ok" | "error" = "error";
    try {
      // Executors return only after their durable completion/finalize call succeeds.
      await this.execute(claimed, context);
      clearInterval(timer);
      await heartbeat;
      if (heartbeatFailure) throw heartbeatFailure;
      outcome = "ok";
      return "processed";
    } catch (error) {
      clearInterval(timer);
      await heartbeat;
      if (
        error instanceof SpeechLaneRequiredError &&
        this.controlPlane.sendToSpeechLane
      ) {
        try {
          await this.controlPlane.sendToSpeechLane(jobId, attempt);
          outcome = "ok";
          return "sent-to-speech";
        } catch {
          // Its lease expires and the job is claimed again.
          return "lease-lost";
        }
      }
      if (error instanceof ActionableLanguageGateError || actionable) {
        return "actionable";
      }
      try {
        await this.controlPlane.fail(jobId, failureFrom(error, attempt));
        return "failed";
      } catch {
        return "lease-lost";
      }
    } finally {
      emitTranscriptTiming(this.#timing, {
        stage: "attempt",
        durationMs: performance.now() - started,
        outcome,
      });
    }
  }
}

export type ClaimingWorkerResult = Awaited<
  ReturnType<ClaimingTranscriptionWorker["runOnce"]>
>;

export interface ClaimingWorkerRunner {
  runOnce(): Promise<ClaimingWorkerResult>;
}

export type TranscriptionWorkerServiceOptions = {
  sharedAdmission?: SharedProcessAdmission;
  concurrency?: number;
  idlePollMs?: number;
  errorBackoffMs?: number;
  onUnexpectedError?: (error: unknown) => void;
  wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
};

export type TranscriptionWorkerServiceSummary = {
  processed: number;
  actionable: number;
  failed: number;
  leaseLost: number;
  unexpectedErrors: number;
};

/**
 * Runs a fixed number of claim loops. Aborting stops new claims and polling;
 * work already claimed is allowed to finish so its lease can be finalized.
 */
export class TranscriptionWorkerService {
  private readonly worker: ClaimingWorkerRunner;
  readonly #concurrency: number;
  readonly #idlePollMs: number;
  readonly #errorBackoffMs: number;
  readonly #onUnexpectedError: ((error: unknown) => void) | undefined;
  readonly #wait: (milliseconds: number, signal: AbortSignal) => Promise<void>;

  constructor(
    worker: ClaimingWorkerRunner,
    options: TranscriptionWorkerServiceOptions = {},
  ) {
    this.worker = options.sharedAdmission
      ? sharedClaimRunner(worker, options.sharedAdmission)
      : worker;
    this.#concurrency = boundedInteger(
      options.concurrency ?? 1,
      1,
      8,
      "concurrency",
    );
    this.#idlePollMs = boundedInteger(
      options.idlePollMs ?? 2_000,
      1,
      60_000,
      "idlePollMs",
    );
    this.#errorBackoffMs = boundedInteger(
      options.errorBackoffMs ?? 5_000,
      1,
      60_000,
      "errorBackoffMs",
    );
    this.#onUnexpectedError = options.onUnexpectedError;
    this.#wait = options.wait ?? waitForAbortableDelay;
  }

  async run(signal: AbortSignal): Promise<TranscriptionWorkerServiceSummary> {
    const summary: TranscriptionWorkerServiceSummary = {
      processed: 0,
      actionable: 0,
      failed: 0,
      leaseLost: 0,
      unexpectedErrors: 0,
    };
    await Promise.all(
      Array.from({ length: this.#concurrency }, () =>
        this.runLane(signal, summary),
      ),
    );
    return summary;
  }

  private async runLane(
    signal: AbortSignal,
    summary: TranscriptionWorkerServiceSummary,
  ): Promise<void> {
    while (!signal.aborted) {
      try {
        const result = await this.worker.runOnce();
        if (result === "processed") summary.processed += 1;
        if (result === "actionable") summary.actionable += 1;
        if (result === "failed") summary.failed += 1;
        if (result === "lease-lost") summary.leaseLost += 1;
        if (signal.aborted) return;
        if (result === "idle") await this.#wait(this.#idlePollMs, signal);
      } catch (error) {
        summary.unexpectedErrors += 1;
        try {
          this.#onUnexpectedError?.(error);
        } catch {
          // Observability must not terminate a worker lane.
        }
        if (!signal.aborted) {
          await this.#wait(this.#errorBackoffMs, signal);
        }
      }
    }
  }
}

export class WorkerControlPlaneError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

export type HttpWorkerControlPlaneOptions = {
  baseUrl: string;
  authorization: string;
  executionLocation: "local" | "hosted";
  leaseSeconds?: number;
  fetcher?: typeof fetch;
};

export class HttpTranscriptionWorkerControlPlane implements TranscriptionWorkerControlPlane {
  readonly #baseUrl: URL;
  readonly #authorization: string;
  readonly #executionLocation: "local" | "hosted";
  readonly #leaseSeconds: number;
  readonly #fetcher: typeof fetch;

  constructor(options: HttpWorkerControlPlaneOptions) {
    this.#baseUrl = new URL(options.baseUrl);
    this.#authorization = options.authorization;
    this.#executionLocation = options.executionLocation;
    this.#leaseSeconds = options.leaseSeconds ?? 120;
    this.#fetcher = options.fetcher ?? fetch;
    WorkerClaimRequestSchema.parse({
      executionLocation: this.#executionLocation,
      leaseSeconds: this.#leaseSeconds,
    });
  }

  async claim(): Promise<ClaimedTranscriptionJob | undefined> {
    const response = await this.request("/api/transcription-jobs/claim", {
      executionLocation: this.#executionLocation,
      leaseSeconds: this.#leaseSeconds,
    });
    return response === undefined
      ? undefined
      : ClaimedTranscriptionJobSchema.parse(response);
  }

  async heartbeat(
    jobId: string,
    attempt: number,
    stage: WorkerProgressStage,
    progress?: SpeechProgress,
  ): Promise<WorkerLease> {
    const body = WorkerHeartbeatRequestSchema.parse({
      attempt,
      leaseSeconds: this.#leaseSeconds,
      stage,
      ...(progress ? { progress } : {}),
    });
    const response = WorkerHeartbeatResponseSchema.parse(
      await this.request(
        `/api/transcription-jobs/${encodeURIComponent(jobId)}/heartbeat`,
        body,
        // A stalled heartbeat must reach the executor's abort signal before
        // this lease can be picked up by a later attempt.
        AbortSignal.timeout(Math.floor((this.#leaseSeconds * 1_000) / 3)),
      ),
    );
    if (response.status === "cancellation_requested") {
      throw new WorkerControlPlaneError(
        "Transcription cancellation was requested.",
        409,
        workCanceledCode,
        false,
      );
    }
    return response.lease;
  }

  async recordSourcePlan(
    jobId: string,
    attempt: number,
    plan: TranscriptSourcePlan,
  ): Promise<void> {
    const body = WorkerSourcePlanRequestSchema.parse({
      attempt,
      plan: TranscriptSourcePlanSchema.parse(plan),
    });
    await this.request(
      `/api/transcription-jobs/${encodeURIComponent(jobId)}/source-plan`,
      body,
    );
  }

  async observeLanguageEvidence(
    jobId: string,
    request: WorkerObserveLanguageEvidenceRequest,
  ): Promise<WorkerObserveLanguageEvidenceResponse> {
    const body = WorkerObserveLanguageEvidenceRequestSchema.parse(request);
    return WorkerObserveLanguageEvidenceResponseSchema.parse(
      await this.request(
        `/api/transcription-jobs/${encodeURIComponent(jobId)}/language-evidence`,
        body,
      ),
    );
  }

  async fail(jobId: string, failure: WorkerFailureRequest): Promise<void> {
    await this.request(
      `/api/transcription-jobs/${encodeURIComponent(jobId)}/fail`,
      WorkerFailureRequestSchema.parse(failure),
    );
  }

  private request(
    path: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return postWorkerJson(
      {
        baseUrl: this.#baseUrl,
        authorization: this.#authorization,
        fetcher: this.#fetcher,
      },
      path,
      body,
      signal,
    );
  }
}

export async function postWorkerJson(
  options: {
    baseUrl: string | URL;
    authorization: string;
    fetcher?: typeof fetch;
  },
  path: string,
  body: unknown,
  signal?: AbortSignal,
): Promise<unknown> {
  const response = await (options.fetcher ?? fetch)(
    new URL(path, options.baseUrl),
    {
      method: "POST",
      headers: {
        accept: "application/json",
        authorization: options.authorization,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    },
  );
  if (response.status === 204) return undefined;
  const payload = await response.json().catch(() => undefined);
  if (!response.ok) {
    const parsed = ApiErrorSchema.safeParse(payload);
    throw new WorkerControlPlaneError(
      parsed.success ? parsed.data.error.message : "Worker API request failed.",
      response.status,
      parsed.success ? parsed.data.error.code : "worker_api_error",
      parsed.success ? parsed.data.error.retryable : response.status >= 500,
    );
  }
  return payload;
}

function failureFrom(error: unknown, attempt: number): WorkerFailureRequest {
  // Provider errors may embed private URLs, file paths, credentials and stderr.
  // Durable batch status is user-readable: persist only approved messages.
  const code = error instanceof Error && "code" in error ? error.code : null;
  if (isBudgetDenialCode(code)) {
    return WorkerFailureRequestSchema.parse({
      attempt,
      code,
      message: budgetDenialMessage(code),
      // Refused before anything was paid, and the limit can change.
      retryable: true,
    });
  }
  // Retry failed works once a Producer has confirmed the basis.
  if (code === "rights_basis_required") {
    return WorkerFailureRequestSchema.parse({
      attempt,
      code,
      message: rightsBasisRequiredMessage,
      retryable: true,
    });
  }
  const known =
    code === "pilot_tool_missing"
      ? {
          code,
          message:
            "Required transcription tools or models are missing on the Producer Mac.",
        }
      : code === "source_unavailable"
        ? {
            code,
            message:
              "YouTube says this video is unavailable. It may be private, removed or blocked in this country.",
          }
        : code === "paid_service_not_allowed"
          ? {
              code,
              message:
                "This project does not allow this paid service for your role.",
            }
          : code === "paid_estimate_rose"
            ? {
                code,
                message:
                  "The estimate is now above the approved maximum. Ask a Producer again.",
              }
            : code === "paid_approval_used"
              ? {
                  code,
                  message:
                    "The paid attempt you had approval for did not finish. Ask a Producer for a new approval.",
                }
              : code === "cloud_transcription_failed"
                ? {
                    code,
                    message:
                      "The paid transcription service could not transcribe this source. Use the free local route instead.",
                  }
                : code === "recognizer_not_configured"
                  ? {
                      code,
                      message:
                        "No captions are available and local speech recognition is not configured.",
                    }
                  : code === "translation_not_configured"
                    ? {
                        code,
                        message:
                          "English translation is not configured for this source language.",
                      }
                    : code === "alignment_shutdown_unconfirmed"
                      ? {
                          code,
                          message:
                            "Word alignment shutdown could not be confirmed. Temporary audio was retained.",
                        }
                      : code === "previous_alignment_pending"
                        ? {
                            code,
                            message:
                              "An earlier word alignment attempt must stop before retrying on this worker.",
                          }
                        : code === "paid_terms_changed"
                          ? {
                              code,
                              message:
                                "The paid service or its terms changed after this was started, so it did not run. Start it again to see the current terms.",
                            }
                          : null;
  return WorkerFailureRequestSchema.parse({
    attempt,
    code: known?.code ?? "worker_execution_failed",
    message:
      known?.message ??
      "Transcript processing failed; check source availability and local providers.",
    retryable:
      !known ||
      code === "pilot_tool_missing" ||
      // Refused before anything was paid, and the project setting can change.
      code === "paid_service_not_allowed" ||
      // A private or region-blocked video can come back.
      code === "source_unavailable",
  });
}

function boundedInteger(
  value: number,
  minimum: number,
  maximum: number,
  name: string,
): number {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(
      `${name} must be an integer from ${minimum} to ${maximum}.`,
    );
  }
  return value;
}

function waitForAbortableDelay(
  milliseconds: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    // This is the continuous service's idle polling loop. An unref'ed timer
    // leaves a pending top-level await with no event-loop handles, so Node
    // exits the otherwise healthy worker (exit code 13) between claims.
    signal.addEventListener("abort", finish, { once: true });
  });
}
