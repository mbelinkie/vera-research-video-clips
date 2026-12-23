import { describe, expect, it } from "vitest";

import { languageName, translationProgress } from "./translation-offer.tsx";

const tenMinutes = 600_000;

describe("the translation strip", () => {
  it("names languages in English", () => {
    expect(languageName("ko")).toBe("Korean");
    expect(languageName("pt-BR")).toBe("Portuguese");
  });

  const at = (percent: number, reachedMs: number, elapsedMs = reachedMs) =>
    translationProgress({ percent, reachedMs, elapsedMs }, tenMinutes);

  it("gives no time until a part has been translated", () => {
    expect(translationProgress(undefined, tenMinutes)).toEqual({ progress: 0 });
  });

  it("works out the time left from the pace so far", () => {
    expect(at(25, 120_000)).toEqual({
      left: "about 6 min left",
      progress: 0.25,
    });
    // The same point reached at a third of the speed.
    expect(at(25, 360_000).left).toBe("about 18 min left");
    expect(at(25, 120_000, 135_000).progress).toBeCloseTo(0.28);
  });

  it("adds time while the next part is overdue, without moving the bar back", () => {
    // 5% parts at 24 s each: 30% was due at 144 s.
    expect(at(25, 120_000, 144_000).progress).toBeCloseTo(0.3);
    const late = at(25, 120_000, 300_000);
    expect(late.progress).toBeCloseTo(0.3);
    expect(late.left).toBe("about 12 min left");
  });

  it("expects a short video's parts to be as long as Whisper's", () => {
    // One 30-second part of a minute took 2 minutes; the second is on time.
    expect(
      translationProgress(
        { percent: 50, reachedMs: 120_000, elapsedMs: 180_000 },
        60_000,
      ),
    ).toEqual({ left: "about 1 min left", progress: 0.75 });
  });

  it("is almost done when only finishing is left", () => {
    const almost = { left: "almost done", progress: 0.95 };
    expect(at(100, 480_000)).toEqual(almost);
    expect(at(96, 480_000, 600_000)).toEqual(almost);
  });
});
