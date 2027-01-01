import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CatalogConflictError } from "@research-video/catalog";
import { AlignmentShutdownUnconfirmedError } from "@research-video/providers/alignment-local";
import {
  applyAcousticAlignment,
  normalizeGeneratedTranscript,
} from "@research-video/transcript";
import { createWorkerFailureLog } from "./failure-log.ts";
import {
  ClaimingWordTimingWorker,
  HttpWordTimingControlPlane,
  type TranscriptAlignmentProvider,
  type WordTimingControlPlane,
} from "./word-timing.ts";
import { WorkerControlPlaneError } from "./worker.ts";

let scratchRoot: string;
beforeEach(async () => {
  scratchRoot = await mkdtemp(join(tmpdir(), "word-timing-"));
});
afterEach(() => rm(scratchRoot, { recursive: true, force: true }));

const artifactId = `sha256:${"a".repeat(64)}`;
const align: TranscriptAlignmentProvider["align"] = async ({ transcript }) =>
  applyAcousticAlignment(transcript, {
    artifactId,
    tokens: transcript.tokens.map(({ id }, index) =>
      index === 0
        ? { tokenId: id, status: "acoustic", startMs: 160, endMs: 480 }
        : { tokenId: id, status: "unaligned", startMs: null, endMs: null },
    ),
  });

async function fixture(
  overrides: Partial<WordTimingControlPlane> = {},
  alignment: TranscriptAlignmentProvider["align"] = align,
  signal?: AbortSignal,
  schedule?: () => Promise<Date | undefined>,
) {
  const transcript = await normalizeGeneratedTranscript({
    videoId: "M7lc1UVf-VE",
    language: "en",
    provider: "fixture",
    model: "fixture",
    segments: [
      { startMs: 0, endMs: 1_000, text: "Hello world." },
      { startMs: 1_000, endMs: 2_000, text: "Nobody asked." },
    ],
  });
  const job = {
    jobId: randomUUID(),
    attempt: 1,
    providerMediaId: "M7lc1UVf-VE",
    transcript,
    segmentIds: [transcript.segments[0]!.id],
  };
  const controlPlane = {
    claim: vi.fn(async () => job),
    heartbeat: vi.fn(async () => undefined),
    complete: vi.fn(async () => ({ outcome: "published" as const })),
    fail: vi.fn(async () => undefined),
    ...overrides,
  };
  const media = {
    acquireAuthorizedSource: vi.fn(async (videoId: string, scratch: string) => {
      const scratchPath = join(scratch, "audio.flac");
      await writeFile(scratchPath, "temporary audio");
      return {
        videoId,
        scratchPath,
        byteSize: 15,
        format: "flac" as const,
        provider: "fixture",
        contentSha256: "0".repeat(64),
      };
    }),
  };
  const log = vi.fn<(line: string) => void>();
  const failureLog = createWorkerFailureLog(log);
  const worker = new ClaimingWordTimingWorker({
    controlPlane,
    media,
    alignment: async () => ({ align: alignment }),
    scratchRoot,
    heartbeatIntervalMs: 5,
    completionRetryMs: 1,
    logFailure: failureLog.report,
    ...(signal ? { signal } : {}),
    ...(schedule ? { schedule } : {}),
  });
  return { job, controlPlane, media, worker, log, failureLog };
}

