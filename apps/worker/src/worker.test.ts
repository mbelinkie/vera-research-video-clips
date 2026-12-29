import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";

import { describe, expect, it, vi } from "vitest";

import {
  ClaimedTranscriptionJobSchema,
  JobSchema,
} from "@research-video/contracts";
import { SourceUnavailableError } from "@research-video/providers";
import { MemoryJobQueue } from "@research-video/sync";
import { LocalRecognizerUnavailableError } from "./pipeline.ts";
import type { TranscriptTimingSample } from "./transcript-timing.ts";

import {
  ClaimingTranscriptionWorker,
  ActionableLanguageGateError,
  SpeechLaneRequiredError,
  HttpTranscriptionWorkerControlPlane,
  TranscriptionWorkerService,
  Worker,
  type TranscriptionWorkerControlPlane,
  type WorkerVisibilityLease,
} from "./worker.ts";

const job = JobSchema.parse({
  id: "019fbb95-cd76-7920-93fa-e23ba755ee3f",
  kind: "transcription",
  state: "queued",
  projectId: "019fbb95-cd76-7920-93fa-e23ba755ee30",
  idempotencyKey: "fixture",
  attempt: 0,
  payload: {},
  createdAt: "2026-08-01T12:00:00.000Z",
  updatedAt: "2026-08-01T12:00:00.000Z",
});

describe("worker", () => {
  it("acknowledges successful work", async () => {
    const queue = new MemoryJobQueue<typeof job>();
    const extendVisibility = vi.spyOn(queue, "extendVisibility");
    const execute = vi.fn(async () => undefined);
    const worker = new Worker(queue, execute, { visibilityRenewalMs: 1 });
    await queue.send("message", job);

    expect(await worker.runOnce()).toBe("completed");
    expect(execute).toHaveBeenCalledWith(job);
    expect(await worker.runOnce()).toBe("idle");
    expect(extendVisibility).toHaveBeenCalledTimes(0);
  });

  it("releases failed work for another delivery", async () => {
    const queue = new MemoryJobQueue<typeof job>();
    const worker = new Worker(queue, async () => {
      throw new Error("fixture failure");
    });
    await queue.send("message", job);

    expect(await worker.runOnce()).toBe("released");
    expect(await worker.runOnce()).toBe("released");
  });

  it("renews queue visibility while a delivery is still running", async () => {
    const queue = new MemoryJobQueue<typeof job>();
    const extendVisibility = vi.spyOn(queue, "extendVisibility");
    let finish: (() => void) | undefined;
    const worker = new Worker(
      queue,
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
      { visibilitySeconds: 30, visibilityRenewalMs: 5 },
    );
    await queue.send("message", job);

    const result = worker.runOnce();
    await vi.waitFor(() => expect(extendVisibility).toHaveBeenCalled());
    finish?.();

    await expect(result).resolves.toBe("completed");
    expect(extendVisibility).toHaveBeenCalledWith(expect.any(String), 30);
  });
});

const claimed = ClaimedTranscriptionJobSchema.parse({
  job: { ...job, state: "claimed", attempt: 1 },
  lease: {
    jobId: job.id,
    workerId: randomUUID(),
    attempt: 1,
    claimedAt: "2026-08-01T12:00:00.000Z",
    heartbeatAt: "2026-08-01T12:00:00.000Z",
    expiresAt: "2026-08-01T12:02:00.000Z",
  },
});

function controlPlane(
  overrides: Partial<TranscriptionWorkerControlPlane> = {},
): TranscriptionWorkerControlPlane {
  return {
    claim: vi.fn(async () => claimed),
    heartbeat: vi.fn(async () => claimed.lease),
    recordSourcePlan: vi.fn(async () => undefined),
    observeLanguageEvidence: vi.fn(async (request) => ({
      evidence: request.evidence,
      gate: {
        state: "ready" as const,
        status: "confirmed" as const,
        remediationReason: "none" as const,
      },
    })),
    fail: vi.fn(async () => undefined),
    ...overrides,
  };
}

