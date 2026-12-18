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
