import { describe, expect, it } from "vitest";

import { wordTimingNotice } from "./word-timing-notice.tsx";

const version = "11111111-1111-4111-8111-111111111111";
const pending = (runningMs?: number) =>
  ({
    transcriptVersionId: version,
    state: "pending",
    ...(runningMs === undefined ? {} : { runningMs }),
  }) as const;
const tenMinutes = 600_000;

describe("the word timing notice", () => {
  it("shows nothing without timing under way", () => {
    expect(wordTimingNotice(undefined, tenMinutes)).toBeUndefined();
    for (const state of ["none", "ready"] as const)
      expect(
        wordTimingNotice({ transcriptVersionId: version, state }, tenMinutes),
      ).toBeUndefined();
  });

  it("says when it waits its turn", () => {
    expect(wordTimingNotice(pending(), tenMinutes)).toEqual({
      text: "Word timing is waiting to start",
      progress: 0,
    });
  });

  it("estimates the time left, and says so in whole minutes", () => {
    const early = wordTimingNotice(pending(0), tenMinutes)!;
    expect(early).toEqual({
      text: "Timing each word · about 4 min left",
      progress: 0,
    });
    const later = wordTimingNotice(pending(120_000), tenMinutes)!;
    expect(later.text).toBe("Timing each word · about 2 min left");
    expect(later.progress).toBeGreaterThan(0.4);
  });

  it("never looks finished while the job is still running", () => {
    for (const runningMs of [200_000, 230_000, 400_000, 4_000_000]) {
      const notice = wordTimingNotice(pending(runningMs), tenMinutes)!;
      expect(notice.progress).toBeLessThanOrEqual(0.95);
      expect(notice.text).not.toContain("0 min");
    }
    expect(wordTimingNotice(pending(4_000_000), tenMinutes)!.text).toBe(
      "Timing each word · taking longer than usual",
    );
  });

  it("expects a longer video to take longer", () => {
    const at = (length: number) =>
      wordTimingNotice(pending(60_000), length)!.progress!;
    expect(at(3 * 3_600_000)).toBeLessThan(at(tenMinutes));
  });

  it("says when timing did not finish, without a bar", () => {
    expect(
      wordTimingNotice(
        { transcriptVersionId: version, state: "unavailable" },
        tenMinutes,
      ),
    ).toEqual({
      text: "Word timing didn't finish. You can still select by line.",
    });
  });
});
