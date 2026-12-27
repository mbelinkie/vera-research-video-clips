/**
 * The archived projects under the project list (#286), as approved in r7 (#980):
 * the row opens the project, then Bring back and its ⋯ menu. Its code loads
 * when the Archived link is first pressed (archived-projects.tsx).
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ProjectSummary } from "@research-video/contracts";
import { ProjectReleaseMenu } from "./project-release-menu.tsx";
import {
  dayMarked,
  releaseDate,
  type ReleaseMenuAction,
} from "./project-release.ts";
import { css } from "./lifted/lift-runtime.generated.tsx";
import { changeProjectState, readArchived } from "./project-closure.ts";

/** One line, cut short rather than wrapped. */
const LINE =
  "min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";

export function ArchivedList({
  id,
  open,
  address,
  request,
  onRestored,
  onCount,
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
  /** How many there are, or undefined when that is not known. */
  onCount?(count: number | undefined): void;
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
      onCount?.(listed.length);
    } catch {
      if (reading.current !== own) return;
      setFailed(true);
      setProjects(undefined);
      onCount?.(undefined);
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
              ? `VERA didn’t confirm this. “${project.name}” may or may not be back. Try again to find out.`
              : again
                ? `“${project.name}” wasn’t brought back. ${
                    status === "busy"
                      ? "The project is in use. Try again."
                      : "You made many changes in a short time. Try again in a few minutes."
                  }`
                : status === "gone"
                  ? `“${project.name}” can’t be brought back. It was deleted, or you were removed from it.`
                  : status === "refused"
                    ? `“${project.name}” wasn’t brought back. Only Producers can bring a project back.`
                    : `“${project.name}” had just changed, so nothing was brought back here. Both lists are up to date now.`,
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
          role="list"
          aria-label="Archived projects"
          style={css(
            "display:grid;width:100%;border:1px solid #262b33;border-radius:8px",
          )}
        >
          {projects.map((project, index) => (
            <div
              key={project.id}
              role="listitem"
              className="archived-row"
              data-archived={project.id}
              style={css(
                "position:relative;display:flex;align-items:center;gap:14px;padding:11px 14px" +
                  (index ? ";border-top:1px solid #262b33" : ""),
              )}
            >
              <a
                data-archived-open={project.id}
                aria-label={`Open ${project.name}, read only`}
                href={address(project.id)}
                style={css(
                  "position:absolute;inset:0;z-index:1;outline-offset:-2px",
                )}
              />
              <div style={css("flex:1;min-width:0;display:grid;gap:3px")}>
                <span
                  title={project.name}
                  style={css(
                    LINE + "font:600 13.5px/1.3 Inter,sans-serif;color:#f2efe8",
                  )}
                >
                  {project.name}
                </span>
                {project.release && (
                  <span
                    data-release-label="1"
                    style={css(
                      "display:inline-flex;align-items:center;gap:6px;font:600 12px/1.35 Inter,sans-serif;color:#9ed6b4;white-space:nowrap",
                    )}
                  >
                    <span aria-hidden="true">✓</span>Released{" "}
                    {releaseDate(project.release)}
                  </span>
                )}
                <span
                  style={css(
                    LINE + "font:400 11.5px/1.3 Inter,sans-serif;color:#8d949e",
                  )}
                >
                  {project.archivedByDisplayName && project.archivedAt
                    ? `Archived by ${project.archivedByDisplayName} on ${dayMarked(project.archivedAt)}`
                    : "Archived"}
                  {" · Read only"}
                </span>
              </div>
              {(project.currentUserRole === "owner" ||
                project.currentUserRole === "administrator") && (
                <button
                  type="button"
                  className="archived-button"
                  data-restore={project.id}
                  aria-label={`Bring back ${project.name}`}
                  aria-disabled={busy !== undefined || undefined}
                  style={css("position:relative;z-index:2;flex:0 0 auto")}
                  onClick={() => void restore(project)}
                >
                  {busy === project.id ? "Bringing back…" : "Bring back"}
                </button>
              )}
              <ProjectReleaseMenu
                project={project}
                open={menuId === project.id}
                onToggle={(next) => onMenuToggle?.(project.id, next)}
                onAction={(action, trigger) => {
                  if (!working.current)
                    onMenuAction?.(project, action, trigger);
                }}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
