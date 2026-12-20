import type { SharedProcessAdmission } from "../../../scripts/pilot-host/shared-process-admission.ts";

export function sharedClaimRunner<Result extends string>(
  worker: { runOnce(): Promise<Result> },
  lifetime: SharedProcessAdmission,
): { runOnce(): Promise<Result> } {
  return {
    runOnce: () =>
      lifetime.run("worker", async () => {
        const result = await worker.runOnce();
        if (result === "lease-lost")
          throw new Error("Shared worker terminal outcome uncertain");
        return result;
      }),
  };
}
