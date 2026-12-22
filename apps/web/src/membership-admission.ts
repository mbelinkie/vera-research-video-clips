import {
  OwnProjectMembershipSchema,
  type ProjectRole,
} from "@research-video/contracts";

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

export type AdmissionRead =
  | { status: "admitted"; membership: MembershipAdmission; role: ProjectRole }
  | { status: "denied" | "unavailable" };

/** Only an explicit scoped access denial is evidence of revocation. */
export function admissionReadFailure(error: unknown): AdmissionRead {
  return {
    status:
      error instanceof Error &&
      "status" in error &&
      error.status === 403 &&
      "code" in error &&
      error.code === "project_access_denied"
        ? "denied"
        : "unavailable",
  };
}
