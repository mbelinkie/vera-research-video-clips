import { z } from "zod";

// Private operator/Controls contract, not a public Research API route.
export const PilotQueueCancelSchema = z
  .object({
    jobId: z.uuid(),
    expectedAttempt: z.number().int().nonnegative(),
    expectedGeneration: z.number().int().positive(),
    idempotencyKey: z.string().min(1).max(128),
  })
  .strict();
export type PilotQueueCancel = z.infer<typeof PilotQueueCancelSchema>;
export const PilotQueueRowSchema = z
  .object({
    jobId: z.uuid(),
    project: z.string().max(256),
    title: z.string().max(256),
    submitter: z.string().max(256).nullable(),
    admittedAt: z.iso.datetime({ offset: true }),
    attempt: z.number().int().nonnegative(),
    generation: z.number().int().positive(),
    state: z.enum(["queued", "running", "canceling", "ineligible"]),
  })
  .strict();
export const PilotQueueListSchema = z
  .object({
    jobs: z.array(PilotQueueRowSchema).max(100),
    truncated: z.boolean(),
  })
  .strict();
export const PilotQueueCancelResultSchema = z
  .object({
    outcome: z.enum(["canceled", "canceling"]),
  })
  .strict();
export type PilotQueueList = z.infer<typeof PilotQueueListSchema>;
export type PilotQueueCancelResult = z.infer<
  typeof PilotQueueCancelResultSchema
>;
