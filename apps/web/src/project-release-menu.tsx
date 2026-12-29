/** The ⋯ menu that ends a row of the projects list (#980, approved r7). */
import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { desktopBridge } from "./api-client.ts";
import { moveMenuFocus } from "./dialog-focus.ts";
import { css } from "./lifted/lift-runtime.generated.tsx";
import type { HomeProject } from "./lifted/vera-home-values.ts";
import {
  administratorOwnerNote,
  releaseMenuActions,
  type ReleaseMenuAction,
} from "./project-release.ts";

const labels: Record<ReleaseMenuAction, string> = {
  mark: "Mark as released",
  "open-video": "Open on YouTube",
  "change-video": "Change video…",
  "add-video": "Add YouTube video…",
  undo: "Undo release",
  archive: "Archive project…",
  delete: "Delete project…",
};
const roles = {
  editor: "an Editor",
  researcher: "a Researcher",
  viewer: "a Viewer",
};
const WIDTH = 264;
const GAP = 4;
const itemStyle = (action: ReleaseMenuAction) =>
  css(
    "display:block;box-sizing:border-box;width:100%;margin:0;padding:8px;border:0;border-radius:6px;text-align:left;text-decoration:none;cursor:pointer;font:600 13px/1.3 Inter,sans-serif;color:" +
      (action === "delete" ? "#f0b9b9" : "#f2efe8"),
  );
const rule = (
  <hr
    style={css("width:100%;margin:4px 0;border:0;border-top:1px solid #262b33")}
  />
);
const note = (text: ReactNode) => (
  <>
    {rule}
    <p
      role="presentation"
      style={css(
        "margin:0;padding:7px 10px 6px;font:400 11.5px/1.4 Inter,sans-serif;color:#9aa1ab;overflow-wrap:anywhere",
      )}
    >
      {text}
    </p>
  </>
);

