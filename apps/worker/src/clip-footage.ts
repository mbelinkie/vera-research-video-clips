import type { ClipFootageRemake } from "@research-video/catalog";

import type { createWorkerFailureLog } from "./failure-log.ts";
import type { ClaimingWorkerResult, ClaimingWorkerRunner } from "./worker.ts";

/** Makes a clip's footage again once its words are timed, when the person who
 * confirmed its first footage still may (#1189). It keeps the word timing's
 * hours and limits, one clip at a time. The old footage is left where it is. */
export class ClipFootageWorker implements ClaimingWorkerRunner {
  constructor(
    private readonly options: {
      /** Asked before every clip: when tonight began, or nothing to wait. */
      schedule: () => Promise<Date | undefined>;
      claim: (retryBefore: Date) => Promise<ClipFootageRemake | undefined>;
      make: (remake: ClipFootageRemake) => Promise<void>;
      complete: (remake: ClipFootageRemake) => Promise<void>;
      stopped: () => boolean;
      logFailure: ReturnType<typeof createWorkerFailureLog>["report"];
    },
  ) {}

  async runOnce(): Promise<ClaimingWorkerResult> {
    const { schedule, claim, make, complete, logFailure } = this.options;
    const night = await schedule();
    const remake = night && (await claim(night));
    if (!remake) return "idle";
    try {
      await make(remake);
      await complete(remake);
      return "processed";
    } catch (error) {
      logFailure(error, {
        stage: "making the footage again",
        jobId: remake.clipId,
        stopped: this.options.stopped(),
      });
      return "failed";
    }
  }
}

/** One lane for work that must not overlap: each runner has a turn only while
 * those before it have nothing to do. */
export function inTurn(
  ...runners: readonly ClaimingWorkerRunner[]
): ClaimingWorkerRunner {
  return {
    async runOnce() {
      for (const runner of runners) {
        const result = await runner.runOnce();
        if (result !== "idle") return result;
      }
      return "idle";
    },
  };
}
