/**
 * "Archive this project?" and "Delete this project?" (#286), worded by the
 * Producer on December 23, 2026. They open over Project settings, which keeps
 * the keyboard: it sends Escape here and keeps Tab inside `[data-closure]`.
 */
import { useEffect, useId, useRef, useState } from "react";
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
    title: "Archive this project?",
    body: "It leaves everyone’s project list. You can restore it at any time.",
    confirm: "Archive",
    busy: "Archiving…",
    not: "It wasn’t archived.",
    refused: "Only Producers can archive a project.",
  },
  delete: {
    title: "Delete this project?",
    body: "Everyone loses access, including you. This can’t be undone.",
    confirm: "Delete project",
    busy: "Deleting…",
    not: "It wasn’t deleted.",
    refused: "Only the owner can delete a project.",
  },
} as const;

const closed = "You no longer have access to this project.";
const mayDo = (kind: ClosureKind, { role }: ProjectNow) =>
  role === "owner" || (kind === "archive" && role === "administrator");

export function ProjectClosureDialog({
  kind,
  projectId,
  ask,
  onBusy,
  onCancel,
  onDone,
}: {
  kind: ClosureKind;
  projectId: string;
  ask: ProjectAsk;
  /** While true the request is on its way, so nothing may close the dialog. */
  onBusy(busy: boolean): void;
  onCancel(): void;
  onDone(left: ProjectLeft): void;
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
      const next = await readProjectNow(ask, projectId);
      if (!mounted.current) return;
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
    // Settings mounts one dialog for one project and one decision.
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
    onBusy(true);
    setProblem(undefined);
    request.current ??= { key: crypto.randomUUID(), version: now.version };
    const { key, version } = request.current;
    const { status } = await changeProjectState(
      ask,
      projectId,
      kind,
      version,
      key,
    );
    working.current = false;
    if (!mounted.current) return;
    onBusy(false);
    if (status === "done") {
      onDone({
        kind: kind === "archive" ? "archived" : "deleted",
        name: now.name,
      });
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
      setProblem(`${words.not} ${words.refused}`);
      return;
    }
    setProblem(
      `${words.not} The project was in use or had just changed. Check it and try again.`,
    );
    await read(`${words.not} The project couldn’t be read again.`);
  }

  return (
    <div className="ps-scrim">
      <div
        ref={root}
        className="ps-dialog ps-closure"
        data-closure={kind}
        role="dialog"
        aria-modal="true"
        aria-labelledby={id + "title"}
        aria-describedby={id + "body"}
        aria-busy={busy || undefined}
        tabIndex={-1}
      >
        <h2 id={id + "title"} className="ps-closure-title">
          {words.title}
        </h2>
        <p id={id + "body"} className="ps-closure-body">
          {words.body}
        </p>
        {kind === "delete" && (
          <label className="ps-field">
            <span className="ps-label">
              Type the project’s name to delete it:{" "}
              <strong className="ps-closure-name">{now?.name}</strong>
            </span>
            <input
              className="ps-text"
              type="text"
              data-closure-name="1"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              readOnly={busy}
              value={typed}
              onInput={(event) => setTyped(event.currentTarget.value)}
            />
          </label>
        )}
        {problem && (
          <div role="alert" className="ps-failed">
            <span>{problem}</span>
          </div>
        )}
        <div className="ps-actions ps-closure-actions">
          <button
            type="button"
            className="ps-btn ps-btn-tall"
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
            className={
              "ps-btn ps-btn-tall " +
              (kind === "delete" ? "ps-btn-danger" : "ps-btn-gold")
            }
            data-closure-confirm="1"
            disabled={!ready || busy}
            onClick={() => void confirm()}
          >
            {busy ? words.busy : words.confirm}
          </button>
        </div>
      </div>
    </div>
  );
}
