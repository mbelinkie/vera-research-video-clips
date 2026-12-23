import type { SharedProcessAdmission } from "../../../scripts/pilot-host/shared-process-admission.ts";

/** Hold one admission for the whole of each claimed job. A job that failed or
 * lost its lease has finished here; its durable row is claimed again later. */
export function sharedClaimRunner<Result extends string>(
  worker: { runOnce(): Promise<Result> },
  lifetime: SharedProcessAdmission,
): { runOnce(): Promise<Result> } {
  return { runOnce: () => lifetime.run("worker", () => worker.runOnce()) };
}
