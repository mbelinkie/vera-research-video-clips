import { z } from "zod";

const message = z
  .string()
  .trim()
  .min(1)
  .refine((value) => [...value].length <= 300);
export const PlannedDowntimeRequestSchema = z.strictObject({
  message,
  endsAt: z.iso.datetime({ offset: true }),
});
export const PlannedDowntimeNoticeSchema = z.strictObject({
  revision: z.uuid(),
  message,
  endsAt: z.iso.datetime(),
});
export type PlannedDowntimeNotice = z.infer<typeof PlannedDowntimeNoticeSchema>;
export type PlannedDowntimeRequest = z.infer<
  typeof PlannedDowntimeRequestSchema
>;
export const PlannedDowntimeDismissalSchema = z.strictObject({
  revision: z.uuid(),
});
export type PlannedDowntimeProjection = {
  canManage: boolean;
  notice: PlannedDowntimeNotice | null;
  unavailable?: true;
  /** Current account has dismissed this revision; notice remains manageable. */
  dismissedRevision?: string;
};
