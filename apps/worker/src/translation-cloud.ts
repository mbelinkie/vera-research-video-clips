import { setTimeout } from "node:timers/promises";

import {
  ApiErrorSchema,
  WorkerTranslateTranscriptRequestSchema,
  WorkerTranslateTranscriptResponseSchema,
  type CloudTranslationConsent,
  type FinalizedObject,
  type WorkerTranslateTranscriptResponse,
} from "@research-video/contracts";

import {
  isBudgetDenialCode,
  WorkerBudgetDeniedError,
} from "./budget-denial.ts";

import {
  TranscriptPipelineError,
  PaidTranslationUnconfirmedError,
  PaidApprovalUsedError,
  PaidEstimateRoseError,
  PaidServiceDeniedError,
  PaidTermsChangedError,
  RightsBasisRequiredError,
  type ClaimedTranslationClient,
} from "./pipeline.ts";

export class HttpClaimedTranslationClient implements ClaimedTranslationClient {
  readonly #baseUrl: URL;
  readonly #authorization: string;
  readonly #fetcher: typeof fetch;
  readonly #retryDelaysMs: readonly number[];

  constructor(options: {
    baseUrl: string;
    authorization: string;
    fetcher?: typeof fetch;
    /** Waits before asking again when no answer arrived. */
    retryDelaysMs?: readonly number[];
  }) {
    this.#baseUrl = new URL(options.baseUrl);
    this.#authorization = options.authorization;
    this.#fetcher = options.fetcher ?? fetch;
    this.#retryDelaysMs = options.retryDelaysMs ?? [1_000, 5_000, 15_000];
  }

  async translate(input: {
    jobId: string;
    attempt: number;
    consent: CloudTranslationConsent;
    uploadId: string;
    sourceArtifact: FinalizedObject & { type: "original-normalized" };
    targetLanguage: string;
    signal?: AbortSignal;
  }): Promise<WorkerTranslateTranscriptResponse> {
    const body = WorkerTranslateTranscriptRequestSchema.parse({
      attempt: input.attempt,
      consent: input.consent,
      uploadId: input.uploadId,
      sourceArtifact: input.sourceArtifact,
      targetLanguage: input.targetLanguage,
    });
    const { response, payload } = await this.#ask(
      new URL(
        `/api/transcription-jobs/${encodeURIComponent(input.jobId)}/translate`,
        this.#baseUrl,
      ),
      {
        method: "POST",
        headers: {
          accept: "application/json",
          authorization: this.#authorization,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        ...(input.signal ? { signal: input.signal } : {}),
      },
    );
    if (!response.ok) {
      const parsed = ApiErrorSchema.safeParse(payload);
      if (parsed.success && parsed.data.error.code === "rights_basis_required")
        throw new RightsBasisRequiredError();
      if (
        parsed.success &&
        parsed.data.error.code === "paid_service_not_allowed"
      )
        throw new PaidServiceDeniedError();
      if (parsed.success && parsed.data.error.code === "paid_estimate_rose")
        throw new PaidEstimateRoseError();
      if (parsed.success && parsed.data.error.code === "paid_terms_changed")
        throw new PaidTermsChangedError();
      if (parsed.success && parsed.data.error.code === "paid_approval_used")
        throw new PaidApprovalUsedError();
      if (parsed.success && isBudgetDenialCode(parsed.data.error.code))
        throw new WorkerBudgetDeniedError(parsed.data.error.code);
      if (parsed.success && parsed.data.error.code === "paid_translation_saved")
        throw new PaidTranslationUnconfirmedError();
      throw new TranscriptPipelineError(
        parsed.success
          ? parsed.data.error.message
          : `Cloud translation failed (${response.status}).`,
      );
    }
    return WorkerTranslateTranscriptResponseSchema.parse(payload);
  }

  /** A lost answer says nothing about the paid work. Research makes one paid
   * call per job and keeps its result, so the same question is safe to repeat. */
  async #ask(url: URL, init: RequestInit) {
    for (const delay of [...this.#retryDelaysMs, undefined]) {
      try {
        const response = await this.#fetcher(url, init);
        const payload: unknown = await response.json().catch((error) => {
          init.signal?.throwIfAborted();
          // Not from Research: a gateway in between, or an answer cut short.
          if (response.ok || response.status >= 500) throw error;
        });
        return { response, payload };
      } catch {
        init.signal?.throwIfAborted();
        if (delay !== undefined)
          await setTimeout(delay, undefined, {
            ...(init.signal ? { signal: init.signal } : {}),
          }).catch(() => init.signal?.throwIfAborted());
      }
    }
    throw new PaidTranslationUnconfirmedError();
  }
}
