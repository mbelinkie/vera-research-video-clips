import { useEffect, useMemo, useRef, useState } from "react";
import {
  ProjectMemberRosterEntrySchema,
  ProjectMemberSchema,
  type ProjectRole,
} from "@research-video/contracts";
import type { HomeProject, HomeRoster } from "./lifted/vera-home-values.ts";

export function admittedProject(
  projects: readonly { id: string }[],
  id: string,
) {
  return Boolean(id && projects.some((project) => project.id === id));
}

/** Refresh is not navigation. An explicit (or renewed) selection must still
 * be admitted; a revoked selection returns Home, never to a different row. */
export function projectAfterList(
  projects: readonly { id: string }[],
  current: string,
  renewal: string,
  fixture = false,
) {
  const preferred = current || renewal;
  if (admittedProject(projects, preferred)) return preferred;
  return fixture && !preferred ? (projects[0]?.id ?? "") : "";
}

/** The fresh membership must agree with the admitted summary, including
 * role. A concurrent downgrade requires a refreshed summary, not old UI. */
export function homeMemberAdmitted(
  payload: unknown,
  projectId: string,
  userId: string,
  role: ProjectRole | undefined,
) {
  if (!payload || typeof payload !== "object" || !("membership" in payload))
    return false;
  const parsed = ProjectMemberSchema.safeParse(payload.membership);
  return (
    parsed.success &&
    parsed.data.projectId === projectId &&
    parsed.data.userId === userId &&
    parsed.data.role === role
  );
}

export function projectHomeRoster(
  payload: unknown,
  projectId: string,
  userId: string,
  role?: ProjectRole,
  administratorAccess?: HomeProject["administratorAccess"],
): HomeRoster {
  const parsed = ProjectMemberRosterEntrySchema.array().safeParse(payload);
  const self = parsed.success
    ? parsed.data.find((member) => member.userId === userId)
    : undefined;
  const expectedRole = administratorAccess
    ? administratorAccess.membershipRole
    : role;
  if (
    !parsed.success ||
    (expectedRole === null
      ? self !== undefined
      : !self || (expectedRole !== undefined && self.role !== expectedRole)) ||
    parsed.data.some(
      (member) =>
        member.projectId !== projectId || member.user.id !== member.userId,
    )
  )
    return { status: "unavailable" };
  return {
    status: "ready",
    members: parsed.data.map(({ userId, displayName, role }) => ({
      userId,
      displayName,
      role,
    })),
  };
}

type Request = (path: string, init?: RequestInit) => Promise<unknown>;
type RosterScope = {
  projects: readonly HomeProject[];
  userId: string;
  generation: number;
  request: Request;
};

/** The list object is the admission snapshot; never display a roster from a
 * previous snapshot/account, even before the effect cleanup has executed. */
export function useHomeRosters(
  projects: readonly HomeProject[] | undefined,
  userId: string | undefined,
  generation: number,
  request: Request,
): ReadonlyMap<string, HomeRoster> {
  const scope = useMemo<RosterScope | undefined>(
    () =>
      projects && userId
        ? { projects, userId, generation, request }
        : undefined,
    [projects, userId, generation, request],
  );
  const latest = useRef(scope);
  latest.current = scope;
  const [result, setResult] = useState<{
    scope: RosterScope;
    rosters: ReadonlyMap<string, HomeRoster>;
  }>();
  useEffect(() => {
    if (!scope) return;
    const currentScope = scope;
    const controller = new AbortController();
    const active = () => !controller.signal.aborted && latest.current === scope;
    const rosters = new Map<string, HomeRoster>();
    for (const project of scope.projects)
      rosters.set(project.id, { status: "loading" });
    setResult({ scope, rosters: new Map(rosters) });
    let index = 0;
    async function worker() {
      while (active() && index < currentScope.projects.length) {
        const project = currentScope.projects[index++]!;
        let roster: HomeRoster;
        try {
          const payload = await currentScope.request(
            `/api/projects/${encodeURIComponent(project.id)}/members`,
            { signal: controller.signal },
          );
          roster = projectHomeRoster(
            payload,
            project.id,
            currentScope.userId,
            project.currentUserRole,
            project.administratorAccess,
          );
        } catch {
          roster = { status: "unavailable" };
        }
        if (!active()) return;
        rosters.set(project.id, roster);
        setResult({ scope: currentScope, rosters: new Map(rosters) });
      }
    }
    void Promise.all(
      Array.from({ length: Math.min(4, scope.projects.length) }, worker),
    );
    return () => controller.abort();
  }, [scope]);
  return scope && result?.scope === scope
    ? result.rosters
    : new Map(
        projects?.map((project) => [
          project.id,
          { status: "loading" } as const,
        ]),
      );
}
