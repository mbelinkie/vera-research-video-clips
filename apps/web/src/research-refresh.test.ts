import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { researchReadFailure, startResearchRead } from "./research-refresh.ts";
import {
  ResearchRequestError,
  ResearchScopeError,
} from "./research-library-data.ts";

function deferred<T>() {
  let resolve!: (data: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

function environment(initial: DocumentVisibilityState = "visible") {
  let state = initial;
  const doc = new EventTarget();
  const win = new EventTarget();
  const env = {
    document: Object.defineProperty(doc, "visibilityState", {
      get: () => state,
    }),
    window: Object.assign(win, {
      setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
      clearInterval: (id: ReturnType<typeof setInterval>) => clearInterval(id),
    }),
    now: () => Date.now(),
  } as unknown as Parameters<typeof startResearchRead>[4];
  return {
    env,
    visibility(next: DocumentVisibilityState) {
      state = next;
      doc.dispatchEvent(new Event("visibilitychange"));
    },
    focus() {
      win.dispatchEvent(new Event("focus"));
    },
  };
}

afterEach(() => vi.useRealTimers());

describe("scoped Research read lifecycle", () => {
  it.each([true, false])(
    "defers initial and explicitly refreshed reads while hidden (poll %s)",
    async (poll) => {
      vi.useFakeTimers();
      const e = environment("hidden");
      const load = vi.fn(async () => "visible result");
      const data = vi.fn();
      const reader = startResearchRead(load, poll, data, vi.fn(), e.env);
      reader.refresh();
      e.focus();
      await vi.advanceTimersByTimeAsync(12_000);
      expect(load).not.toHaveBeenCalled();
      e.visibility("visible");
      e.focus();
      await flush();
      expect(load).toHaveBeenCalledTimes(1);
      expect(data).toHaveBeenCalledWith("visible result");
      reader.stop();
    },
  );

  it("does not overlap slow ticks and coalesces visibility and focus", async () => {
    vi.useFakeTimers();
    const e = environment();
    const first = deferred<string>();
    const load = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue("next");
    const data = vi.fn();
    const reader = startResearchRead(load, true, data, vi.fn(), e.env);
    await vi.advanceTimersByTimeAsync(12_000);
    e.focus();
    expect(load).toHaveBeenCalledTimes(1);
    first.resolve("first");
    await flush();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(load).toHaveBeenCalledTimes(2);
    e.focus();
    await flush();
    expect(load).toHaveBeenCalledTimes(2);
    expect(data.mock.calls).toEqual([["first"], ["next"]]);
    reader.stop();
  });

  it("aborts on hide and waits for a cancellation-ignoring transport before publishing a fresh read", async () => {
    vi.useFakeTimers();
    const e = environment();
    const first = deferred<string>();
    const load = vi
      .fn<(signal: AbortSignal) => Promise<string>>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue("fresh");
    const data = vi.fn(),
      error = vi.fn();
    const reader = startResearchRead(load, true, data, error, e.env);
    const signal = load.mock.calls[0]![0];
    e.visibility("hidden");
    expect(signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(load).toHaveBeenCalledTimes(1);
    e.visibility("visible");
    e.focus();
    expect(load).toHaveBeenCalledTimes(1);
    first.resolve("old");
    await flush();
    expect(load).toHaveBeenCalledTimes(2);
    expect(data.mock.calls).toEqual([["fresh"]]);
    expect(error).not.toHaveBeenCalled();
    reader.stop();
  });

  it("only wakes on pending data, aborts hidden completion reads, and stops waking on terminal data", async () => {
    vi.useFakeTimers();
    const e = environment();
    const late = deferred<string>();
    const load = vi
      .fn<(signal: AbortSignal) => Promise<string>>()
      .mockResolvedValueOnce("pending")
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce("ready");
    const data = vi.fn();
    const reader = startResearchRead(
      load,
      { intervalMs: 1000, while: (value) => value === "pending" },
      data,
      vi.fn(),
      e.env,
    );
    await flush();
    await vi.advanceTimersByTimeAsync(1000);
    expect(load).toHaveBeenCalledTimes(2);
    e.visibility("hidden");
    expect(load.mock.calls[1]![0].aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(load).toHaveBeenCalledTimes(2);
    e.visibility("visible");
    expect(load).toHaveBeenCalledTimes(2);
    late.resolve("stale");
    await flush();
    expect(data.mock.calls).toEqual([["pending"], ["ready"]]);
    e.visibility("hidden");
    e.visibility("visible");
    e.focus();
    await vi.advanceTimersByTimeAsync(5000);
    expect(load).toHaveBeenCalledTimes(3);
    reader.stop();
  });

  it("keeps a pending wait alive through dropped reads and reports only a lasting failure", async () => {
    vi.useFakeTimers();
    const e = environment();
    const load = vi
      .fn<(signal: AbortSignal) => Promise<string>>()
      .mockResolvedValueOnce("pending")
      .mockRejectedValueOnce(new Error("offline 1"))
      .mockRejectedValueOnce(new Error("offline 2"))
      .mockRejectedValueOnce(new Error("offline 3"))
      .mockResolvedValue("ready");
    const data = vi.fn(),
      error = vi.fn();
    const reader = startResearchRead(
      load,
      { intervalMs: 1000, while: (value) => value === "pending" },
      data,
      error,
      e.env,
    );
    await flush();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(load).toHaveBeenCalledTimes(2);
    // A server in trouble is asked less often than one making progress.
    await vi.advanceTimersByTimeAsync(3_000);
    expect(load).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(load).toHaveBeenCalledTimes(3);
    expect(error).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(error.mock.calls).toEqual([[new Error("offline 3")]]);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(data.mock.calls).toEqual([["pending"], ["ready"]]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(load).toHaveBeenCalledTimes(5);
    reader.stop();
  });

  it("reports a failed first read at once and keeps trying", async () => {
    vi.useFakeTimers();
    const e = environment();
    const load = vi
      .fn<(signal: AbortSignal) => Promise<string>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue("ready");
    const data = vi.fn(),
      error = vi.fn();
    const reader = startResearchRead(
      load,
      { intervalMs: 1000, while: (value) => value === "pending" },
      data,
      error,
      e.env,
    );
    await flush();
    expect(error).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(data.mock.calls).toEqual([["ready"]]);
    reader.stop();
  });

  it.each([
    ["refusal", new ResearchRequestError(403, "refused")],
    ["scope mismatch", new ResearchScopeError("wrong scope")],
    ["unreadable record", new z.ZodError([])],
  ])("stops a pending wait on a %s", async (_name, failure) => {
    vi.useFakeTimers();
    const e = environment();
    const load = vi
      .fn<(signal: AbortSignal) => Promise<string>>()
      .mockResolvedValueOnce("pending")
      .mockRejectedValue(failure);
    const error = vi.fn();
    const reader = startResearchRead(
      load,
      { intervalMs: 1000, while: (value) => value === "pending" },
      vi.fn(),
      error,
      e.env,
    );
    await flush();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(load).toHaveBeenCalledTimes(2);
    expect(error.mock.calls).toEqual([[failure]]);
    reader.stop();
  });

  it("invalidates a pre-write snapshot without overlapping an explicit refresh", async () => {
    const e = environment();
    const first = deferred<string>();
    const load = vi
      .fn<(signal: AbortSignal) => Promise<string>>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue("accepted");
    const data = vi.fn();
    const reader = startResearchRead(load, false, data, vi.fn(), e.env);
    reader.refresh();
    reader.refresh();
    expect(load.mock.calls[0]![0].aborted).toBe(true);
    expect(load).toHaveBeenCalledTimes(1);
    first.resolve("before write");
    await flush();
    expect(load).toHaveBeenCalledTimes(2);
    expect(data.mock.calls).toEqual([["accepted"]]);
    reader.stop();
  });

  it("ignores errors from a disposed identity, tears down listeners, and permits a new scope", async () => {
    vi.useFakeTimers();
    const e = environment();
    const old = deferred<string>();
    const load = vi
      .fn<(signal: AbortSignal) => Promise<string>>()
      .mockReturnValue(old.promise);
    const data = vi.fn(),
      error = vi.fn();
    const reader = startResearchRead(load, true, data, error, e.env);
    reader.stop();
    expect(load.mock.calls[0]![0].aborted).toBe(true);
    const next = startResearchRead(
      async () => "different source",
      true,
      data,
      error,
      e.env,
    );
    old.reject(new Error("stale"));
    await flush();
    expect(data.mock.calls).toEqual([["different source"]]);
    expect(error).not.toHaveBeenCalled();
    next.stop();
    e.visibility("hidden");
    e.visibility("visible");
    e.focus();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("retries visible transient failures and publishes the next successful result", async () => {
    vi.useFakeTimers();
    const e = environment();
    const failure = new Error("temporary");
    const load = vi
      .fn()
      .mockRejectedValueOnce(failure)
      .mockResolvedValue("recovered");
    const data = vi.fn(),
      error = vi.fn();
    const reader = startResearchRead(load, true, data, error, e.env);
    await flush();
    expect(error).toHaveBeenCalledWith(failure);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(data).toHaveBeenCalledWith("recovered");
    reader.stop();
  });

  it("keeps same-scope last good data on transient errors, but clears authorization, missing and scope refusals", () => {
    const previous = { data: ["existing"], loaded: true };
    expect(researchReadFailure(previous, new Error("offline"))).toEqual({
      ...previous,
      error: "offline",
    });
    expect(
      researchReadFailure(previous, new ResearchRequestError(503, "retry")),
    ).toEqual({ ...previous, error: "retry" });
    for (const code of [401, 403, 404]) {
      expect(
        researchReadFailure(
          previous,
          new ResearchRequestError(code, "refused"),
        ),
      ).toEqual({ error: "refused", refused: true });
    }
    expect(
      researchReadFailure(previous, new ResearchScopeError("wrong scope")),
    ).toEqual({ error: "wrong scope", refused: true });
  });
});