describe("word-timing worker", () => {
  it("hands back only measured times and removes the audio", async () => {
    const f = await fixture();
    await expect(f.worker.runOnce()).resolves.toBe("processed");
    expect(f.controlPlane.complete).toHaveBeenCalledExactlyOnceWith(
      f.job.jobId,
      {
        attempt: 1,
        artifactId,
        tokens: [
          {
            tokenId: f.job.transcript.tokens[0]!.id,
            status: "acoustic",
            startMs: 160,
            endMs: 480,
          },
          {
            tokenId: f.job.transcript.tokens[1]!.id,
            status: "unaligned",
            startMs: null,
            endMs: null,
          },
        ],
      },
    );
    expect(f.controlPlane.fail).not.toHaveBeenCalled();
    expect(await readdir(scratchRoot)).toEqual([]);
  });

  it("asks for nothing until the schedule says so", async () => {
    let since: Date | undefined;
    const f = await fixture({}, align, undefined, async () => since);
    await expect(f.worker.runOnce()).resolves.toBe("idle");
    expect(f.controlPlane.claim).not.toHaveBeenCalled();
    since = new Date("2026-12-29T09:00:00.000Z");
    await expect(f.worker.runOnce()).resolves.toBe("processed");
    expect(f.controlPlane.claim).toHaveBeenCalledExactlyOnceWith(since);
  });

  it("does nothing when no transcript is waiting", async () => {
    const f = await fixture({ claim: async () => undefined });
    await expect(f.worker.runOnce()).resolves.toBe("idle");
    expect(f.media.acquireAuthorizedSource).not.toHaveBeenCalled();
  });

  it("reports a failed alignment as retryable without private details", async () => {
    const f = await fixture({}, async () => {
      throw new Error("/private/path token=secret");
    });
    await expect(f.worker.runOnce()).resolves.toBe("failed");
    expect(f.controlPlane.fail).toHaveBeenCalledExactlyOnceWith(f.job.jobId, {
      attempt: 1,
      code: "word_timing_failed",
      retryable: true,
    });
    expect(JSON.parse(f.log.mock.calls[0]![0])).toEqual({
      time: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/u),
      jobId: f.job.jobId,
      attempt: 1,
      stage: "timing the words",
      reason: "timing tool refused or crashed",
    });
    expect(await readdir(scratchRoot)).toEqual([]);
  });

  it("logs a timeout while getting the audio", async () => {
    const f = await fixture();
    f.media.acquireAuthorizedSource.mockRejectedValue(
      new Error("Fixture media command error", {
        cause: new DOMException("Fixture timeout", "TimeoutError"),
      }),
    );
    await expect(f.worker.runOnce()).resolves.toBe("failed");
    expect(f.log).toHaveBeenCalledOnce();
    expect(JSON.parse(f.log.mock.calls[0]![0])).toMatchObject({
      stage: "getting the audio",
      reason: "timed out",
    });
  });

  it("summarizes repeated job failures with the affected retry attempts", async () => {
    const f = await fixture();
    f.media.acquireAuthorizedSource.mockRejectedValue(
      new DOMException("Fixture timeout", "TimeoutError"),
    );
    for (const attempt of [1, 2, 3]) {
      f.job.attempt = attempt;
      await expect(f.worker.runOnce()).resolves.toBe("failed");
    }
    expect(f.log).toHaveBeenCalledOnce();
    f.failureLog.flush();
    const entry = {
      time: expect.any(String),
      jobId: f.job.jobId,
      stage: "getting the audio",
      reason: "timed out",
    };
    expect(f.log.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
      { ...entry, attempt: 1 },
      { ...entry, attempts: [2, 3], repeated: 2 },
    ]);
    expect(f.controlPlane.fail).toHaveBeenCalledTimes(3);
  });

  it.each([
    [
      new WorkerControlPlaneError("Fixture refusal", 409, "conflict", false),
      "saving was refused",
      1,
    ],
    [
      new TypeError("Fixture fetch failed", {
        cause: Object.assign(new Error("Connection dropped"), {
          code: "ECONNRESET",
        }),
      }),
      "lost contact with Research",
      3,
    ],
  ])(
    "logs a save failure as %s after the existing retries",
    async (error, reason, tries) => {
      const complete = vi
        .fn<WordTimingControlPlane["complete"]>()
        .mockRejectedValue(error);
      const f = await fixture({ complete });
      await expect(f.worker.runOnce()).resolves.toBe("failed");
      expect(complete).toHaveBeenCalledTimes(tries);
      expect(f.log).toHaveBeenCalledOnce();
      expect(JSON.parse(f.log.mock.calls[0]![0])).toMatchObject({
        stage: "saving the result",
        reason,
      });
    },
  );

  it.each([
    [
      new WorkerControlPlaneError("gone", 409, "conflict", false),
      "stopped on purpose",
    ],
    [new CatalogConflictError("Inactive job"), "stopped on purpose"],
    [
      new TypeError("Fixture fetch failed", {
        cause: Object.assign(new Error("Connection dropped"), {
          code: "ECONNRESET",
        }),
      }),
      "lost contact with Research",
    ],
  ])("stops aligning after a heartbeat failure %s", async (error, reason) => {
    const f = await fixture(
      {
        heartbeat: async () => {
          throw error;
        },
        fail: async () => {
          throw new WorkerControlPlaneError("gone", 409, "conflict", false);
        },
      },
      ({ signal }) =>
        new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          }),
        ),
    );
    await expect(f.worker.runOnce()).resolves.toBe("lease-lost");
    expect(JSON.parse(f.log.mock.calls[0]![0])).toMatchObject({
      stage: "timing the words",
      reason,
    });
    expect(f.controlPlane.complete).not.toHaveBeenCalled();
    expect(await readdir(scratchRoot)).toEqual([]);
  });

  it("gives the job back when this worker is asked to stop", async () => {
    const shutdown = new AbortController();
    const f = await fixture(
      {},
      ({ signal }) =>
        new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
          shutdown.abort();
        }),
      shutdown.signal,
    );
    await expect(f.worker.runOnce()).resolves.toBe("failed");
    expect(JSON.parse(f.log.mock.calls[0]![0])).toMatchObject({
      stage: "timing the words",
      reason: "stopped on purpose",
    });
    expect(f.controlPlane.fail).toHaveBeenCalledWith(
      f.job.jobId,
      expect.objectContaining({ retryable: true }),
    );
  });

  it("resends a finished result after a dropped response instead of aligning again", async () => {
    const complete = vi
      .fn<WordTimingControlPlane["complete"]>()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce({ outcome: "published" });
    const f = await fixture({ complete });
    await expect(f.worker.runOnce()).resolves.toBe("processed");
    expect(complete).toHaveBeenCalledTimes(2);
    expect(f.media.acquireAuthorizedSource).toHaveBeenCalledOnce();
  });

  it("keeps audio an unstopped aligner may still be reading, and refuses a second attempt", async () => {
    const f = await fixture({}, async () => {
      throw new AlignmentShutdownUnconfirmedError();
    });
    await expect(f.worker.runOnce()).resolves.toBe("failed");
    expect(f.controlPlane.fail).toHaveBeenCalledWith(f.job.jobId, {
      attempt: 1,
      code: "alignment_shutdown_unconfirmed",
      retryable: false,
    });
    const retained = await readdir(scratchRoot);
    expect(retained).toHaveLength(2);
    expect(retained).toContain(`.alignment-${f.job.jobId}`);
    await expect(f.worker.runOnce()).resolves.toBe("failed");
    expect(f.controlPlane.fail).toHaveBeenLastCalledWith(
      f.job.jobId,
      expect.objectContaining({ code: "previous_alignment_pending" }),
    );
    expect((await readdir(scratchRoot)).sort()).toEqual(retained.sort());
  });

  it("uses the internal worker routes", async () => {
    const f = await fixture();
    const calls: string[] = [];
    const client = new HttpWordTimingControlPlane({
      baseUrl: "http://127.0.0.1:1",
      authorization: "Bearer fixture",
      leaseSeconds: 60,
      fetcher: async (input, init) => {
        const path = new URL(String(input)).pathname;
        calls.push(path);
        expect(new Headers(init?.headers).get("authorization")).toBe(
          "Bearer fixture",
        );
        if (path.endsWith("/claim")) return Response.json(f.job);
        if (path.endsWith("/complete"))
          return Response.json({ outcome: "superseded" });
        return new Response(null, { status: 204 });
      },
    });
    const claimed = (await client.claim())!;
    expect(claimed).toEqual(f.job);
    await client.heartbeat(claimed.jobId, 1);
    await client.fail(claimed.jobId, {
      attempt: 1,
      code: "word_timing_failed",
      retryable: true,
    });
    await expect(
      client.complete(claimed.jobId, {
        attempt: 1,
        artifactId,
        tokens: [
          {
            tokenId: claimed.transcript.tokens[0]!.id,
            status: "acoustic",
            startMs: 1,
            endMs: 2,
          },
        ],
      }),
    ).resolves.toEqual({ outcome: "superseded" });
    const base = "/api/transcription-jobs/word-timing";
    expect(calls).toEqual([
      `${base}/claim`,
      `${base}/${claimed.jobId}/heartbeat`,
      `${base}/${claimed.jobId}/fail`,
      `${base}/${claimed.jobId}/complete`,
    ]);
  });
});
