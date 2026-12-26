/** "Mark as released", "Change video" and "Add YouTube video" (#980, approved
 * r7). Loaded when first opened (project-row-dialogs.ts). */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ProjectSummary } from "@research-video/contracts";
import { looksLikeReleaseLink } from "@research-video/providers";
import { wrapDialogTab } from "./dialog-focus.ts";
import { css } from "./lifted/lift-runtime.generated.tsx";
import type { ProjectAsk } from "./project-closure.ts";
import {
  dayMarked,
  dayPublished,
  findReleaseVideo,
  releaseProblem,
  type ReleaseSelection,
} from "./project-release.ts";

/** The buttons of this design's windows: 34 px, beside the panel's own 28. */
export const windowButton = "height:34px;padding:0 14px;font-size:12.5px";
const LABEL = "font:600 12px/1.3 Inter,sans-serif;color:#c3c8d0";
const SMALL = "font:400 12px/1.4 Inter,sans-serif;color:#9aa1ab";

type Search =
  | { state: "idle" }
  | { state: "busy" }
  | { state: "found"; videos: ReleaseSelection[] }
  | { state: "none"; query: string }
  | { state: "link" }
  | { state: "limit" }
  | { state: "down" };

const W = 270,
  H = 56,
  EDGE = 6;
/** Bulbs clockwise around the button's edge, evenly along each side. */
const BULBS = [
  ...Array.from({ length: 20 }, (_, i) => [
    EDGE + ((W - 2 * EDGE - 2) * i) / 20,
    EDGE,
  ]),
  ...Array.from({ length: 4 }, (_, i) => [
    W - EDGE - 2,
    EDGE + ((H - 2 * EDGE - 2) * i) / 4,
  ]),
  ...Array.from({ length: 20 }, (_, i) => [
    W - EDGE - 2 - ((W - 2 * EDGE - 2) * i) / 20,
    H - EDGE - 2,
  ]),
  ...Array.from({ length: 4 }, (_, i) => [
    EDGE,
    H - EDGE - 2 - ((H - 2 * EDGE - 2) * i) / 4,
  ]),
] as [number, number][];

const length = (ms: number) => {
  const seconds = Math.round(ms / 1000);
  const two = (value: number) => String(value).padStart(2, "0");
  const minutes = Math.floor(seconds / 60);
  return minutes < 60
    ? `${minutes}:${two(seconds % 60)}`
    : `${Math.floor(minutes / 60)}:${two(minutes % 60)}:${two(seconds % 60)}`;
};

function VideoFacts({ video }: { video: ReleaseSelection }) {
  return (
    <>
      <span
        aria-hidden="true"
        style={css(
          "position:relative;width:96px;height:54px;border-radius:3px;overflow:hidden;background:#262b33",
        )}
      >
        <img
          alt=""
          src={`https://i.ytimg.com/vi/${video.videoId}/mqdefault.jpg`}
          referrerPolicy="no-referrer"
          style={css("display:block;width:100%;height:100%;object-fit:cover")}
          onError={(event) => {
            event.currentTarget.style.visibility = "hidden";
          }}
        />
        {video.durationMs !== undefined && (
          <span
            style={css(
              "position:absolute;right:3px;bottom:3px;padding:2px 4px;border-radius:3px;background:rgb(0 0 0 / 80%);color:#fff;font:500 10px/1 ui-monospace,Menlo,monospace",
            )}
          >
            {length(video.durationMs)}
          </span>
        )}
      </span>
      <span style={css("min-width:0;display:grid")}>
        <span
          style={css(
            "font:600 13px/1.35 Inter,sans-serif;color:#f2efe8;overflow-wrap:anywhere",
          )}
        >
          {video.title}
        </span>
        {[video.creator, `Published ${dayPublished(video.publishedAt)}`].map(
          (line) =>
            line && (
              <span
                key={line}
                style={css(
                  "font:400 11.5px/1.45 Inter,sans-serif;color:#9aa1ab;overflow-wrap:anywhere",
                )}
              >
                {line}
              </span>
            ),
        )}
      </span>
    </>
  );
}
const ROW =
  "box-sizing:border-box;width:100%;min-width:0;display:grid;grid-template-columns:96px minmax(0,1fr) auto;gap:10px;align-items:center;padding:6px;border-radius:8px;text-align:left;";

