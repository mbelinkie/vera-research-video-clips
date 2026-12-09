import type {
  PaidService,
  PaidServicePolicy,
  PaidServiceDecision,
  PaidServiceDenial,
  ProjectRole,
} from "@research-video/contracts";

export const DEFAULT_PAID_SERVICE_POLICIES = Object.freeze({
  transcription: "approval_required",
  translation: "approval_required",
  narration: "producers_and_editors",
} as const satisfies Record<PaidService, PaidServicePolicy>);

/** For narration, callers pass true: its provider setup belongs to Authoring. */
export function decidePaidUse(
  role: ProjectRole | null | undefined,
  policy: PaidServicePolicy,
  providerSetUp: boolean,
): PaidServiceDecision {
  if (!role || role === "viewer") return "not_for_viewers";
  if (!providerSetUp) return "not_set_up";
  if (policy === "off") return "off";
  if (policy === "approval_required") return "approval_required";
  if (role === "owner" || role === "administrator") return "allowed";
  if (
    role === "editor" &&
    (policy === "producers_and_editors" || policy === "everyone_except_viewers")
  )
    return "allowed";
  if (role === "researcher" && policy === "everyone_except_viewers")
    return "allowed";
  return "approval_required";
}

export class PaidServiceNotAllowedError extends Error {
  readonly statusCode = 403;
  readonly code = "paid_service_not_allowed";

  constructor(readonly decision: PaidServiceDenial) {
    super("This project does not allow this paid service for your role.");
    this.name = "PaidServiceNotAllowedError";
  }
}
