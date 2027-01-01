import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { wrapDialogTab } from "./dialog-focus.ts";
import { css } from "./lifted/lift-runtime.generated.tsx";
import { windowButton } from "./project-release-dialog.tsx";
import {
  accessDenied,
  changeProjectState,
  readProjectNow,
  type ProjectAsk,
  type ProjectLeft,
  type ProjectNow,
} from "./project-closure.ts";

export type ClosureKind = "archive" | "delete";

const WORDS = {
  archive: {
    body: "Everyone keeps read access, and nobody can change it until a Producer brings it back. It moves to Archived, below your projects.",
    confirm: "Archive",
    busy: "Archiving…",
    not: "It wasn’t archived.",
    refused: "Only Producers can archive a project.",
  },
  delete: {
    body: "Deleting is permanent. It closes the project for everyone and can’t be undone.",
    confirm: "Delete permanently",
    busy: "Deleting…",
    not: "It wasn’t deleted.",
    refused: "Only the owner can delete a project.",
  },
} as const;

const closed = "You no longer have access to this project.";
const mayDo = (kind: ClosureKind, { role }: ProjectNow) =>
  role === "owner" || (kind === "archive" && role === "administrator");

function Consequences({ title, items }: { title: string; items: string[] }) {
  return (
    <div>
      <h3
        style={css(
          "margin:0;font:700 11px/1.2 Inter,sans-serif;letter-spacing:.05em;text-transform:uppercase;color:#c3c8d0",
        )}
      >
        {title}
      </h3>
      <ul
        style={css(
          "margin:6px 0 0;padding-left:16px;display:grid;gap:3px;font:400 12.5px/1.45 Inter,sans-serif;color:#f2efe8",
        )}
      >
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </div>
  );
}

