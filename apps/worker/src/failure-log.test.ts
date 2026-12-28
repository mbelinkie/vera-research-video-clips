import { describe, expect, it, vi } from "vitest";

import { createWorkerFailureLog } from "./failure-log.ts";

describe("worker failure logging", () => {
  it("reports the pg pool connection timeout even with a disconnect cause", () => {
    const write = vi.fn<(line: string) => void>();
    const log = createWorkerFailureLog(write);
    log.report(
      new Error("Connection terminated due to connection timeout", {
        cause: new Error("Connection terminated unexpectedly"),
      }),
      { stage: "getting the audio" },
    );
    log.flush();
    expect(write).toHaveBeenCalledOnce();
    expect(JSON.parse(write.mock.calls[0]![0])).toMatchObject({
      reason: "timed out",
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
    const context = { stage: "getting the audio" } as const;
    const privateMessage =
      "/private/audio.flac https://private.example Bearer fixture-token";
    const error = new AudioError(privateMessage);
    error.name = privateMessage;
    log.report(Object.assign(error, { code: "EACCES" }), {
      ...context,
      jobId: "fixture-1",
    });
    log.report(Object.assign(error, { code: privateMessage, exitCode: 17 }), {
      ...context,
      jobId: "fixture-2",
    });
    log.flush();
    expect(write.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
      {
        time: expect.any(String),
        ...context,
        jobId: "fixture-1",
        reason: "unknown",
        errorClass: "AudioError",
        code: "EACCES",
      },
      {
        time: expect.any(String),
        ...context,
        jobId: "fixture-2",
        reason: "unknown",
        errorClass: "AudioError",
        exitCode: 17,
      },
    ]);
  });
});
