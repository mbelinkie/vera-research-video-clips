import { randomUUID } from "node:crypto";
import type { SharedProjectCatalog } from "@research-video/catalog";
import { BatchOptionsSchema } from "@research-video/contracts";
import type { VideoMetadata } from "@research-video/providers";
import { describe, expect, it, vi } from "vitest";
import { preflightTranscriptionBatch } from "./app.ts";

describe("batch preflight metadata provenance", () => {
  it("collects only provider metadata for the requested normalized identity", async () => {
    const catalog = {
      findProjectVideoTranscriptStates: vi.fn(async () => new Map()),
      estimateProjectPaidBatch: vi.fn(async () => ({})),
    } as unknown as SharedProjectCatalog;
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:batch-provenance",
    };
    const first = "ReadyVideo1";
    const second = "OtherVideo1";
    const collected = new Map<string, VideoMetadata>();
    const resolve = vi.fn(async (videoId: string) => ({
      videoId: videoId === first ? first : "WrongVideo1",
      title: "Generated fixture",
    }));
    const result = await preflightTranscriptionBatch(
      catalog,
      { resolve },
      actor,
      randomUUID(),
      [first, second],
      BatchOptionsSchema.parse({}),
      false,
      false,
      { collected },
    );
    expect(result.items.map((item) => item.status)).toEqual(["ready", "ready"]);
    expect(collected).toEqual(
      new Map([[first, { videoId: first, title: "Generated fixture" }]]),
    );
  });
});
