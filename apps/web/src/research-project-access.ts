/**
 * Linked project access is decided by the server, not by absence from a
 * possibly still-loading project list. Never distinguish missing projects
 * from projects to which the member has no access.
 */
import { useEffect, useRef, useState } from "react";

import {
  ApiErrorSchema,
  ProjectMemberSchema,
  ResearchProjectAccessSchema,
  type ProjectRole,
  type ProjectSummary,
} from "@research-video/contracts";
import {
  membershipAdmission,
  type AdmissionRead,
  type MembershipAdmission,
} from "./membership-admission.ts";

import { cloudFetch } from "./browser-api.ts";
import type { LibraryAddress } from "./project-address.ts";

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
  administrator?: boolean;
}>;
export type ScopedAccess = {
  scope: ProjectAccessScope;
  access: Exclude<ProjectAccess, "pending">;
};

/** Real ownership. The Administrator acts as owner of every project, but only
 * their own projects' names are taken for a new one. */
export function ownsProject(
  project: Partial<
    Pick<ProjectSummary, "currentUserRole" | "administratorAccess">
  >,
): boolean {
  return (
    (project.administratorAccess
      ? project.administratorAccess.membershipRole
      : project.currentUserRole) === "owner"
  );
}

/** A nonmember visit has its own identity, never a fabricated admission epoch. */
export type ResearchEntryRead =
  | AdmissionRead
  | {
      status: "administrator";
      visit: { projectId: string; userId: string };
      role: ProjectRole;
    };
export type ResearchEntry = {
  generation: number;
  role: ProjectRole;
} & (
  | { membership: MembershipAdmission; visit?: never }
  | { visit: { projectId: string; userId: string }; membership?: never }
);

export function administratorEntry(
  payload: unknown,
  scope: ProjectAccessScope,
): ResearchEntryRead {
  const parsed = ResearchProjectAccessSchema.safeParse(payload);
  if (
    !parsed.success ||
    parsed.data.kind !== "vera-administrator" ||
    parsed.data.project.id !== scope.projectId ||
    parsed.data.userId !== scope.userId
  )
    return { status: "unavailable" };
  const role =
    parsed.data.project.state === "archived"
      ? "viewer"
      : parsed.data.effectiveRole;
  if (parsed.data.membership === null)
    return {
      status: "administrator",
      visit: { projectId: scope.projectId, userId: scope.userId },
      role,
    };
  const membership = membershipAdmission(
    parsed.data,
    scope.projectId,
    scope.userId,
  );
  return membership
    ? { status: "admitted", membership, role }
    : { status: "unavailable" };
}

export function researchEntry(
  result: ResearchEntryRead,
  generation: number,
): ResearchEntry | undefined {
  return result.status === "admitted"
    ? { generation, role: result.role, membership: result.membership }
    : result.status === "administrator"
      ? { generation, role: result.role, visit: result.visit }
      : undefined;
}

export function sameResearchEntry(
  a: ResearchEntry | undefined,
  b: ResearchEntry | undefined,
): boolean {
  if (!a || !b || a.generation !== b.generation || a.role !== b.role)
    return false;
  if (a.membership && b.membership)
    return (
      a.membership.projectId === b.membership.projectId &&
      a.membership.userId === b.membership.userId &&
      a.membership.admissionEpoch === b.membership.admissionEpoch
    );
  return Boolean(
    a.visit &&
    b.visit &&
    a.visit.projectId === b.visit.projectId &&
    a.visit.userId === b.visit.userId,
  );
}

export function projectAccessFrom(
  status: number,
  payload: unknown,
  scope: ProjectAccessScope,
): Exclude<ProjectAccess, "pending"> {
  if (scope.administrator && status >= 200 && status < 300) {
    const result = administratorEntry(payload, scope);
    return result.status === "admitted" || result.status === "administrator"
      ? "member"
      : "unknown";
  }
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
          `/cloud-api/api/projects/${encodeURIComponent(scope.projectId)}/${scope.administrator ? "research-access" : "my-membership"}`,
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