describe("claiming transcription worker", () => {
  it("returns idle without running an executor when no API job is eligible", async () => {
    const execute = vi.fn(async () => undefined);
    const worker = new ClaimingTranscriptionWorker(
      controlPlane({ claim: vi.fn(async () => undefined) }),
      execute,
    );

    await expect(worker.runOnce()).resolves.toBe("idle");
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    ["sent-to-speech", async (): Promise<void> => {}],
    [
      "lease-lost",
      async (): Promise<void> => {
        throw new Error("canceling");
      },
    ],
  ] as const)(
    "hands a job that needs audio to the speech lane without failing it: %s",
    async (outcome, send) => {
      const plane = controlPlane({ sendToSpeechLane: vi.fn(send) });
      const worker = new ClaimingTranscriptionWorker(plane, async () => {
        throw new SpeechLaneRequiredError();
      });
      await expect(worker.runOnce()).resolves.toBe(outcome);
      expect(plane.sendToSpeechLane).toHaveBeenCalledExactlyOnceWith(job.id, 1);
      expect(plane.fail).not.toHaveBeenCalled();
    },
  );

  it("sends speech progress right away and keeps its time running", async () => {
    vi.useFakeTimers();
    try {
      const api = controlPlane();
      let finish!: () => void;
      const worker = new ClaimingTranscriptionWorker(
        api,
        async (_claimed, context) => {
          await context.setStage("translating");
          context.reportProgress(25, 60_000);
          await new Promise<void>((resolve) => (finish = resolve));
        },
        undefined,
        { heartbeatIntervalMs: 40_000 },
      );
      const result = worker.runOnce();
      await vi.advanceTimersByTimeAsync(0);
      expect(api.heartbeat).toHaveBeenNthCalledWith(
        1,
        job.id,
        1,
        "translating",
        undefined,
      );
      expect(api.heartbeat).toHaveBeenNthCalledWith(
        2,
        job.id,
        1,
        "translating",
        { percent: 25, reachedMs: 60_000, elapsedMs: 60_000 },
      );
      await vi.advanceTimersByTimeAsync(40_000);
      expect(api.heartbeat).toHaveBeenLastCalledWith(job.id, 1, "translating", {
        percent: 25,
        reachedMs: 60_000,
        elapsedMs: 100_000,
      });
      finish();
      await expect(result).resolves.toBe("processed");
    } finally {
      vi.useRealTimers();
    }
  });

  it("heartbeats the selected stage and renews transport visibility", async () => {
    const api = controlPlane();
    const visibility: WorkerVisibilityLease = { renew: vi.fn(async () => {}) };
    let finish: (() => void) | undefined;
    const worker = new ClaimingTranscriptionWorker(
      api,
      async (_claimed, context) => {
        await context.setStage("transcribing");
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
      },
      visibility,
      { heartbeatIntervalMs: 5, visibilitySeconds: 30 },
    );

    const result = worker.runOnce();
    await vi.waitFor(() =>
      expect(api.heartbeat).toHaveBeenCalledWith(
        job.id,
        1,
        "transcribing",
        undefined,
      ),
    );
    await vi.waitFor(() => expect(visibility.renew).toHaveBeenCalled());
    finish?.();

    await expect(result).resolves.toBe("processed");
    expect(api.fail).not.toHaveBeenCalled();
  });

  it("separates retry age, claim duration, and failed attempt without exposing input", async () => {
    const samples: TranscriptTimingSample[] = [];
    const retry = ClaimedTranscriptionJobSchema.parse({
      job: { ...claimed.job, attempt: 2 },
      lease: {
        ...claimed.lease,
        attempt: 2,
        claimedAt: "2026-08-01T12:00:10.000Z",
      },
    });
    const api = controlPlane({ claim: vi.fn(async () => retry) });
    const worker = new ClaimingTranscriptionWorker(
      api,
      async () => {
        throw new Error("private fixture input");
      },
      undefined,
      { timing: (sample) => samples.push(sample) },
    );
    await expect(worker.runOnce()).resolves.toBe("failed");
    expect(samples).toEqual([
      { stage: "claim", durationMs: expect.any(Number), outcome: "ok" },
      { stage: "retry-claim-age", durationMs: 10_000, outcome: "ok" },
      { stage: "attempt", durationMs: expect.any(Number), outcome: "error" },
    ]);
    expect(JSON.stringify(samples)).not.toContain("private fixture input");
    expect(api.fail).toHaveBeenCalledWith(
      job.id,
      expect.objectContaining({ attempt: 2 }),
    );
  });

  it("durably reports executor failure for the active attempt", async () => {
    const api = controlPlane();
    const worker = new ClaimingTranscriptionWorker(api, async () => {
      throw new Error(
        "caption provider unavailable; token=private-key at /Users/research/media",
      );
    });

    await expect(worker.runOnce()).resolves.toBe("failed");
    expect(api.fail).toHaveBeenCalledWith(job.id, {
      attempt: 1,
      code: "worker_execution_failed",
      message:
        "Transcript processing failed; check source availability and local providers.",
      retryable: true,
    });
    expect(
      JSON.stringify((api.fail as ReturnType<typeof vi.fn>).mock.calls),
    ).not.toContain("private-key");
  });

  it.each([
    [
      "paid_service_not_allowed",
      "This project does not allow this paid service for your role.",
      true,
    ],
    [
      "monthly_limit_reached",
      "This project's monthly limit for paid services is reached. Use the free local route instead.",
      true,
    ],
    [
      "paid_estimate_unavailable",
      "The paid service estimate is unavailable. Use the free local route instead.",
      true,
    ],
    [
      "paid_estimate_rose",
      "The estimate is now above the approved maximum. Ask a Producer again.",
      false,
    ],
    [
      "paid_approval_used",
      "The paid attempt you had approval for did not finish. Ask a Producer for a new approval.",
      false,
    ],
    [
      "cloud_transcription_failed",
      "The paid transcription service could not transcribe this source. Use the free local route instead.",
      false,
    ],
    [
      "paid_terms_changed",
      "The paid service or its terms changed after this was started, so it did not run. Start it again to see the current terms.",
      false,
    ],
  ] as const)(
    // Retry is offered only where the project itself can lift the refusal.
    "records %s safely, and only a refusal the project can lift is retryable",
    async (code, message, retryable) => {
      const api = controlPlane();
      const worker = new ClaimingTranscriptionWorker(api, async () => {
        throw Object.assign(new Error("private fixture detail"), {
          code,
          retryable: !retryable,
          details: { remainingMicros: 123, private: "secret" },
        });
      });
      await expect(worker.runOnce()).resolves.toBe("failed");
      expect(api.fail).toHaveBeenCalledExactlyOnceWith(job.id, {
        attempt: 1,
        code,
        message,
        retryable,
      });
    },
  );

  it("tells the person to get the rights basis confirmed, then allows Retry failed", async () => {
    const api = controlPlane();
    const worker = new ClaimingTranscriptionWorker(api, async () => {
      throw Object.assign(new Error("private fixture detail"), {
        code: "rights_basis_required",
      });
    });
    await expect(worker.runOnce()).resolves.toBe("failed");
    expect(api.fail).toHaveBeenCalledExactlyOnceWith(job.id, {
      attempt: 1,
      code: "rights_basis_required",
      message:
        "A Producer must confirm this project's rights basis before paid online work or media export.",
      retryable: true,
    });
  });

  it("keeps missing Producer pilot tools safely retryable", async () => {
    const api = controlPlane();
    const worker = new ClaimingTranscriptionWorker(api, async () => {
      throw Object.assign(new Error("private fixture detail"), {
        code: "pilot_tool_missing",
        retryable: false,
      });
    });
    await expect(worker.runOnce()).resolves.toBe("failed");
    expect(api.fail).toHaveBeenCalledExactlyOnceWith(job.id, {
      attempt: 1,
      code: "pilot_tool_missing",
      message:
        "Required transcription tools or models are missing on the Producer Mac.",
      retryable: true,
    });
  });

  it("says the video is unavailable without repeating what YouTube said", async () => {
    const api = controlPlane();
    const worker = new ClaimingTranscriptionWorker(api, async () => {
      throw new SourceUnavailableError("private fixture detail");
    });
    await expect(worker.runOnce()).resolves.toBe("failed");
    expect(api.fail).toHaveBeenCalledExactlyOnceWith(job.id, {
      attempt: 1,
      code: "source_unavailable",
      message:
        "YouTube says this video is unavailable. It may be private, removed or blocked in this country.",
      retryable: true,
    });
  });

  it("records missing local recognizer as a safe terminal failure", async () => {
    const api = controlPlane();
    const worker = new ClaimingTranscriptionWorker(api, async () => {
      throw new LocalRecognizerUnavailableError();
    });
    await expect(worker.runOnce()).resolves.toBe("failed");
    expect(api.fail).toHaveBeenCalledWith(job.id, {
      attempt: 1,
      code: "recognizer_not_configured",
      message:
        "No captions are available and local speech recognition is not configured.",
      retryable: false,
    });
  });

  it("reports lease loss when the failure belongs to a stale attempt", async () => {
    const api = controlPlane({
      fail: vi.fn(async () => {
        throw new Error("stale lease");
      }),
    });
    const worker = new ClaimingTranscriptionWorker(api, async () => {
      throw new Error("late failure");
    });

    await expect(worker.runOnce()).resolves.toBe("lease-lost");
  });

  it("treats a durable actionable language gate as terminal without failing its released lease", async () => {
    const api = controlPlane({
      observeLanguageEvidence: vi.fn(async (request) => ({
        evidence: request.evidence,
        gate: {
          state: "needs_language_confirmation" as const,
          status: "conflict" as const,
          providerEvidence: request.evidence,
          remediationReason: "resolve_conflict" as const,
        },
      })),
    });
    const worker = new ClaimingTranscriptionWorker(
      api,
      async (_claimed, context) => {
        const observed = await context.observeLanguageEvidence({
          attempt: 1,
          evidence: {
            id: randomUUID(),
            projectId: job.projectId!,
            videoId: randomUUID(),
            source: "caption",
            provider: "fixture",
            reportedLanguage: "ko",
            trackFingerprint: "a".repeat(64),
            captionKind: "automatic",
            jobId: job.id,
            attempt: 1,
            createdAt: new Date().toISOString(),
          },
        });
        if (observed.gate.state !== "ready")
          throw new ActionableLanguageGateError();
      },
    );

    await expect(worker.runOnce()).resolves.toBe("actionable");
    expect(api.fail).not.toHaveBeenCalled();
  });

  it("settles an actionable observation even if a concurrent heartbeat loses the released lease", async () => {
    let heartbeats = 0;
    const api = controlPlane({
      heartbeat: vi.fn(async () => {
        heartbeats += 1;
        if (heartbeats > 1) throw new Error("lease released by language gate");
        return claimed.lease;
      }),
      observeLanguageEvidence: vi.fn(async (request) => ({
        evidence: request.evidence,
        gate: {
          state: "needs_language_confirmation" as const,
          status: "conflict" as const,
          providerEvidence: request.evidence,
          remediationReason: "resolve_conflict" as const,
        },
      })),
    });
    const worker = new ClaimingTranscriptionWorker(
      api,
      async (_claimed, context) => {
        await context.setStage("resolving");
        await new Promise((resolve) => setTimeout(resolve, 10));
        const observed = await context.observeLanguageEvidence({
          attempt: 1,
          evidence: {
            id: randomUUID(),
            projectId: job.projectId!,
            videoId: randomUUID(),
            source: "caption",
            provider: "fixture",
            reportedLanguage: "ko",
            trackFingerprint: "b".repeat(64),
            captionKind: "automatic",
            jobId: job.id,
            attempt: 1,
            createdAt: new Date().toISOString(),
          },
        });
        if (observed.gate.state !== "ready") {
          throw new ActionableLanguageGateError();
        }
      },
      undefined,
      { heartbeatIntervalMs: 1 },
    );

    await expect(worker.runOnce()).resolves.toBe("actionable");
    expect(api.fail).not.toHaveBeenCalled();
  });
});

