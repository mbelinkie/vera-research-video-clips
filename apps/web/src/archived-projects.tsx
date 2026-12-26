/**
 * Under the project list (#286): the Archived link, and the line that says why
 * someone is back here. The list the link opens is archived-list.tsx. The
 * styles, archived-projects.css, are in the page's one stylesheet
 * (project-settings-entry.tsx).
 */
import {
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentProps,
  type ComponentType,
} from "react";
import type { ArchivedList } from "./archived-list.tsx";
import { projectAddress } from "./project-address.ts";
import { readArchived, type ProjectLeft } from "./project-closure.ts";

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

type ListProps = ComponentProps<typeof ArchivedList>;
let loaded: ComponentType<ListProps> | undefined;

/** The Archived link. The list's code loads when the link is first pressed. */
export function ArchivedProjects({
  request,
  onRestored,
  ...actions
}: Pick<
  ListProps,
  | "request"
  | "onRestored"
  | "revision"
  | "menuId"
  | "onMenuToggle"
  | "onMenuAction"
>) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [List, setList] = useState(() => loaded);
  const [failed, setFailed] = useState(false);
  // Pressing the link again after a failure asks for the code again.
  useEffect(() => {
    if (!open || List) return;
    let current = true;
    setFailed(false);
    void import("./archived-list.tsx").then(
      ({ ArchivedList }) => {
        loaded = ArchivedList;
        if (current) setList(() => ArchivedList);
      },
      () => current && setFailed(true),
    );
    return () => {
      current = false;
    };
  }, [open, List]);

  return (
    <section className="archived-projects" aria-label="Archived">
      <button
        type="button"
        className="archived-link"
        data-archived-link="1"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
      >
        Archived
      </button>
      {List ? (
        // Closed, it stays mounted: it knows which restores are unconfirmed.
        <List
          id={id}
          open={open}
          address={projectAddress}
          request={request}
          onRestored={onRestored}
          {...actions}
        />
      ) : (
        open && (
          <div id={id} className="archived-body">
            {failed ? (
              <p role="alert" className="archived-failed">
                Archived projects didn’t load. Reload the page, then open them
                again.
              </p>
            ) : (
              <p role="status" className="archived-note">
                Loading archived projects…
              </p>
            )}
          </div>
        )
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
