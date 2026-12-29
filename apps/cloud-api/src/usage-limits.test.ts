import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  GuardedResponse,
  PublicEgressGuard,
} from "@research-video/providers/public-egress";
import { createPublicAudioReader } from "./audio-import.ts";
import { createPublicPdfReader } from "./pdf-import.ts";
import { createPublicStillReader } from "./still-import.ts";
import {
  describeWait,
  PublicWindowLimit,
  RollingLimit,
} from "./usage-limits.ts";

describe("rolling limits", () => {
  it("refuses past the limit, recovers as the window rolls, and separates keys", () => {
    let now = 0;
    const limit = new RollingLimit(3, 60_000, () => now);
    expect(limit.take("a")).toBe(0);
    now = 20_000;
    expect([limit.take("a"), limit.take("a")]).toEqual([0, 0]);
    expect(limit.take("a")).toBe(40_000);
    expect(limit.take("b")).toBe(0);
    // Refused attempts are not recorded, so retrying never extends the wait.
    now = 59_999;
    for (let i = 0; i < 50; i++) expect(limit.take("a")).toBe(1);
    now = 60_000;
    expect(limit.take("a")).toBe(0);
    expect(limit.take("a")).toBe(20_000);
  });

  it("never lets more than the limit through any window", () => {
    let now = 0;
    const limit = new RollingLimit(100, 60_000, () => now, 10);
    const admitted: number[] = [];
    for (; now < 300_000; now += 137)
      if (limit.take("a") === 0) admitted.push(now);
    for (const start of admitted)
      expect(
        admitted.filter((at) => at >= start && at < start + 60_000).length,
      ).toBeLessThanOrEqual(100);
    expect(admitted.length).toBeGreaterThan(400);
  });

  it("weighs amounts and says how long to wait", () => {
    let now = 0;
    const limit = new RollingLimit(10, 60_000, () => now);
    limit.add("a", 6);
    now = 30_000;
    limit.add("a", 4);
    expect(limit.waitMs("a", 6)).toBe(30_000);
    expect(limit.waitMs("a", 7)).toBe(60_000);
    expect(describeWait(5_000)).toBe("a minute");
    expect(describeWait(150_000)).toBe("about 3 minutes");
    expect(describeWait(20 * 3_600_000)).toBe("about 20 hours");
  });
});

describe("public downloads", () => {
  afterEach(() => vi.useRealTimers());

  it.each([
    ["images", createPublicStillReader],
    ["audio", createPublicAudioReader],
    ["PDFs", createPublicPdfReader],
  ])(
    "keeps places free when one person's timed-out %s never finish",
    async (_kind, create) => {
      vi.useFakeTimers();
      const stuck: ((reason: Error) => void)[] = [];
      const fetch = vi.fn<PublicEgressGuard["fetch"]>(
        () => new Promise((_, reject) => stuck.push(reject)),
      );
      const read = create({ fetch });
      const url = "https://files.example.org/synthetic";
      const status = (person: string) =>
        read(url, person).then(
          () => 200,
          (error: { statusCode: number }) => error.statusCode,
        );
      const outcomes: number[] = [];
      // Each round starts after the last timed out, as separate requests do.
      for (let round = 0; round < 3; round++) {
        const tries = Promise.all([status("alice"), status("alice")]);
        await vi.advanceTimersByTimeAsync(20_000);
        outcomes.push(...(await tries));
      }
      fetch.mockResolvedValue({
        status: 200,
        body: Buffer.from("synthetic"),
      } as GuardedResponse);
      expect(await status("bob")).toBe(200);
      expect(outcomes).toEqual([504, 504, 429, 429, 429, 429]);
      // Alice gets her places back when her downloads really end.
      for (const reject of stuck) reject(new Error("Lookup failed"));
      await vi.advanceTimersByTimeAsync(0);
      expect(await status("alice")).toBe(200);
    },
  );
});

it("admits both public ceilings atomically, without recording refused keys", () => {
  let now = 0;
  const limit = new PublicWindowLimit(2, 3, 300_000, () => now);
  expect(limit.take("a")).toBe(0);
  expect(limit.take("a")).toBe(0);
  for (let i = 0; i < 20; i++) expect(limit.take("a")).toBe(300_000);
  expect(limit.take("b")).toBe(0);
  for (let i = 0; i < 1000; i++) expect(limit.take(String(i))).toBe(300_000);
  now += 300_000;
  expect(limit.take("a")).toBe(0);
  expect(limit.take("b")).toBe(0);
  expect(limit.take("c")).toBe(0);
});
