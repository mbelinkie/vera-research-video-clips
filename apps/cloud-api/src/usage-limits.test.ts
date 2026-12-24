import { describe, expect, it } from "vitest";
import { describeWait, RollingLimit } from "./usage-limits.ts";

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
