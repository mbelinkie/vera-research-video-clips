import type { ClipFootageRemake } from "@research-video/catalog";
import { describe, expect, it, vi } from "vitest";

import { ClipFootageWorker, inTurn } from "./clip-footage.ts";

const remake: ClipFootageRemake = {
  projectId: "project",
  clipId: "clip",
  clipVersion: 4,
  rangeRevision: 2,
  confirmedBy: { userId: "person", externalSubject: "fixture:person" },
  rightsBasisVersion: 1,
};
const fourAm = new Date("2026-12-29T09:00:00Z");

function worker(
  changes: Partial<ConstructorParameters<typeof ClipFootageWorker>[0]> = {},
) {
  const options = {
    schedule: vi.fn(async (): Promise<Date | undefined> => fourAm),
    claim: vi.fn(async (): Promise<ClipFootageRemake | undefined> => remake),
    make: vi.fn(async () => undefined),
    complete: vi.fn(async () => undefined),
    stopped: () => false,
    logFailure: vi.fn(),
    ...changes,
  };
  return { options, lane: new ClipFootageWorker(options) };
}

describe("making a timed clip's footage again (#1189)", () => {
  it("makes one clip's footage and records it", async () => {
    const { lane, options } = worker();
    expect(await lane.runOnce()).toBe("processed");
    expect(options.claim).toHaveBeenCalledWith(fourAm);
    expect(options.make).toHaveBeenCalledWith(remake);
    expect(options.complete).toHaveBeenCalledWith(remake);
  });

  it("claims nothing while the computer is busy", async () => {
    const { lane, options } = worker({ schedule: async () => undefined });
    expect(await lane.runOnce()).toBe("idle");
    expect(options.claim).not.toHaveBeenCalled();
  });

  it("leaves failed footage unrecorded, so another night tries it", async () => {
    const error = new Error("The download stopped.");
    const { lane, options } = worker({ make: () => Promise.reject(error) });
    expect(await lane.runOnce()).toBe("failed");
    expect(options.complete).not.toHaveBeenCalled();
    expect(options.logFailure).toHaveBeenCalledWith(error, {
      stage: "making the footage again",
      jobId: "clip",
      stopped: false,
    });
  });

  it("waits until no clip is left to time", async () => {
    const timing = vi
      .fn<() => Promise<"processed" | "failed" | "idle">>()
      .mockResolvedValueOnce("processed")
      .mockResolvedValueOnce("failed")
      .mockResolvedValue("idle");
    const { lane, options } = worker();
    const both = inTurn({ runOnce: timing }, lane);
    await both.runOnce();
    await both.runOnce();
    expect(options.make).not.toHaveBeenCalled();
    expect(await both.runOnce()).toBe("processed");
    expect(options.make).toHaveBeenCalledTimes(1);
  });
});
