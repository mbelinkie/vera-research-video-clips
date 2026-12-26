/**
 * The archived projects under the project list (#286), with their Open and
 * Restore buttons. Rows and buttons are the project list's own. Its code loads
 * when the Archived link is first pressed (archived-projects.tsx).
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ProjectRole, ProjectSummary } from "@research-video/contracts";
import { ProjectReleaseMenu } from "./project-release-menu.tsx";
import {
  releaseDateLabel,
  releaseDay,
  type ReleaseMenuAction,
} from "./project-release.ts";
import { changeProjectState, readArchived } from "./project-closure.ts";

const ROLE: Record<ProjectRole, string> = {
  owner: "Producer",
  administrator: "Producer",
  editor: "Editor",
  researcher: "Researcher",
  viewer: "Viewer",
};

export function ArchivedList({
  id,
  open,
  address,
  request,
  onRestored,
  revision = 0,
  menuId,
  onMenuToggle,
  onMenuAction,
}: {
  id: string;
  open: boolean;
  /** A project’s address. Importing it here would split the start-up code. */
  address(projectId: string): string;
  request(path: string, init?: RequestInit): Promise<unknown>;
  /** Reads the project list again. */
  onRestored(): Promise<void>;
  revision?: number;
  menuId?: string | null;
  onMenuToggle?(id: string, open: boolean): void;
  onMenuAction?(
    project: ProjectSummary,
    action: ReleaseMenuAction,
    trigger: HTMLButtonElement,
  ): void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [projects, setProjects] = useState<ProjectSummary[]>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [message, setMessage] = useState<{ text: string; failed?: boolean }>();
  const working = useRef(false);
  const pressed = useRef<string>(undefined);
  // A new list, or a closed one, retires every earlier answer.
  const reading = useRef(0);
  const requests = useRef(
    new Map<string, { key: string; version: number; unclear?: boolean }>(),
  );
  useEffect(
    () => () => {
      reading.current = -1;
    },
    [],
  );

  async function read() {
    const own = ++reading.current;
    try {
      const listed = await readArchived(request);
      if (reading.current !== own) return;
      setFailed(false);
      setProjects(listed);
    } catch {
      if (reading.current !== own) return;
      setFailed(true);
      setProjects(undefined);
    }
  }
  // Each opening starts afresh, before anything old is shown.
  useLayoutEffect(() => {
    setMessage(undefined);
    if (!open) {
      reading.current++;
      return;
    }
    setProjects(undefined);
    setFailed(false);
    void read();
    // Only opening and closing count, not a new request function.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, revision]);
  async function restore(project: ProjectSummary) {
    if (working.current) return;
    working.current = true;
    setBusy(project.id);
    setMessage(undefined);
    const own: { key: string; version: number; unclear?: boolean } =
      requests.current.get(project.id) ?? {
        key: crypto.randomUUID(),
        version: project.version,
      };
    requests.current.set(project.id, own);
    const { status } = await changeProjectState(
      (path, init) => request(`/api/projects/${project.id}${path}`, init),
      project.id,
      "restore",
      own.version,
      own.key,
    );
    if (reading.current < 0) return;
    // The same request is asked again while it may still be running.
    const waits = status === "busy" || status === "limited";
    const again = waits && !own.unclear;
    const unknown = status === "unknown" || (waits && !again);
    if (unknown) own.unclear = true;
    if (!unknown && !again) {
      requests.current.delete(project.id);
      await Promise.allSettled([read(), onRestored()]);
    }
    working.current = false;
    if (reading.current < 0) return;
    setBusy(undefined);
    pressed.current = project.id;
    setMessage(
      status === "done"
        ? { text: `“${project.name}” is back in everyone’s project list.` }
        : {
            failed: true,
            text: unknown
              ? `VERA didn’t confirm this. “${project.name}” may or may not be restored. Try again to find out.`
              : again
                ? `“${project.name}” wasn’t restored. ${
                    status === "busy"
                      ? "The project is in use. Try again."
                      : "You made many changes in a short time. Try again in a few minutes."
                  }`
                : status === "gone"
                  ? `“${project.name}” can’t be restored. It was deleted, or you were removed from it.`
                  : status === "refused"
                    ? `“${project.name}” wasn’t restored. Only Producers can restore a project.`
                    : `“${project.name}” had just changed, so nothing was restored here. Both lists are up to date now.`,
          },
    );
  }
  // The button that was pressed may be gone. Keep the keyboard close by, once
  // the new list is on the page.
  useEffect(() => {
    const project = pressed.current;
    pressed.current = undefined;
    const focus = document.activeElement;
    const section = root.current?.parentElement;
    if (
      project &&
      message &&
      (!focus || focus === document.body || section?.contains(focus))
    )
      (
        section?.querySelector<HTMLElement>(`[data-restore="${project}"]`) ??
        section?.querySelector<HTMLElement>("[data-archived-link]")
      )?.focus();
  }, [message]);

  if (!open) return null;
  return (
    <div ref={root} id={id} className="archived-body">
      {message && (
        <p
          role={message.failed ? "alert" : "status"}
          className={message.failed ? "archived-failed" : "archived-note"}
        >
          {message.text}
        </p>
      )}
      {failed ? (
        <div role="alert" className="archived-failed archived-retry">
          <span>Archived projects didn’t load.</span>
          <button
            type="button"
            className="archived-button"
            onClick={() => void read()}
          >
            Try again
          </button>
        </div>
      ) : !projects ? (
        <p role="status" className="archived-note">
          Loading archived projects…
        </p>
      ) : !projects.length ? (
        <p className="archived-note" data-archived-empty="1">
          No archived projects.
        </p>
      ) : (
        <div
          role="table"
          aria-label="Archived projects"
          className="archived-table"
        >
          <div role="row" className="archived-row archived-head">
            <span role="columnheader">Project</span>
            <span role="columnheader">Your role</span>
            <span role="columnheader">Members</span>
            <span role="columnheader">Actions</span>
          </div>
          {projects.map((project) => {
            const producer = ROLE[project.currentUserRole] === "Producer";
            return (
              <div
                key={project.id}
                role="row"
                className="archived-row"
                data-archived={project.id}
              >
                <div role="cell" className="archived-project">
                  <span className="archived-name" title={project.name}>
                    {project.name}
                  </span>
                  <span className="archived-about">
                    {project.description || "No description"}
                  </span>
                  {project.archivedByDisplayName && (
                    <span className="archived-about">
                      Archived by {project.archivedByDisplayName}
                    </span>
                  )}
                  {project.release && (
                    <span className="archived-release-status">
                      ✓ Released {releaseDateLabel(releaseDay(project.release))}
                    </span>
                  )}
                </div>
                <div role="cell" className="archived-role">
                  <span>{ROLE[project.currentUserRole]}</span>
                  {project.currentUserRole === "owner" && (
                    <span className="archived-owner">Owner</span>
                  )}
                </div>
                <span role="cell" className="archived-count">
                  {project.memberCount}{" "}
                  {project.memberCount === 1 ? "member" : "members"}
                </span>
                <div role="cell">
                  <a
                    className="archived-link"
                    data-archived-open={project.id}
                    aria-label={`Open ${project.name}`}
                    href={address(project.id)}
                  >
                    Open
                  </a>{" "}
                  {producer ? (
                    <button
                      type="button"
                      className="archived-button"
                      data-restore={project.id}
                      aria-label={`Bring back ${project.name}`}
                      aria-disabled={busy !== undefined || undefined}
                      onClick={() => void restore(project)}
                    >
                      {busy === project.id ? "Bringing back…" : "Bring back"}
                    </button>
                  ) : (
                    <span className="archived-count">
                      A Producer can bring it back
                    </span>
                  )}
                  {onMenuToggle && onMenuAction && (
                    <ProjectReleaseMenu
                      project={project}
                      closureEnabled
                      open={menuId === project.id}
                      onToggle={(next) => onMenuToggle(project.id, next)}
                      onAction={(action, trigger) => {
                        if (!working.current)
                          onMenuAction(project, action, trigger);
                      }}
                    />
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
