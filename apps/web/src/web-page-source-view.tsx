import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  type ReactNode,
} from "react";

import type { ResearchRequest } from "./research-library-data.ts";

export type ReaderScope = {
  request: ResearchRequest;
  projectId: string;
  sourceId: string;
  userId: string | undefined;
};

/** Retain a hidden reader only within the same authorized source/session. */
export function sameReaderScope(
  previous: ReaderScope | undefined,
  next: ReaderScope,
): boolean {
  return (
    !!previous &&
    previous.request === next.request &&
    previous.projectId === next.projectId &&
    previous.sourceId === next.sourceId &&
    previous.userId === next.userId
  );
}

export type SourceReadingView = "text" | "picture";

export function readingViewOf(
  view: SourceReadingView | "details",
): SourceReadingView {
  return view === "picture" ? "picture" : "text";
}

/** What Page picture is showing: the page with its words, the page to draw on,
 * one of the Chrome extension's view-only pictures, or nothing yet. */
export type SourcePicture =
  "words" | "picture" | "passage" | "top" | "unconfirmed";

export function sourceViewNote(
  view: SourceReadingView,
  picture: SourcePicture,
): string {
  if (view === "text")
    return "Clean article text. Quotes are logged here. Highlights are drawn on the page picture.";
  if (picture === "words")
    return "The page as captured. Select words to log quotes, or use Text to read the clean article.";
  if (picture === "picture")
    return "The page as captured. Highlights are drawn here; quotes can be logged in Text.";
  if (picture === "passage")
    return "The quoted passage as captured, for viewing only. Quotes can be logged in Text.";
  if (picture === "top")
    return "The top of the page as captured, for viewing only. Quotes can be logged in Text.";
  return "View the saved page as captured when a picture is available. Quotes can be logged in Text.";
}

/** The shared r5 strip is outside both reading panes. Keep the details form
 * mounted after opening so closing it does not discard an unsaved citation. */
export function WebPageSourceView({
  view,
  picture,
  onView,
  detailsOpen,
  onDetails,
  details,
  comments,
}: {
  view: SourceReadingView;
  picture: SourcePicture;
  onView(view: SourceReadingView): void;
  detailsOpen: boolean;
  onDetails(open: boolean): void;
  details: ReactNode;
  comments?: ReactNode;
}) {
  const panelId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (detailsOpen) closeButton.current?.focus({ preventScroll: true });
  }, [detailsOpen]);

  // The panel ends inside the workspace, which clips what is below it: a
  // banner above or a short window leaves less room than the window suggests.
  useLayoutEffect(() => {
    const element = panel.current;
    const strip = element?.parentElement;
    const frame = strip?.parentElement;
    if (!detailsOpen || !element || !strip || !frame) return;
    const fit = () => {
      const room =
        frame.getBoundingClientRect().bottom -
        strip.getBoundingClientRect().bottom;
      element.style.setProperty("--details-room", `${Math.max(0, room)}px`);
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(frame);
    observer.observe(strip);
    return () => observer.disconnect();
  }, [detailsOpen]);

  function close() {
    onDetails(false);
    trigger.current?.focus({ preventScroll: true });
  }

  useEffect(() => {
    if (!detailsOpen) return;
    // Saving the citation switches off the button that has focus, so the next
    // key goes to the page instead of the panel.
    const escape = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        event.target === document.body
      ) {
        event.preventDefault();
        onDetails(false);
        trigger.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [detailsOpen, onDetails]);

  return (
    <div className="web-page-source-view">
      <div className="web-page-source-strip">
        <span className="web-page-source-label">Source view</span>
        <div role="group" aria-label="Source view">
          <button
            type="button"
            aria-pressed={view === "text"}
            onClick={() => onView("text")}
          >
            Text
          </button>
          <button
            type="button"
            aria-pressed={view === "picture"}
            onClick={() => onView("picture")}
          >
            Page picture
          </button>
        </div>
        <span className="web-page-source-note">
          {sourceViewNote(view, picture)}
        </span>
        <div className="web-page-source-actions">
          <button
            type="button"
            ref={trigger}
            aria-expanded={detailsOpen}
            aria-controls={panelId}
            onClick={() => (detailsOpen ? close() : onDetails(true))}
          >
            Source details
          </button>
          {comments}
        </div>
      </div>
      <section
        id={panelId}
        ref={panel}
        hidden={!detailsOpen}
        className="web-page-source-details"
        role="dialog"
        aria-label="Source details"
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            close();
          }
        }}
      >
        <div className="web-page-source-details-head">
          <strong>Source details · same in Text and Page picture</strong>
          <button
            type="button"
            ref={closeButton}
            aria-label="Close source details"
            onClick={close}
          >
            Close
          </button>
        </div>
        {details}
      </section>
    </div>
  );
}
