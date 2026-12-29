/**
 * Linked project access is decided by the server, not by absence from a
 * possibly still-loading project list. Never distinguish missing projects
 * from projects to which the member has no access.
 */
import { useEffect, useRef, useState } from "react";

import { ApiErrorSchema, ProjectMemberSchema } from "@research-video/contracts";

import { cloudFetch } from "./browser-api.ts";
import type { LibraryAddress } from "./project-address.ts";
import type { MembershipAdmission } from "./membership-admission.ts";

/** URL intent is not admission. The workspace may only read it with the
 * current account's exact active project grant. */
export function admittedLibraryAddress(
  address: LibraryAddress | undefined,
  project:
    { id: string; state?: "archived" | "closed" | undefined } | undefined,
  admission: MembershipAdmission | undefined,
  userId: string | undefined,
  current: boolean,
): LibraryAddress | undefined {
  return address &&
    current &&
    userId &&
    project &&
    project.state === undefined &&
    address.projectId === project.id &&
    admission?.projectId === project.id &&
    admission.userId === userId
    ? address
    : undefined;
}

export type ProjectAccess = "pending" | "member" | "denied" | "unknown";

// Object identity distinguishes repeated visits and sessions, even A -> B -> A.
export type ProjectAccessScope = Readonly<{
  projectId: string;
  userId: string;
}>;
export type ScopedAccess = {
  scope: ProjectAccessScope;
  access: Exclude<ProjectAccess, "pending">;
};

export function projectAccessFrom(
  status: number,
  payload: unknown,
  scope: ProjectAccessScope,
): Exclude<ProjectAccess, "pending"> {
  if (
    status >= 200 &&
    status < 300 &&
    payload &&
    typeof payload === "object" &&
    "membership" in payload
  ) {
    const parsed = ProjectMemberSchema.safeParse(payload.membership);
    if (
      parsed.success &&
      parsed.data.projectId === scope.projectId &&
      parsed.data.userId === scope.userId
    )
      return "member";
  }
  if (status === 403) {
    const parsed = ApiErrorSchema.safeParse(payload);
    if (parsed.success && parsed.data.error.code === "project_access_denied")
      return "denied";
  }
  return "unknown";
}

export function scopedProjectAccess(
  scope: ProjectAccessScope | undefined,
  answer: ScopedAccess | undefined,
): ProjectAccess {
  if (!scope) return "unknown";
  return answer?.scope === scope ? answer.access : "pending";
}

// The list is needed for a safe member header and for the refusal page's
// own-project navigation. Neither response alone can mount the workspace.
export function linkedProjectAccess(
  membership: ProjectAccess,
  list: "pending" | "loaded" | "unknown",
  listed: boolean,
): ProjectAccess {
  if (membership === "pending" || list === "pending") return "pending";
  if (list !== "loaded") return "unknown";
  if (membership === "denied") return "denied";
  return membership === "member" && listed ? "member" : "unknown";
}

export function useProjectAccess(
  scope: ProjectAccessScope | undefined,
  auth: Parameters<typeof cloudFetch>[2],
): ProjectAccess {
  const [answer, setAnswer] = useState<ScopedAccess>();
  const latest = useRef(scope);
  latest.current = scope;
  useEffect(() => {
    if (!scope) return;
    const controller = new AbortController();
    const active = () => !controller.signal.aborted && latest.current === scope;
    void (async () => {
      try {
        const response = await cloudFetch(
          `/cloud-api/api/projects/${encodeURIComponent(scope.projectId)}/my-membership`,
          {
            signal: controller.signal,
            headers: { accept: "application/json" },
          },
          {
            ...auth,
            onUnavailable: (reason) => {
              if (active()) auth.onUnavailable?.(reason);
            },
          },
        );
        const payload = await response.json().catch(() => undefined);
        if (active())
          setAnswer({
            scope,
            access: projectAccessFrom(response.status, payload, scope),
          });
      } catch {
        if (active()) setAnswer({ scope, access: "unknown" });
      }
    })();
    return () => controller.abort();
    // The caller's scope changes whenever the request identity changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope]);
  return scopedProjectAccess(scope, answer);
}
