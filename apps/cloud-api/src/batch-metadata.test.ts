import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  VideoMetadata,
  VideoMetadataProvider,
} from "@research-video/providers";
import {
  BatchMetadataScheduler,
  batchMetadataScheduler,
} from "./batch-metadata.ts";

afterEach(() => vi.useRealTimers());

describe("BatchMetadataScheduler", () => {
  it("shares a cap across callers, preserves FIFO starts and isolates a hung call", async () => {
    vi.useFakeTimers();
    const started: string[] = [];
    const signals: AbortSignal[] = [];
    let active = 0;
    let peak = 0;
    let finishHung!: (metadata: VideoMetadata) => void;
    const provider: VideoMetadataProvider = {
      async resolve(videoId, signal) {
        started.push(videoId);
        signals.push(signal!);
        peak = Math.max(peak, ++active);
        try {
          if (videoId === "hung") {
            return await new Promise<VideoMetadata>((resolve) => {
              finishHung = resolve;
            });
          }
          await new Promise((resolve) => setTimeout(resolve, 150));
          return { videoId, title: videoId };
        } finally {
          active--;
        }
      },
    };
    const scheduler = batchMetadataScheduler(provider);
    expect(batchMetadataScheduler(provider)).toBe(scheduler);
    const ids = ["hung", ...Array.from({ length: 99 }, (_, i) => String(i))];
    const results = Promise.allSettled(ids.map((id) => scheduler.resolve(id)));
    await vi.advanceTimersByTimeAsync(4_500);
    const settled = await results;
    expect(started).toEqual(ids);
    expect(peak).toBe(8);
    expect(signals[0]?.aborted).toBe(true);
    expect(settled[0]).toMatchObject({ status: "rejected" });
    expect(settled.slice(1)).toEqual(
      ids.slice(1).map((videoId) => ({
        status: "fulfilled",
        value: { videoId, title: videoId },
      })),
    );
    expect(active).toBe(1);
    finishHung({ videoId: "hung", title: "late" });
    await vi.advanceTimersByTimeAsync(0);
    expect(active).toBe(0);
  });

  it("expires queued work and refuses overflow without reusing unsettled permits", async () => {
    vi.useFakeTimers();
    let finish!: (value: VideoMetadata) => void;
    const provider = {
      resolve: vi.fn(
        (_id: string, _signal?: AbortSignal) =>
          new Promise<VideoMetadata>((resolve) => {
            finish = resolve;
          }),
      ),
    };
    const scheduler = new BatchMetadataScheduler(provider, 1, 20, 60, 1);
    const results = Promise.allSettled([
      scheduler.resolve("hung"),
      scheduler.resolve("queued"),
      scheduler.resolve("overflow"),
    ]);
    await vi.advanceTimersByTimeAsync(60);
    const settled = await results;
    expect(
      settled.map((result) =>
        result.status === "rejected" ? result.reason.message : "",
      ),
    ).toEqual([
      "Metadata lookup timed out.",
      "Metadata lookup queue timed out.",
      "Metadata lookup queue is full.",
    ]);
    expect(provider.resolve).toHaveBeenCalledTimes(1);
    expect(provider.resolve.mock.calls[0]?.[1]?.aborted).toBe(true);
    finish({ videoId: "hung", title: "late" });
    await vi.advanceTimersByTimeAsync(0);
    const next = scheduler.resolve("next");
    await vi.advanceTimersByTimeAsync(0);
    finish({ videoId: "next", title: "next" });
    await expect(next).resolves.toEqual({ videoId: "next", title: "next" });
  });
});
