import type { AccountSession } from "./account-state.ts";
import {
  sameAdmission,
  type AdmissionRead,
  type MembershipAdmission,
} from "./membership-admission.ts";
import type { ProjectRole } from "@research-video/contracts";

export type RetainedProjectScope = Readonly<
  MembershipAdmission & { hadWritableRole: boolean }
>;

export type RecoveryDisposition =
  "wait-account" | "discard" | "wait-admission" | "read-only" | "restore";

/** Both list and membership must belong to the current account generation. */
export function recoveryDisposition(
  saved: RetainedProjectScope,
  session: AccountSession | undefined,
  listed: ProjectRole | false | undefined,
  admission: AdmissionRead | undefined,
): RecoveryDisposition {
  if (!session?.authenticated) return "wait-account";
  if (!session.registered || session.user.id !== saved.userId) return "discard";
  if (listed === false || admission?.status === "denied") return "discard";
  if (!listed || !admission || admission.status !== "admitted")
    return "wait-admission";
  if (!sameAdmission(saved, admission.membership)) return "discard";
  if (listed !== admission.role) return "wait-admission";
  if (saved.hadWritableRole && admission.role === "viewer") return "read-only";
  return "restore";
}