describe("continuous transcription worker service", () => {
  it("keeps a truly idle Node worker alive until an explicit shutdown", async () => {
    const code = `
      import { TranscriptionWorkerService } from ${JSON.stringify(new URL("./worker.ts", import.meta.url).href)};
      const shutdown = new AbortController();
      process.once("SIGTERM", () => shutdown.abort());
      const service = new TranscriptionWorkerService({runOnce: async () => "idle"}, {idlePollMs: 50});
      process.stdout.write("idle-ready\\n");
      await service.run(shutdown.signal);
      process.stdout.write("idle-stopped\\n");
    `;
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", code],
      {
        cwd: process.cwd(),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const exited = new Promise<number | null>((resolve) => {
      child.once("exit", (code) => resolve(code));
      child.once("error", () => resolve(null));
    });
    try {
      await vi.waitFor(() => expect(stdout).toContain("idle-ready"), {
        timeout: 10_000,
      });
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(child.exitCode, stderr).toBeNull();
      child.kill("SIGTERM");
      await expect(exited).resolves.toBe(0);
      expect(stdout).toContain("idle-stopped");
    } finally {
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
    }
  }, 15_000);

  it("never exceeds its fixed concurrency", async () => {
    const shutdown = new AbortController();
    let active = 0;
    let maximumActive = 0;
    let started = 0;
    const runner = {
      runOnce: vi.fn(async () => {
        started += 1;
        if (started === 4) shutdown.abort();
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return "processed" as const;
      }),
    };
    const service = new TranscriptionWorkerService(runner, {
      concurrency: 2,
      idlePollMs: 1,
      errorBackoffMs: 1,
    });

    const summary = await service.run(shutdown.signal);

    expect(maximumActive).toBe(2);
    expect(runner.runOnce).toHaveBeenCalledTimes(4);
    expect(summary.processed).toBe(4);
  });

  it("polls after idle and backs off after an unexpected error", async () => {
    const shutdown = new AbortController();
    const waits: number[] = [];
    const unexpected = new Error("control plane unavailable");
    const runner = {
      runOnce: vi
        .fn<() => Promise<"idle">>()
        .mockResolvedValueOnce("idle")
        .mockRejectedValueOnce(unexpected),
    };
    const service = new TranscriptionWorkerService(runner, {
      idlePollMs: 250,
      errorBackoffMs: 1_000,
      onUnexpectedError: vi.fn(),
      wait: async (milliseconds) => {
        waits.push(milliseconds);
        if (waits.length === 2) shutdown.abort();
      },
    });

    const summary = await service.run(shutdown.signal);

    expect(waits).toEqual([250, 1_000]);
    expect(summary.unexpectedErrors).toBe(1);
  });

  it("drains active work after shutdown without claiming again", async () => {
    const shutdown = new AbortController();
    let finish: (() => void) | undefined;
    const runner = {
      runOnce: vi.fn(
        () =>
          new Promise<"processed">((resolve) => {
            finish = () => resolve("processed");
          }),
      ),
    };
    const service = new TranscriptionWorkerService(runner);

    const result = service.run(shutdown.signal);
    await vi.waitFor(() => expect(runner.runOnce).toHaveBeenCalledTimes(1));
    shutdown.abort();
    let settled = false;
    void result.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    finish?.();

    await expect(result).resolves.toEqual({
      processed: 1,
      actionable: 0,
      failed: 0,
      leaseLost: 0,
      unexpectedErrors: 0,
    });
    expect(runner.runOnce).toHaveBeenCalledTimes(1);
  });
});

describe("HTTP worker control plane", () => {
  it("claims with authenticated bounded lease settings", async () => {
    const fetcher = vi.fn(
      async () =>
        new Response(JSON.stringify(claimed), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const client = new HttpTranscriptionWorkerControlPlane({
      baseUrl: "http://127.0.0.1:43111",
      authorization: "Bearer development-worker",
      executionLocation: "local",
      leaseSeconds: 60,
      fetcher,
    });

    await expect(client.claim()).resolves.toEqual(claimed);
    expect(fetcher).toHaveBeenCalledWith(
      new URL("http://127.0.0.1:43111/api/transcription-jobs/claim"),
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          authorization: "Bearer development-worker",
        }),
        body: JSON.stringify({ executionLocation: "local", leaseSeconds: 60 }),
      }),
    );
  });

  it("treats an empty claim response as idle", async () => {
    const client = new HttpTranscriptionWorkerControlPlane({
      baseUrl: "http://127.0.0.1:43111",
      authorization: "Bearer development-worker",
      executionLocation: "local",
      fetcher: vi.fn(async () => new Response(null, { status: 204 })),
    });

    await expect(client.claim()).resolves.toBeUndefined();
  });

  it("can abort a stalled heartbeat before the lease expires", async () => {
    const deadline = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValue(deadline.signal);
    try {
      const client = new HttpTranscriptionWorkerControlPlane({
        baseUrl: "http://127.0.0.1:43111",
        authorization: "Bearer development-worker",
        executionLocation: "local",
        leaseSeconds: 60,
        fetcher: async (_request, init) =>
          new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            signal?.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
          }),
      });
      const pending = client.heartbeat(job.id, 1, "aligning");
      const expired = new Error("Fixture heartbeat exhausted its time budget");
      deadline.abort(expired);
      await expect(pending).rejects.toBe(expired);
      expect(timeout).toHaveBeenCalledWith(20_000);
    } finally {
      timeout.mockRestore();
    }
  });

  it("unwraps active heartbeat leases and stops on durable cancellation", async () => {
    const activeFetcher = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ status: "active", lease: claimed.lease }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        ),
    );
    const activeClient = new HttpTranscriptionWorkerControlPlane({
      baseUrl: "http://127.0.0.1:43111",
      authorization: "Bearer development-worker",
      executionLocation: "local",
      leaseSeconds: 60,
      fetcher: activeFetcher,
    });

    await expect(
      activeClient.heartbeat(job.id, 1, "transcribing"),
    ).resolves.toEqual(claimed.lease);
    expect(activeFetcher).toHaveBeenCalledWith(
      new URL(
        `http://127.0.0.1:43111/api/transcription-jobs/${job.id}/heartbeat`,
      ),
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          attempt: 1,
          leaseSeconds: 60,
          stage: "transcribing",
        }),
      }),
    );

    const requestedAt = "2026-08-24T12:00:00.000Z";
    const canceledClient = new HttpTranscriptionWorkerControlPlane({
      baseUrl: "http://127.0.0.1:43111",
      authorization: "Bearer development-worker",
      executionLocation: "local",
      fetcher: vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              status: "cancellation_requested",
              requestedAt,
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          ),
      ),
    });
    await expect(
      canceledClient.heartbeat(job.id, 1, "transcribing"),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "transcription_cancellation_requested",
      retryable: false,
    });
  });

  it("serializes bounded language evidence to the control-plane route", async () => {
    const evidence = {
      id: randomUUID(),
      projectId: job.projectId!,
      videoId: randomUUID(),
      source: "caption" as const,
      provider: "caption-discovery",
      reportedLanguage: "ko",
      trackFingerprint: "c".repeat(64),
      captionKind: "automatic" as const,
      jobId: job.id,
      attempt: 1,
      createdAt: "2026-08-01T12:00:00.000Z",
    };
    const request = { attempt: 1, evidence };
    const response = {
      evidence,
      gate: {
        state: "ready" as const,
        status: "confirmed" as const,
        remediationReason: "none" as const,
      },
    };
    const fetcher = vi.fn(
      async () =>
        new Response(JSON.stringify(response), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const client = new HttpTranscriptionWorkerControlPlane({
      baseUrl: "http://127.0.0.1:43111",
      authorization: "Bearer development-worker",
      executionLocation: "local",
      fetcher,
    });

    await expect(
      client.observeLanguageEvidence(job.id, request),
    ).resolves.toEqual(response);
    expect(fetcher).toHaveBeenCalledWith(
      new URL(
        `http://127.0.0.1:43111/api/transcription-jobs/${job.id}/language-evidence`,
      ),
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify(request),
      }),
    );
  });
});