export function ProjectReleaseMenu({
  project,
  open,
  onToggle,
  onAction,
}: {
  project: HomeProject;
  open: boolean;
  onToggle(open: boolean): void;
  onAction(action: ReleaseMenuAction, trigger: HTMLButtonElement): void;
}) {
  const trigger = useRef<HTMLButtonElement>(null),
    menu = useRef<HTMLDivElement>(null);
  const triggerAtOpen = useRef<DOMRect>(undefined);
  const [position, setPosition] = useState({ top: 0, left: 0 });
  const [error, setError] = useState(false);
  const role = project.currentUserRole;
  const archived = project.state === "archived";
  const video = project.release?.video;
  const actions = releaseMenuActions(role, project.release, archived);
  const ownerNote = administratorOwnerNote(project);
  // The parent makes a new function for every render.
  const toggle = useRef(onToggle);
  toggle.current = onToggle;
  const close = () => {
    onToggle(false);
    trigger.current?.focus();
  };
  useLayoutEffect(() => {
    if (!open || !trigger.current || !menu.current) return;
    const rect = trigger.current.getBoundingClientRect();
    triggerAtOpen.current = rect;
    const height = menu.current.offsetHeight;
    setPosition({
      top: Math.max(
        8,
        rect.bottom + GAP + height + 8 > window.innerHeight
          ? rect.top - GAP - height
          : rect.bottom + GAP,
      ),
      left: Math.max(
        8,
        Math.min(rect.right - WIDTH, window.innerWidth - WIDTH - 8),
      ),
    });
    menu.current.querySelector<HTMLElement>("[role=menuitem]")?.focus();
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const dismiss = () => toggle.current(false);
    const outside = (event: PointerEvent) => {
      if (
        event.target instanceof window.Node &&
        !menu.current?.contains(event.target) &&
        !trigger.current?.contains(event.target)
      )
        dismiss();
    };
    // Focus can scroll the trigger into view before opening, with the scroll
    // event arriving afterward. Dismiss only if the trigger has since moved.
    const scrolled = (event: Event) => {
      if (
        event.target instanceof window.Node &&
        menu.current?.contains(event.target)
      )
        return;
      const atOpen = triggerAtOpen.current;
      const current = trigger.current?.getBoundingClientRect();
      if (
        !atOpen ||
        !current ||
        current.top !== atOpen.top ||
        current.left !== atOpen.left
      )
        dismiss();
    };
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", dismiss);
    window.addEventListener("scroll", scrolled, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("scroll", scrolled, true);
    };
  }, [open]);
  if (!actions.length) return null;
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="release-row-trigger"
        data-release-menu-trigger={project.id}
        aria-label={"More for " + project.name}
        title="More"
        aria-haspopup="menu"
        aria-expanded={open}
        style={css(
          "position:relative;z-index:2;box-sizing:border-box;width:28px;height:28px;margin:0;padding:0;display:grid;place-items:center;flex:0 0 auto;border-radius:6px;cursor:pointer",
        )}
        onClick={() => {
          setError(false);
          onToggle(!open);
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            onToggle(true);
          }
        }}
      >
        <svg
          aria-hidden="true"
          width="14"
          height="4"
          viewBox="0 0 14 4"
          fill="currentColor"
        >
          <circle cx="2" cy="2" r="1.6" />
          <circle cx="7" cy="2" r="1.6" />
          <circle cx="12" cy="2" r="1.6" />
        </svg>
      </button>
      {open &&
        createPortal(
          <div
            ref={menu}
            role="menu"
            aria-label={project.name}
            className="release-row-menu"
            style={{
              ...css(
                "position:fixed;z-index:90;box-sizing:border-box;max-height:calc(100vh - 16px);overflow:auto;display:grid;gap:2px;padding:6px;border:1px solid #2a2f38;border-radius:8px;background:#171a20;color:#f2efe8;box-shadow:0 18px 44px rgb(0 0 0 / 55%)",
              ),
              width: WIDTH,
              ...position,
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                close();
              } else if (event.key === "Tab") close();
              else moveMenuFocus(menu.current!, event);
            }}
          >
            {video && (
              <div
                role="presentation"
                style={css("display:grid;gap:5px;padding:7px 8px 8px")}
              >
                <small
                  style={css(
                    "font:400 11.5px/1.4 Inter,sans-serif;color:#9aa1ab",
                  )}
                >
                  On YouTube
                </small>
                <span
                  data-release-title="1"
                  style={css(
                    "font:600 12.5px/1.35 Inter,sans-serif;overflow-wrap:anywhere",
                  )}
                >
                  {video.title}
                </span>
              </div>
            )}
            {actions.map((action) => (
              <Fragment key={action}>
                {(action === "archive" ||
                  (action === "delete" && archived && video)) &&
                  rule}
                {action === "open-video" && video ? (
                  <a
                    role="menuitem"
                    tabIndex={-1}
                    className="release-item"
                    style={itemStyle(action)}
                    href={"https://www.youtube.com/watch?v=" + video.videoId}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={(event) => {
                      const bridge = desktopBridge();
                      if (bridge) {
                        event.preventDefault();
                        void bridge
                          .openYouTubeVideo(event.currentTarget.href)
                          .catch(() => setError(true));
                      }
                      close();
                    }}
                  >
                    {labels[action]}
                  </a>
                ) : (
                  <button
                    role="menuitem"
                    tabIndex={-1}
                    type="button"
                    className="release-item"
                    style={itemStyle(action)}
                    data-closure-open={
                      action === "archive" || action === "delete"
                        ? action
                        : undefined
                    }
                    onClick={() => {
                      const opener = trigger.current;
                      if (!opener) return;
                      close();
                      onAction(action, opener);
                    }}
                  >
                    {labels[action]}
                  </button>
                )}
              </Fragment>
            ))}
            {ownerNote && note(ownerNote)}
            {!ownerNote &&
              role === "administrator" &&
              !archived &&
              note(
                project.ownerDisplayName
                  ? `Only the owner, ${project.ownerDisplayName}, can delete this project.`
                  : "Only the owner can delete this project.",
              )}
            {role !== "administrator" &&
              role !== "owner" &&
              note(
                `You’re ${roles[role]} on this project. Only its Producers can change or archive it.`,
              )}
          </div>,
          document.body,
        )}
      {error && (
        <span
          role="alert"
          style={css(
            "position:absolute;right:0;top:100%;z-index:2;white-space:nowrap;font:500 11.5px/1.4 Inter,sans-serif;color:#f6d4d4",
          )}
        >
          Couldn’t open YouTube.
        </span>
      )}
    </>
  );
}