export function ProjectClosureDialog({
  kind,
  projectId,
  ask,
  projectName,
  hasVideo,
  onCancel,
  onDone,
}: {
  kind: ClosureKind;
  projectId: string;
  ask: ProjectAsk;
  projectName: string;
  hasVideo: boolean;
  onCancel(): void;
  onDone(left: ProjectLeft, version?: number): void;
}) {
  const words = WORDS[kind];
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState<ProjectNow>();
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const working = useRef(false);
  const mounted = useRef(true);
  const unclear = useRef(false);
  // One key per decision: an unclear answer is asked for again with the same
  // one, which can never do it twice.
  const request = useRef<{ key: string; version: number } | undefined>(
    undefined,
  );

  async function read(failure: string) {
    try {
      const next = await readProjectNow(
        ask,
        projectId,
        undefined,
        kind === "delete",
      );
      if (!mounted.current) return;
      // What was typed meanwhile stays: only the exact name counts anyway.
      setNow(next);
      if (!mayDo(kind, next)) setProblem(words.refused);
      else if (kind === "archive" && next.state === "archived")
        setProblem("This project is already archived.");
    } catch (error) {
      if (!mounted.current) return;
      setNow(undefined);
      setProblem(accessDenied(error) ? closed : failure);
    }
  }
  useEffect(() => {
    mounted.current = true;
    root.current
      ?.querySelector<HTMLElement>("[data-closure-name], [data-closure-cancel]")
      ?.focus();
    void read("This project couldn’t be read. Cancel and try again.");
    return () => {
      mounted.current = false;
    };
    // Home mounts one dialog for one project and one decision.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const ready =
    now !== undefined &&
    mayDo(kind, now) &&
    (kind === "delete" ? typed === now.name : now.state === "active");

  async function confirm() {
    if (!ready || working.current) return;
    working.current = true;
    setBusy(true);
    setProblem(undefined);
    request.current ??= { key: crypto.randomUUID(), version: now.version };
    const { key, version } = request.current;
    const result = await changeProjectState(ask, projectId, kind, version, key);
    const { status } = result;
    working.current = false;
    if (!mounted.current) return;
    if (status === "done") {
      working.current = true;
      onDone(
        {
          kind: kind === "archive" ? "archived" : "deleted",
          name: now.name,
        },
        result.version,
      );
      return;
    }
    setBusy(false);
    // The confirming button had the keyboard and was off meanwhile.
    root.current?.querySelector<HTMLElement>("[data-closure-cancel]")?.focus();
    if (status === "busy" && !unclear.current) {
      setProblem(`${words.not} The project is in use. Try again.`);
      return;
    }
    if (status === "limited" && !unclear.current) {
      setProblem(
        `${words.not} You made many changes in a short time. Try again in a few minutes.`,
      );
      return;
    }
    if (status === "unknown" || status === "busy" || status === "limited") {
      unclear.current = true;
      setProblem(
        `VERA didn’t confirm this. The project may or may not be ${kind}d. Try again to find out.`,
      );
      return;
    }
    request.current = undefined;
    unclear.current = false;
    if (status === "gone") {
      setNow(undefined);
      setProblem(closed);
      return;
    }
    if (status === "refused") {
      setNow(undefined);
      setProblem(`${words.not} ${words.refused}`);
      return;
    }
    setProblem(
      `${words.not} The project was in use or had just changed. Check it and try again.`,
    );
    setNow(undefined);
    setTyped("");
    await read(`${words.not} The project couldn’t be read again.`);
  }

  useEffect(() => {
    const keys = (event: KeyboardEvent) => {
      if (!root.current) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (!working.current) onCancel();
      } else wrapDialogTab(root.current, event);
    };
    document.addEventListener("keydown", keys, true);
    return () => document.removeEventListener("keydown", keys, true);
  }, [onCancel]);

  return createPortal(
    <div className="ps-scrim">
      <div
        ref={root}
        className="ps-dialog"
        style={css(
          `width:min(${kind === "delete" ? 560 : 460}px,100%);height:auto;max-height:100%;overflow:auto;grid-template-rows:none;gap:12px;padding:14px 16px 16px`,
        )}
        data-closure={kind}
        role="dialog"
        aria-modal="true"
        aria-labelledby={id + "title"}
        aria-describedby={id + "body"}
        aria-busy={busy || undefined}
        tabIndex={-1}
      >
        <h2
          id={id + "title"}
          style={css(
            "margin:0;font:700 14px/1.3 Inter,sans-serif;overflow-wrap:anywhere",
          )}
        >
          {kind === "archive" ? "Archive “" : "Delete “"}
          {/* Every space shows, because the name has to be typed exactly. */}
          <span
            data-closure-target="1"
            style={css("white-space:pre-wrap;user-select:text")}
          >
            {now?.name ?? projectName}
          </span>
          {kind === "archive" ? "”?" : "” permanently?"}
        </h2>
        <p
          id={id + "body"}
          style={css(
            "margin:0;font:400 13px/1.5 Inter,sans-serif;color:#d9dce2",
          )}
        >
          {words.body}
        </p>
        {kind === "delete" && (
          <div
            style={css(
              "display:grid;grid-template-columns:1fr 1fr;gap:16px;padding:11px 12px;border:1px solid #2f353e;border-radius:8px;background:#12151a",
            )}
          >
            <Consequences
              title="Deleted for everyone"
              items={[
                "The script, its comments and Stash",
                "Everything logged in the Library: clips, quotes, stills and audio",
                "Project settings, keywords and members",
                "Build history in VERA",
                ...(hasVideo
                  ? ["YouTube comments popping up from its video"]
                  : []),
              ]}
            />
            <Consequences
              title="Stays"
              items={[
                "Timelines already built in DaVinci Resolve",
                "MP4s already rendered, and uploads in Drive",
                "Research that other projects imported from this one",
                ...(hasVideo ? ["The video on YouTube"] : []),
              ]}
            />
          </div>
        )}
        {kind === "delete" && now?.ownerName && (
          <p className="ps-about">
            This project belongs to {now.ownerName}. You are deleting it as
            Administrator.
          </p>
        )}
        {kind === "delete" && (
          <label className="ps-field">
            <span className="ps-label">Type the project name to confirm</span>
            <input
              className="ps-text"
              type="text"
              data-closure-name="1"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              readOnly={busy || unclear.current}
              value={typed}
              style={css("height:34px;padding:0 10px;font-size:13px")}
              onInput={(event) => setTyped(event.currentTarget.value)}
            />
          </label>
        )}
        {problem && (
          <div role="alert" className="ps-failed">
            <span>{problem}</span>
          </div>
        )}
        <div style={css("display:flex;justify-content:flex-end;gap:8px")}>
          <button
            type="button"
            className="ps-btn"
            style={css(windowButton)}
            data-closure-cancel="1"
            aria-disabled={busy || undefined}
            onClick={() => {
              if (!working.current) onCancel();
            }}
          >
            Cancel
          </button>
          <button
            type="button"
            className={"ps-btn" + (kind === "delete" ? "" : " ps-btn-gold")}
            style={css(
              windowButton +
                (kind === "delete"
                  ? ready && !busy
                    ? ";border-color:#c98a8a;background:#2a1a1c;color:#f6d4d4"
                    : ";border-color:#4a3a3d;color:#9aa1ab"
                  : ""),
            )}
            data-closure-confirm="1"
            disabled={!ready || busy}
            onClick={() => void confirm()}
          >
            {busy ? words.busy : words.confirm}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
