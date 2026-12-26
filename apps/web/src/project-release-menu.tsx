import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { HomeProject } from "./lifted/vera-home-values.ts";
import {
  releaseMenuActions,
  type ReleaseMenuAction,
} from "./project-release.ts";
import { desktopBridge } from "./api-client.ts";
import "./project-release.css";

const labels: Record<ReleaseMenuAction, string> = {
  mark: "Mark as released",
  "open-video": "Open on YouTube",
  "change-video": "Change video…",
  "add-video": "Add YouTube video…",
  undo: "Undo release",
  archive: "Archive project…",
  delete: "Delete project…",
};
export function ProjectReleaseMenu({
  project,
  open,
  onToggle,
  onAction,
  closureEnabled = false,
}: {
  project: HomeProject;
  open: boolean;
  onToggle(open: boolean): void;
  onAction(action: ReleaseMenuAction, trigger: HTMLButtonElement): void;
  closureEnabled?: boolean;
}) {
  const trigger = useRef<HTMLButtonElement>(null),
    menu = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ top: 0, left: 0 });
  const [error, setError] = useState(false);
  const actions = releaseMenuActions(
    project.currentUserRole,
    project.release,
    project.state === "archived",
  ).filter((a) => closureEnabled || (a !== "archive" && a !== "delete"));
  const role = project.currentUserRole;
  const close = (restore = true) => {
    onToggle(false);
    if (restore) trigger.current?.focus();
  };
  useLayoutEffect(() => {
    if (!open || !trigger.current || !menu.current) return;
    const rect = trigger.current.getBoundingClientRect();
    const h = menu.current.offsetHeight;
    setPosition({
      top: Math.max(
        8,
        rect.bottom + h + 8 > window.innerHeight
          ? rect.top - h - 4
          : rect.bottom + 4,
      ),
      left: Math.max(8, Math.min(rect.right - 264, window.innerWidth - 272)),
    });
    menu.current.querySelector<HTMLElement>("[role=menuitem]")?.focus();
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (
        e.target instanceof window.Node &&
        !menu.current?.contains(e.target) &&
        !trigger.current?.contains(e.target)
      )
        onToggle(false);
    };
    const dismiss = () => onToggle(false);
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", dismiss);
    window.addEventListener("scroll", dismiss);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("scroll", dismiss);
    };
  }, [open, onToggle]);
  if (!actions.length) return null;
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="release-row-trigger"
        data-release-menu-trigger={project.id}
        aria-label={"Actions for " + project.name}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => onToggle(!open)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            onToggle(true);
          }
        }}
      >
        ⋯
      </button>
      {open &&
        createPortal(
          <div
            ref={menu}
            role="menu"
            aria-label={"Actions for " + project.name}
            className="release-row-menu"
            style={position}
            onKeyDown={(e) => {
              const items = [
                ...menu.current!.querySelectorAll<HTMLElement>(
                  "[role=menuitem]",
                ),
              ];
              const i = items.indexOf(document.activeElement as HTMLElement);
              if (e.key === "Escape") {
                e.preventDefault();
                close();
              } else if (e.key === "Tab") {
                close();
              } else if (
                ["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)
              ) {
                e.preventDefault();
                items[
                  e.key === "Home"
                    ? 0
                    : e.key === "End"
                      ? items.length - 1
                      : (i + (e.key === "ArrowDown" ? 1 : -1) + items.length) %
                        items.length
                ]?.focus();
              }
            }}
          >
            {project.release?.video && (
              <div className="release-menu-title">
                {project.release.video.title}
              </div>
            )}
            {actions.map((action) =>
              action === "open-video" && project.release?.video ? (
                <a
                  key={action}
                  role="menuitem"
                  tabIndex={-1}
                  href={
                    "https://www.youtube.com/watch?v=" +
                    project.release.video.videoId
                  }
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={(e) => {
                    const bridge = desktopBridge();
                    if (bridge) {
                      e.preventDefault();
                      void bridge
                        .openYouTubeVideo(e.currentTarget.href)
                        .catch(() => setError(true));
                    }
                    close();
                  }}
                >
                  {labels[action]}
                </a>
              ) : (
                <button
                  key={action}
                  role="menuitem"
                  tabIndex={-1}
                  type="button"
                  data-closure-open={
                    action === "archive" || action === "delete"
                      ? action
                      : undefined
                  }
                  className={action === "delete" ? "release-danger" : undefined}
                  onClick={() => {
                    const el = trigger.current;
                    if (el) {
                      close();
                      onAction(action, el);
                    }
                  }}
                >
                  {labels[action]}
                </button>
              ),
            )}
            {role === "administrator" && !project.state && (
              <div className="release-menu-note">
                {project.ownerDisplayName
                  ? "Only the owner, " +
                    project.ownerDisplayName +
                    ", can delete this project."
                  : "Only the owner can delete this project."}
              </div>
            )}
            {role !== "administrator" && role !== "owner" && (
              <div className="release-menu-note">
                You're a {role[0]!.toUpperCase() + role.slice(1)} on this
                project. Only its Producers can change or archive it.
              </div>
            )}
          </div>,
          document.body,
        )}
      {error && <span role="status">Could not open YouTube.</span>}
    </>
  );
}
