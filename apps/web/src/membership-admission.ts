import { OwnProjectMembershipSchema } from "@research-video/contracts";

export type MembershipAdmission = {
  projectId: string;
  userId: string;
  admissionEpoch: number;
};

export function membershipAdmission(
  payload: unknown,
  projectId: string,
  userId: string,
): MembershipAdmission | undefined {
  if (!payload || typeof payload !== "object" || !("membership" in payload))
    return;
  const parsed = OwnProjectMembershipSchema.safeParse(payload.membership);
  if (
    !parsed.success ||
    parsed.data.projectId !== projectId ||
    parsed.data.userId !== userId
  )
    return;
  return { projectId, userId, admissionEpoch: parsed.data.admissionEpoch };
}

export function sameAdmission(
  previous: MembershipAdmission | undefined,
  current: MembershipAdmission | undefined,
): boolean {
  return Boolean(
    previous &&
    current &&
    previous.projectId === current.projectId &&
    previous.userId === current.userId &&
    previous.admissionEpoch === current.admissionEpoch,
  );
}
