/**
 * Under the project list (#286): the Archived link, the archived projects with
 * their Restore buttons, and the line that says why someone is back here. Rows
 * and buttons are the project list's own. The styles, archived-projects.css,
 * are in the page's one stylesheet (project-settings-entry.tsx).
 */
import { useEffect, useId, useRef, useState } from "react";
import {
  ProjectSummarySchema,
  type ProjectRole,
  type ProjectSummary,
} from "@research-video/contracts";
import { projectAddress } from "./project-address.ts";
import { changeProjectState, type ProjectLeft } from "./project-closure.ts";

const ROLE: Record<ProjectRole, string> = {
  owner: "Producer",
  administrator: "Producer",
  editor: "Editor",
  researcher: "Researcher",
  viewer: "Viewer",
};

const readArchived = async (
  request: (path: string) => Promise<unknown>,
): Promise<ProjectSummary[]> =>
  ProjectSummarySchema.array()
    .parse(await request("/api/projects?state=archived"))
    .filter((project) => project.state === "archived");

/**
 * Whether someone with an empty project list has archived projects, which
 * changes what the empty list says. Undefined while it is not known yet; a
 * failed read counts as none. `list` is read again whenever it changes.
 */
export function useHasArchived(
  request: (path: string) => Promise<unknown>,
  empty: boolean,
  list: unknown,
): boolean | undefined {
  const [answer, setAnswer] = useState<boolean>();
  const latest = useRef(request);
  latest.current = request;
  useEffect(() => {
    if (!empty) {
      setAnswer(undefined);
      return;
    }
    let current = true;
    void readArchived(latest.current).then(
      (archived) => current && setAnswer(archived.length > 0),
      () => current && setAnswer((known) => known ?? false),
    );
    return () => {
      current = false;
    };
  }, [empty, list]);
  return empty ? answer : undefined;
}

export function ArchivedProjects({
  request,
  onRestored,
}: {
  request(path: string, init?: RequestInit): Promise<unknown>;
  /** Reads the project list again. */
  onRestored(): Promise<void>;
}) {
  const id = useId();
  const root = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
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
  function toggle() {
    setMessage(undefined);
    if (open) {
      reading.current++;
      setOpen(false);
      return;
    }
    setProjects(undefined);
    setFailed(false);
    setOpen(true);
    void read();
  }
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
      await Promise.all([read(), onRestored()]);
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
    const id = pressed.current;
    pressed.current = undefined;
    const focus = document.activeElement;
    if (
      id &&
      message &&
      (!focus || focus === document.body || root.current?.contains(focus))
    )
      (
        root.current?.querySelector<HTMLElement>(`[data-restore="${id}"]`) ??
        root.current?.querySelector<HTMLElement>("[data-archived-link]")
      )?.focus();
  }, [message]);

  return (
    <section ref={root} className="archived-projects" aria-label="Archived">
      <button
        type="button"
        className="archived-link"
        data-archived-link="1"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={toggle}
      >
        Archived
      </button>
      {open && (
        <div id={id} className="archived-body">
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
                <span role="columnheader">Restore</span>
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
                        href={projectAddress(project.id)}
                      >
                        Open
                      </a>{" "}
                      {producer ? (
                        <button
                          type="button"
                          className="archived-button"
                          data-restore={project.id}
                          aria-label={`Restore ${project.name}`}
                          aria-disabled={busy !== undefined || undefined}
                          onClick={() => void restore(project)}
                        >
                          {busy === project.id ? "Restoring…" : "Restore"}
                        </button>
                      ) : (
                        <span className="archived-count">
                          A Producer can restore it
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/** Says why the project that was open, or was asked for, is not. */
export function ProjectLeftNotice({
  left,
  onDismiss,
}: {
  left: ProjectLeft;
  onDismiss(): void;
}) {
  const root = useRef<HTMLDivElement>(null);
  // The page that had the keyboard is gone. Never take it from anything else.
  useEffect(() => {
    if (!document.activeElement || document.activeElement === document.body)
      root.current?.focus();
  }, [left]);
  const [title, body] =
    left.kind === "archived"
      ? [
          `“${left.name}” is archived.`,
          "It has left everyone’s project list. Under Archived, at the bottom of this page, you can still read it and any Producer can restore it.",
        ]
      : left.kind === "deleted"
        ? [`“${left.name}” was deleted.`, "Nobody can open it any more."]
        : [
            `You can’t open “${left.name}” any more.`,
            "It was deleted, or you were removed from it.",
          ];
  return (
    <div
      ref={root}
      className="project-left"
      role="status"
      tabIndex={-1}
      data-project-left={left.kind}
    >
      <div className="project-left-text">
        <span className="project-left-title">{title}</span>{" "}
        <span className="project-left-body">
          {body}
          {left.interrupted && " Anything you hadn’t saved there wasn’t kept."}
        </span>
      </div>
      <button type="button" className="archived-button" onClick={onDismiss}>
        Dismiss
      </button>
    </div>
  );
}
