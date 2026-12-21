import type { ProjectSummary } from "@research-video/contracts";

/** A title-menu selection must belong to the current account/project/role
 * lifetime, and to the last authorized list. Identity is intentionally an
 * object, not a project ID: switching A -> B -> A must reject old callbacks. */
export function canSwitchDesktopProject(
  scope: object,
  currentScope: object,
  projects: readonly Pick<ProjectSummary, "id">[],
  nextId: string,
): boolean {
  return (
    scope === currentScope && projects.some((project) => project.id === nextId)
  );
}

/** Home is a scoped navigation, not a project or account mutation. */
export function canGoDesktopHome(scope: object, currentScope: object): boolean {
  return scope === currentScope;
}

/** Explicit Home wins over automatic recency for the current account. */
export function shouldResumeDesktopProject(
  userId: string,
  homeUserId: string | undefined,
): boolean {
  return userId !== homeUserId;
}
