import { describe, expect, it, vi } from "vitest";

import { createWorkerFailureLog } from "./failure-log.ts";
import { TranscriptionWorkerService } from "./worker.ts";

describe("worker failure logging", () => {
  it("reports one polling failure and counts repeats across retries", async () => {
    const write = vi.fn<(line: string) => void>();
    const log = createWorkerFailureLog(write);
    const shutdown = new AbortController();
    const stage = "getting the audio";
    const runOnce = vi.fn(async () => {
      throw new Error("Connection terminated unexpectedly");
    });
    const wait = vi.fn(async () => {
      if (wait.mock.calls.length === 100) shutdown.abort();
    });
    const service = new TranscriptionWorkerService(
      { runOnce },
      {
        concurrency: 1,
        idlePollMs: 10,
        errorBackoffMs: 10,
        wait,
        onUnexpectedError: (error) => log.report(error, { stage }),
      },
    );
    await expect(service.run(shutdown.signal)).resolves.toMatchObject({
      unexpectedErrors: 100,
    });
    expect(write).toHaveBeenCalledOnce();
    expect(JSON.parse(write.mock.calls[0]![0])).toEqual({
      time: expect.any(String),
      stage,
      reason: "lost contact with Research",
    });
    log.flush();
    expect(write).toHaveBeenCalledTimes(2);
    expect(JSON.parse(write.mock.calls[1]![0])).toEqual({
      time: expect.any(String),
      stage,
      reason: "lost contact with Research",
      repeated: 99,
    });
  });

  it("flushes a repeat count during an ongoing outage", () => {
    vi.useFakeTimers();
    try {
      const write = vi.fn<(line: string) => void>();
      const log = createWorkerFailureLog(write);
      const context = { stage: "getting the audio" } as const;
      log.report(new Error("Private message"), context);
      log.report(new TypeError("Another private message"), context);
      expect(write).toHaveBeenCalledOnce();
      vi.advanceTimersByTime(5 * 60_000);
      expect(write).toHaveBeenCalledTimes(2);
      expect(JSON.parse(write.mock.calls[1]![0])).toMatchObject({
        reason: "unknown",
        repeated: 1,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses only the unknown error's class and approved code or exit status", () => {
    class AudioError extends Error {}
    const write = vi.fn<(line: string) => void>();
    const log = createWorkerFailureLog(write);
    const context = { stage: "getting the audio", jobId: "fixture" } as const;
    const privateMessage =
      "/private/audio.flac https://private.example Bearer fixture-token";
    const error = new AudioError(privateMessage);
    error.name = privateMessage;
    log.report(Object.assign(error, { code: "EACCES" }), context);
    log.report(
      Object.assign(error, { code: privateMessage, exitCode: 17 }),
      context,
    );
    expect(write.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
      {
        time: expect.any(String),
        ...context,
        reason: "unknown",
        errorClass: "AudioError",
        code: "EACCES",
      },
      {
        time: expect.any(String),
        ...context,
        reason: "unknown",
        errorClass: "AudioError",
        exitCode: 17,
      },
    ]);
  });
});
