import { describe, expect, it, vi } from "vitest";
import {
  LibraryAudioNoSpeech,
  LibraryAudioSpeechError,
} from "@research-video/providers/library-audio-speech";
import type { AudioTranscriptCompletion } from "@research-video/contracts";
import { runAudioTranscriptJob } from "./audio-transcript-job.ts";

const identity = {
  origin: "file" as const,
  audioSha256: "a".repeat(64),
  durationMs: 2000,
};
const lease = { ...identity, token: "11111111-1111-4111-8111-111111111111" };
const pending = { state: "pending", active: false, attempt: 1 };
const speech = {
  audioSha256: identity.audioSha256,
  language: "en",
  model: "fixture",
  segments: [{ startMs: 0, endMs: 1000, text: "Words" }],
};
function fixture() {
  const events: string[] = [];
  const complete: AudioTranscriptCompletion[] = [];
  const abort = new AbortController();
  let granted = true;
  const cloud: Parameters<typeof runAudioTranscriptJob>[0]["cloud"] = async (
    path,
    schema,
    signal,
    _method,
    body,
  ) => {
    signal.throwIfAborted();
    events.push(path);
    if (path === "/claim")
      return schema.parse({
        status: { ...pending, active: granted },
        lease: granted ? lease : null,
      });
    if (path === "/complete") {
      const result = body as AudioTranscriptCompletion;
      complete.push(result);
      return schema.parse({
        ...pending,
        state: result.outcome === "deferred" ? "pending" : result.outcome,
      });
    }
    return schema.parse(pending);
  };
  const verify = vi.fn(async () => {
    events.push("verify");
  });
  const recognize = vi.fn(async (_signal: AbortSignal) => {
    events.push("recognize");
    return speech;
  });
  const run = (retry = false) =>
    runAudioTranscriptJob({
      cloud,
      identity,
      retry,
      signal: abort.signal,
      verify,
      recognize,
    });
  return {
    events,
    complete,
    abort,
    verify,
    recognize,
    run,
    refuse: () => {
      granted = false;
    },
  };
}
describe("local fenced audio runner", () => {
  it("verifies before claiming and after recognition; never runs an ungranted job", async () => {
    const f = fixture();
    expect(await f.run()).toMatchObject({ state: "ready" });
    expect(f.events).toEqual([
      "verify",
      "/claim",
      "recognize",
      "verify",
      "/complete",
    ]);
    expect(f.complete[0]).toEqual({
      ...lease,
      outcome: "ready",
      transcript: speech,
    });
    const refused = fixture();
    refused.refuse();
    await refused.run();
    expect(refused.recognize).not.toHaveBeenCalled();
    expect(refused.complete).toEqual([]);
  });
  it("does not claim without verified original", async () => {
    const f = fixture();
    f.verify.mockRejectedValueOnce(new Error("missing"));
    await expect(f.run()).rejects.toThrow("missing");
    expect(f.recognize).not.toHaveBeenCalled();
    expect(f.events).toEqual([]);
  });
  it("only completes typed verified silence after a second identity check", async () => {
    const f = fixture();
    f.recognize.mockRejectedValueOnce(
      new LibraryAudioNoSpeech(identity.audioSha256),
    );
    expect(await f.run()).toMatchObject({ state: "no_speech" });
    expect(f.verify).toHaveBeenCalledTimes(2);
    expect(f.complete[0]).toEqual({ ...lease, outcome: "no_speech" });
    const changed = fixture();
    changed.recognize.mockRejectedValueOnce(
      new LibraryAudioNoSpeech(identity.audioSha256),
    );
    changed.verify
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("changed"));
    await expect(changed.run()).rejects.toThrow("changed");
    expect(changed.complete[0]).toEqual({ ...lease, outcome: "deferred" });
  });
  it("defers wrong hash and cancellation instead of publishing", async () => {
    const f = fixture();
    f.recognize.mockResolvedValueOnce({
      ...speech,
      audioSha256: "b".repeat(64),
    });
    await expect(f.run()).rejects.toThrow("does not match");
    expect(f.complete[0]).toEqual({ ...lease, outcome: "deferred" });
    const canceled = fixture();
    canceled.recognize.mockImplementationOnce(async () => {
      canceled.abort.abort();
      return speech;
    });
    await expect(canceled.run()).rejects.toThrow();
    expect(canceled.complete[0]).toEqual({ ...lease, outcome: "deferred" });
  });
  it("keeps finished words through a short outage, but not past a refusal", async () => {
    vi.useFakeTimers();
    try {
      for (const [status, sends] of [
        [503, 3],
        [429, 3],
        [403, 1],
      ] as const) {
        let sent = 0;
        let renewals = 0;
        const result = runAudioTranscriptJob({
          identity,
          retry: false,
          signal: new AbortController().signal,
          verify: async () => {},
          recognize: async (signal) => {
            // Long enough for two renewals; a passing failure must not cancel.
            await new Promise((resolve) => setTimeout(resolve, 65_000));
            signal.throwIfAborted();
            return speech;
          },
          cloud: async (path, schema) => {
            if (path === "/claim")
              return schema.parse({
                status: { ...pending, active: true },
                lease,
              });
            if (path === "/renew" && ++renewals === 1)
              throw Object.assign(new Error("outage"), { statusCode: 503 });
            if (path === "/complete" && ++sent < 3)
              throw Object.assign(new Error("outage"), { statusCode: status });
            return schema.parse({ ...pending, state: "ready" });
          },
        }).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(120_000);
        const outcome = await result;
        expect(renewals).toBe(2);
        expect(sent).toBe(sends);
        if (sends === 1) expect(outcome).toBeInstanceOf(Error);
        else expect(outcome).toMatchObject({ state: "ready" });
      }
    } finally {
      vi.useRealTimers();
    }
  });
  it("distinguishes retryable capacity from genuine recognition failure", async () => {
    const f = fixture();
    f.recognize.mockRejectedValueOnce(new LibraryAudioSpeechError(429, "busy"));
    await expect(f.run()).rejects.toThrow("busy");
    expect(f.complete[0]).toEqual({ ...lease, outcome: "deferred" });
    f.recognize.mockRejectedValueOnce(
      new LibraryAudioSpeechError(422, "failed"),
    );
    await expect(f.run(true)).rejects.toThrow("failed");
    expect(f.complete[1]).toEqual({ ...lease, outcome: "unavailable" });
  });
});