function Message({
  bad = false,
  children,
  action,
  onAction,
}: {
  bad?: boolean;
  children: ReactNode;
  action?: string;
  onAction?(): void;
}) {
  return (
    <div
      role={bad ? "alert" : "status"}
      style={css(
        "display:flex;align-items:center;gap:10px;padding:8px 10px;border:1px solid " +
          (bad
            ? "#7a6334;background:#262117;color:#f0d39b"
            : "#2f353e;background:#1c2028;color:#d9dce2") +
          ";border-radius:6px;font:400 12.5px/1.45 Inter,sans-serif",
      )}
    >
      <span style={css("flex:1;min-width:0;overflow-wrap:anywhere")}>
        {children}
      </span>
      {action && (
        <button type="button" className="ps-btn" onClick={onAction}>
          {action}
        </button>
      )}
    </div>
  );
}

export function ProjectReleaseDialog({
  project,
  request,
  onSave,
  onClose,
}: {
  project: ProjectSummary;
  request: ProjectAsk;
  onSave(videoId: string | null): Promise<void>;
  onClose(): void;
}) {
  const mark = !project.release;
  const initial = project.release?.video;
  const [selection, setSelection] = useState<ReleaseSelection | null>(
    initial ?? null,
  );
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState<Search>({ state: "idle" });
  const [problem, setProblem] = useState("");
  const [budget, setBudget] = useState<number>();
  const [saving, setSaving] = useState(false);
  const [success, setSuccess] = useState(false);
  const [calm] = useState(
    () =>
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false,
  );
  const [opened] = useState(() => new Date().toISOString());
  const root = useRef<HTMLDivElement>(null),
    input = useRef<HTMLInputElement>(null),
    cancel = useRef<HTMLButtonElement>(null),
    // Any newer search, choice or save makes an older answer worthless.
    generation = useRef(0),
    alive = useRef(true),
    pending = useRef(false),
    timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    alive.current = true;
    (input.current ?? cancel.current)?.focus();
    return () => {
      alive.current = false;
      generation.current++;
      clearTimeout(timer.current);
    };
  }, []);
  // What was pressed may be gone: keep the keyboard in the window.
  useEffect(() => {
    if (!root.current?.contains(document.activeElement))
      (input.current ?? cancel.current)?.focus();
  }, [selection, search]);
  useEffect(() => {
    const keys = (event: KeyboardEvent) => {
      if (!root.current) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (!pending.current) onClose();
      } else wrapDialogTab(root.current, event);
    };
    document.addEventListener("keydown", keys, true);
    return () => document.removeEventListener("keydown", keys, true);
  }, [onClose]);

  function choose(video: ReleaseSelection | null) {
    if (pending.current) return;
    generation.current++;
    setSelection(video);
    setSearch({ state: "idle" });
    setQuery("");
    setProblem("");
  }
  async function find() {
    const wanted = query.trim();
    if (pending.current || search.state === "busy") return;
    if (!wanted) {
      setSearch({ state: "idle" });
      return;
    }
    const mine = ++generation.current;
    setSearch({ state: "busy" });
    try {
      const found = await findReleaseVideo(request, project.id, wanted);
      if (mine !== generation.current) return;
      if (found.budget) setBudget(found.budget.remaining);
      setSearch(
        found.failed
          ? { state: found.failed }
          : found.videos.length
            ? { state: "found", videos: found.videos }
            : { state: "none", query: wanted },
      );
    } catch (error) {
      if (mine !== generation.current) return;
      const refused =
        error instanceof Error && "status" in error && error.status === 400;
      setSearch({
        state: refused && looksLikeReleaseLink(wanted) ? "link" : "down",
      });
    }
  }
  async function save() {
    if (pending.current || !changed) return;
    pending.current = true;
    generation.current++;
    setSaving(true);
    setProblem("");
    setSearch((now) => (now.state === "busy" ? { state: "idle" } : now));
    try {
      await onSave(selection?.videoId ?? null);
      if (!alive.current) return;
      if (!mark) {
        onClose();
        return;
      }
      setSuccess(true);
      timer.current = setTimeout(onClose, 1000);
    } catch (error) {
      if (!alive.current) return;
      setProblem(releaseProblem(error));
      setSaving(false);
      pending.current = false;
    }
  }
  const changed =
    mark || (initial?.videoId ?? null) !== (selection?.videoId ?? null);
  const removed = !mark && initial && !selection;

  return createPortal(
    <div className="ps-scrim">
      <div
        ref={root}
        role="dialog"
        aria-modal="true"
        aria-labelledby="release-dialog-heading"
        aria-busy={saving || undefined}
        className="ps-dialog release-dialog"
        style={css(
          "width:min(560px,100%);height:auto;max-height:100%;overflow:auto;grid-template-rows:none;gap:12px;padding:14px 16px 16px",
        )}
      >
        <div>
          <h2
            id="release-dialog-heading"
            style={css("margin:0;font:700 14px/1.3 Inter,sans-serif")}
          >
            {mark
              ? "Mark as released"
              : initial
                ? "Change video"
                : "Add YouTube video"}
          </h2>
          <p style={css(`margin:3px 0 0;${SMALL};overflow-wrap:anywhere`)}>
            {project.name}
          </p>
        </div>
        {selection && (
          <div data-release-selected="1">
            <span style={css(LABEL)}>The video on YouTube</span>
            <div
              style={css(
                ROW +
                  "margin-top:5px;border:1px solid #c49b50;background:#1c2028",
              )}
            >
              <VideoFacts video={selection} />
              <button
                type="button"
                className="ps-btn"
                aria-disabled={saving || undefined}
                onClick={() => choose(null)}
              >
                Remove
              </button>
            </div>
          </div>
        )}
        {removed && (
          <Message>Video removed. Its comments stop when you save.</Message>
        )}
        {!(selection && mark) && (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void find();
            }}
          >
            <div
              style={css(
                "display:flex;align-items:center;justify-content:space-between;gap:8px",
              )}
            >
              <label htmlFor="release-search" style={css(LABEL)}>
                {selection
                  ? "Find a different video"
                  : "Find the video on YouTube"}
                {mark && (
                  <span style={css("font-weight:400;color:#9aa1ab")}>
                    {" "}
                    (optional)
                  </span>
                )}
              </label>
              <a
                href="https://www.youtube.com/"
                target="_blank"
                rel="noopener noreferrer"
                style={css(
                  "display:block;padding:3px 5px;border-radius:4px;background:#fff",
                )}
              >
                <img
                  src={import.meta.env.BASE_URL + "youtube-logo.svg"}
                  alt="YouTube"
                  style={css("display:block;height:20px;width:auto")}
                />
              </a>
            </div>
            <div style={css("display:flex;gap:8px;margin-top:5px")}>
              <input
                ref={input}
                id="release-search"
                className="ps-text"
                type="text"
                autoComplete="off"
                placeholder="Search YouTube"
                value={query}
                readOnly={saving}
                style={css("flex:1;height:34px;padding:0 10px;font-size:13px")}
                onChange={(event) => {
                  generation.current++;
                  setQuery(event.currentTarget.value);
                  setSearch({ state: "idle" });
                }}
              />
              <button
                className="ps-btn"
                aria-disabled={saving || search.state === "busy" || undefined}
                style={css(windowButton)}
              >
                Search
              </button>
            </div>
          </form>
        )}
        {search.state === "busy" && <Message>Searching YouTube…</Message>}
        {search.state === "none" && (
          <Message
            action="Clear search"
            onAction={() => {
              setQuery("");
              setSearch({ state: "idle" });
              input.current?.focus();
            }}
          >
            No videos found for “{search.query}”.
          </Message>
        )}
        {search.state === "link" && (
          <Message bad>
            That link isn’t a YouTube video. Search by title, or paste a YouTube
            link.
          </Message>
        )}
        {search.state === "limit" && (
          <Message bad>
            VERA has used today’s YouTube searches. A pasted YouTube link still
            works{mark && ", or mark the project released without a video"}.
          </Message>
        )}
        {search.state === "down" && (
          <Message bad action="Try again" onAction={() => void find()}>
            Couldn’t reach YouTube.{" "}
            {mark
              ? "You can still mark the project released, and add the video later."
              : "Nothing has changed."}
          </Message>
        )}
        {search.state === "found" && (
          <div
            role="group"
            aria-label="Videos found"
            style={css(
              "display:grid;gap:4px;max-height:280px;overflow:auto;margin:-2px;padding:2px",
            )}
          >
            {search.videos.map((video) => (
              <button
                key={video.videoId}
                type="button"
                className="release-item"
                style={css(
                  ROW + "margin:0;border:1px solid transparent;cursor:pointer",
                )}
                onClick={() => choose(video)}
              >
                <VideoFacts video={video} />
              </button>
            ))}
          </div>
        )}
        {(budget !== undefined || search.state === "found") && (
          <p style={css(`margin:0;${SMALL};font-size:11.5px`)}>
            {budget !== undefined && (
              <span data-release-budget="1">
                {budget} searches left today for all of VERA
              </span>
            )}
            {(
              [
                ["YouTube Terms", "https://www.youtube.com/t/terms"],
                ["Google Privacy", "https://policies.google.com/privacy"],
              ] as const
            ).map(([label, href], index) => (
              <span key={href}>
                {(index > 0 || budget !== undefined) && " · "}
                <a
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={css("color:inherit;text-decoration:underline")}
                >
                  {label}
                </a>
              </span>
            ))}
          </p>
        )}
        <div
          data-release-date="1"
          style={css(
            "display:flex;flex-wrap:wrap;gap:6px;align-items:baseline;padding-top:10px;border-top:1px solid #262b33;font:400 12.5px/1.4 Inter,sans-serif;color:#9aa1ab",
          )}
        >
          <span>Release date</span>
          <span style={css("font-weight:600;color:#f2efe8")}>
            {selection
              ? dayPublished(selection.publishedAt)
              : dayMarked(project.release?.markedAt ?? opened)}
          </span>
          <span>
            {selection
              ? "from YouTube"
              : mark
                ? "today"
                : "the day it was marked released"}
          </span>
        </div>
        {problem && (
          <div role="alert" className="ps-failed">
            <span>{problem}</span>
          </div>
        )}
        <div
          style={css(
            mark
              ? "display:flex;align-items:flex-end;justify-content:center;gap:14px;min-height:74px;padding-bottom:6px"
              : "display:flex;justify-content:flex-end;gap:8px",
          )}
        >
          {mark && (
            <button
              type="button"
              aria-label="Released!"
              aria-disabled={saving || undefined}
              className={
                "release-theater" + (success ? " release-success" : "")
              }
              style={css(
                `position:relative;box-sizing:border-box;flex:0 1 auto;width:${W}px;height:${H}px;margin:0;padding:0;border:1px solid #5d5036;border-radius:8px;background:#17120a;color:#17120a;font:800 23px/1 Inter,sans-serif;letter-spacing:.05em;cursor:pointer`,
              )}
              onClick={() => void save()}
            >
              <span
                aria-hidden="true"
                style={css(
                  "position:absolute;inset:12px;border-radius:4px;background:#c49b50",
                )}
              />
              {BULBS.map(([left, top], index) => (
                <i
                  key={index}
                  aria-hidden="true"
                  className="release-bulb"
                  style={{
                    ...css(
                      "position:absolute;width:6px;height:6px;margin:-3px;border-radius:999px",
                    ),
                    left,
                    top,
                    animationDelay: success
                      ? "0s"
                      : `${-(0.96 - (index % 4) * 0.24)}s`,
                  }}
                />
              ))}
              <span aria-hidden="true" style={css("position:relative")}>
                {success && calm ? "✓ RELEASED!" : "RELEASED!"}
              </span>
            </button>
          )}
          <button
            ref={cancel}
            type="button"
            className="ps-btn"
            aria-disabled={saving || undefined}
            style={css(windowButton + (mark ? ";margin-bottom:11px" : ""))}
            onClick={() => {
              if (!pending.current) onClose();
            }}
          >
            Cancel
          </button>
          {!mark && (
            <button
              type="button"
              className={"ps-btn" + (changed ? " ps-btn-gold" : "")}
              disabled={!changed}
              aria-disabled={saving || undefined}
              style={css(windowButton)}
              onClick={() => void save()}
            >
              {saving ? "Saving…" : "Save"}
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
