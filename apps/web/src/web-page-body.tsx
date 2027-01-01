/**
 * The web page source's body (RS-DF-15, #258): Capture Frame r13's article
 * column and rail (web-page-body.generated.tsx) on the page's real clean text
 * and logged quotes. Selecting text is the browser's own selection, read back
 * through each run's offset and widened to whole words; the arrow keys move a
 * word caret and Shift with arrows selects, as the design's `textKey` does.
 */
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type ReactElement,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { ResearchImage } from "./research-catalog.tsx";
import { limitArticleImageRequests } from "./article-image-requests.ts";
import { projectPath, type ResearchRequest } from "./research-library-data.ts";
import type { LibrarySource } from "@research-video/contracts";

import { LiftedWebPageBody } from "./lifted/web-page-body.generated.tsx";
import { LiftedWebPageFailedHead } from "./lifted/web-page-failed-head.generated.tsx";
import { useWhyControls, WhyStatus } from "./video-source-head.tsx";
import type { SourceReasonHead } from "./source-reason.ts";
import { webPageFailedHeadValues } from "./lifted/web-page-failed-values.ts";
import {
  initialArticle,
  snapToWords,
  webPageBodyValues,
  type ArticleState,
  type ArticleWords,
} from "./lifted/web-page-body-values.ts";
import type { WebPageQuote } from "./lifted/web-page-article-values.ts";
import {
  caretAfter,
  shiftSelection,
  wordAt,
} from "./lifted/video-transcript-values.ts";

/** The clean text offset of a DOM point inside the article's runs. */
function runOffset(root: Element, node: Node, offset: number) {
  if (node.nodeType === Node.TEXT_NODE) {
    const run = node.parentElement?.closest<HTMLElement>("[data-c]");
    return run && root.contains(run)
      ? Number(run.dataset.c) + offset
      : undefined;
  }
  const element = node as Element;
  const after = element.childNodes[offset];
  const run =
    after instanceof Element
      ? (after.closest<HTMLElement>("[data-c]") ??
        after.querySelector<HTMLElement>("[data-c]"))
      : undefined;
  if (run && root.contains(run)) return Number(run.dataset.c);
  const before = element.childNodes[offset - 1];
  const runs =
    before instanceof Element
      ? before.matches("[data-c]")
        ? [before as HTMLElement]
        : [...before.querySelectorAll<HTMLElement>("[data-c]")]
      : [];
  const last = runs[runs.length - 1];
  return last && root.contains(last)
    ? Number(last.dataset.c) + (last.textContent?.length ?? 0)
    : undefined;
}

/** The DOM point at clean text offset `c`, inside the run that holds it. */
function runPoint(root: Element, c: number): [Node, number] | undefined {
  let run: HTMLElement | undefined;
  for (const each of root.querySelectorAll<HTMLElement>("[data-c]"))
    if (Number(each.dataset.c) <= c) run = each;
  const node =
    run && document.createTreeWalker(run, NodeFilter.SHOW_TEXT).nextNode();
  if (!run || !node) return undefined;
  return [node, Math.min(c - Number(run.dataset.c), node.textContent!.length)];
}

/** Show `span` of the clean text as the browser's selection. */
function selectSpan(root: Element, span: { start: number; end: number }) {
  const start = runPoint(root, span.start);
  const end = runPoint(root, span.end);
  if (start && end) window.getSelection()?.setBaseAndExtent(...start, ...end);
}

/** The clean text offset under a point, if it is in the article's runs. */
function pointOffset(root: Element, x: number, y: number) {
  const range = document.caretRangeFromPoint?.(x, y);
  if (range) return runOffset(root, range.startContainer, range.startOffset);
  // Firefox has only caretPositionFromPoint.
  const position = (
    document as Document & {
      caretPositionFromPoint?(
        x: number,
        y: number,
      ): { offsetNode: Node; offset: number } | null;
    }
  ).caretPositionFromPoint?.(x, y);
  return position
    ? runOffset(root, position.offsetNode, position.offset)
    : undefined;
}

/** The browser's selection inside the article, as whole words, if any. */
export function readWordSelection(root: Element, words: ArticleWords) {
  const selection = window.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return undefined;
  const range = selection.getRangeAt(0);
  const start = runOffset(root, range.startContainer, range.startOffset);
  const end = runOffset(root, range.endContainer, range.endOffset);
  if (start === undefined || end === undefined) return undefined;
  return snapToWords(words, start, end);
}

export function WebPageBody({
  request,
  textRoot,
  revealWord,
  hidden = false,
  keyboardSelection,
  draft,
  onSelectWords,
  onClear,
  onClearSelection,
  onReleaseKeys,
  onOpenQuote,
  onEditQuotedPerson,
  tools,
  ...data
}: {
  request: ResearchRequest;
  source: LibrarySource;
  hidden?: boolean;
  text: string;
  words: ArticleWords;
  quotes: readonly WebPageQuote[];
  keywords: readonly string[];
  userId?: string | undefined;
  memberName(id: string): string;
  compact: boolean;
  quotesError?: string | undefined;
  canEditQuotedPerson?: boolean | undefined;
  textRoot: RefObject<HTMLDivElement | null>;
  revealWord?: { intentId: string; word: number } | undefined;
  /** A selection made with the keyboard, which the runs draw. */
  keyboardSelection?: { start: number; end: number } | undefined;
  /** The selection waiting to be logged, however it was made. */
  draft?: { start: number; end: number } | undefined;
  onSelectWords(range: [number, number], fromKeys: boolean): void;
  onClear(): void;
  /** A plain click dismisses only the selection, not the quote metadata. */
  onClearSelection(): void;
  /** The keyboard's selection becomes an ordinary one (the form stays). */
  onReleaseKeys(): void;
  onOpenQuote(quote: WebPageQuote): void;
  onEditQuotedPerson?: ((quote: WebPageQuote) => void) | undefined;
  tools: ReactNode;
}) {
  const articleImageRequest = useMemo(
    () => limitArticleImageRequests(request),
    [request],
  );
  const [s, setS] = useState<ArticleState>(initialArticle);
  const [said, setSaid] = useState("");
  // While the button is down the body's markup stays as it was: a redraw
  // would replace the text nodes holding the browser's selection.
  const pressing = useRef(false);
  const pressCleanup = useRef<(() => void) | undefined>(undefined);
  const clearSelection = useRef(onClearSelection);
  useLayoutEffect(() => {
    // The release can outlive a render (including a permission change).
    clearSelection.current = onClearSelection;
  }, [onClearSelection]);
  // A frozen body must not act on a previous render's source or write grant.
  // Once thawed, the new card supplies its own exact quote to the live editor.
  const personScope = { onEditQuotedPerson, canEdit: data.canEditQuotedPerson };
  const livePersonScope = useRef(personScope);
  useLayoutEffect(() => {
    livePersonScope.current = personScope;
  });
  const shown = useRef<ReactElement>(null);
  const [released, setReleased] = useState(0);
  const scRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const anchor = useRef<number | undefined>(undefined);
  const timers = useRef<number[]>([]);
  const patch = (next: Partial<ArticleState>) =>
    setS((current) => ({ ...current, ...next }));
  const say = (message: string) => {
    setSaid("");
    window.setTimeout(() => setSaid(message), 20);
  };
  useEffect(() => {
    if (!draft) anchor.current = undefined;
  }, [draft]);
  // After a press the body redraws once; show the drafted words (whole
  // words) as the browser's selection again.
  useLayoutEffect(() => {
    const element = textRoot.current;
    if (!hidden && released && element && draft && !keyboardSelection)
      selectSpan(element, draft);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [released]);
  useLayoutEffect(() => {
    if (hidden) pressCleanup.current?.();
  }, [hidden]);
  useEffect(
    () => () => {
      pressCleanup.current?.();
      timers.current.forEach((timer) => window.clearTimeout(timer));
    },
    [],
  );

  // The design's scrollTo (Capture Frame r13 line 276).
  const scrollTo = (i: number) => {
    const sc = scRef.current;
    const c = data.words.WC[i];
    if (!sc || c === undefined) return;
    let el: HTMLElement | null = null;
    sc.querySelectorAll<HTMLElement>("[data-c]").forEach((run) => {
      if (Number(run.dataset.c) <= c) el = run;
    });
    if (!el) return;
    let top = 0;
    for (let n: HTMLElement | null = el; n && n !== sc;)
      [top, n] = [top + n.offsetTop, n.offsetParent as HTMLElement | null];
    sc.scrollTop = Math.max(0, top - 110);
  };
  const revealedKeyword = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (
      hidden ||
      !revealWord ||
      revealedKeyword.current === revealWord.intentId ||
      !scRef.current
    )
      return;
    const c = data.words.WC[revealWord.word];
    if (c === undefined) return;
    const point = runPoint(scRef.current, c);
    const run = point?.[0].parentElement?.closest<HTMLElement>("[data-c]");
    if (!run) return;
    // The hosted shell may scroll an outer pane as well as the article.
    scrollTo(revealWord.word);
    run.scrollIntoView({ block: "nearest", inline: "nearest" });
    revealedKeyword.current = revealWord.intentId;
  });
  const jump = (
    [a, b]: [number, number],
    next: Partial<ArticleState>,
    message: string,
  ) => {
    patch(next);
    scrollTo(a);
    // The design's flash (line 280): amber, then fading out.
    timers.current.forEach((timer) => window.clearTimeout(timer));
    patch({ flash: { a, b, ph: 1 } });
    timers.current = [
      window.setTimeout(() => patch({ flash: { a, b, ph: 2 } }), 650),
      window.setTimeout(() => patch({ flash: null }), 1900),
    ];
    say(message);
  };

  const values = webPageBodyValues(
    { ...data, selection: keyboardSelection },
    s,
    {
      textRef: textRoot,
      scRef,
      listRef,
      tools,
      setQ: (event) => patch({ q: event.target.value, mi: 0 }),
      searchKey: (event) => {
        if (event.key === "Escape") patch({ q: "", mi: 0 });
      },
      // The browser selects. As the design's textDown (Capture Frame r13
      // lines 259–267), a press puts the caret on its word and a drag leaves
      // the anchor and caret at its ends, so Shift with the arrows goes on
      // from there. Both are read before the runs can redraw.
      textDown: (event) => {
        const element = textRoot.current;
        if (event.button !== 0 || !element) return;
        const c = pointOffset(element, event.clientX, event.clientY);
        const pressed =
          c === undefined
            ? undefined
            : wordAt(data.words.WC, data.words.W, c).i;
        // The words drawn for a keyboard selection give way to the browser's
        // own; the form and what is typed in it stay.
        pressCleanup.current?.();
        pressing.current = true;
        if (keyboardSelection) onReleaseKeys();
        if (pressed !== undefined) {
          anchor.current = undefined;
          patch({ caret: pressed });
        }
        const { clientX: x, clientY: y } = event;
        const singleClick =
          event.detail === 1 &&
          !event.shiftKey &&
          !event.altKey &&
          !event.ctrlKey &&
          !event.metaKey;
        let moved = false;
        const move = (point: MouseEvent) => {
          // Capture Frame r13 distinguishes a drag at four CSS pixels.
          moved ||=
            Math.abs(point.clientX - x) + Math.abs(point.clientY - y) >= 4;
        };
        const cleanup = () => {
          window.removeEventListener("mousemove", move);
          window.removeEventListener("mouseup", up);
          pressCleanup.current = undefined;
          pressing.current = false;
        };
        const up = (release: MouseEvent) => {
          if (release.button !== 0) return;
          move(release);
          cleanup();
          const range = readWordSelection(element, data.words);
          if (range) {
            // The anchor is where the press was, as in the design.
            const backwards = pressed !== undefined && pressed >= range[1];
            anchor.current = backwards ? range[1] : range[0];
            patch({ caret: backwards ? range[0] : range[1] });
          } else if (
            singleClick &&
            !moved &&
            !release.shiftKey &&
            !release.altKey &&
            !release.ctrlKey &&
            !release.metaKey &&
            pressed !== undefined &&
            release.target instanceof Node &&
            element.contains(release.target) &&
            pointOffset(element, release.clientX, release.clientY) !== undefined
          ) {
            anchor.current = undefined;
            clearSelection.current();
          }
          // Thaw the body after resolving the gesture, so a dismissed draft
          // cannot be restored by the release layout effect.
          setReleased((n) => n + 1);
        };
        pressCleanup.current = cleanup;
        window.addEventListener("mousemove", move);
        window.addEventListener("mouseup", up);
      },
      textKey: (event: KeyboardEvent<HTMLDivElement>) => {
        const count = data.words.W.length;
        if (event.key === "Escape") {
          event.preventDefault();
          anchor.current = undefined;
          window.getSelection()?.removeAllRanges();
          onClear();
          return;
        }
        const shifted = event.shiftKey
          ? shiftSelection(event.key, s.caret, anchor.current, count)
          : undefined;
        const caret = shifted?.caret ?? caretAfter(event.key, s.caret, count);
        if (caret === undefined) return;
        event.preventDefault();
        if (shifted) {
          // The keyboard's selection replaces the browser's, which the runs
          // would otherwise move as they redraw.
          window.getSelection()?.removeAllRanges();
          anchor.current = shifted.anchor;
          onSelectWords([shifted.anchor, caret], true);
        } else anchor.current = undefined;
        patch({ caret });
        say(data.words.W[caret]!.t);
      },
      textFocus: () => patch({ tf: true }),
      textBlur: () => patch({ tf: false }),
      toggleImgs: () => patch({ showImgs: !s.showImgs }),
      articleImage: (image, index) => (
        <span className="article-image-content">
          <ResearchImage
            request={articleImageRequest}
            path={`${projectPath(data.source.projectId)}/sources/${data.source.id}/article-images/${data.source.version}/${index}`}
            alt={image.caption || "Article image"}
          />
          {image.caption}
        </span>
      ),
      jump,
      openQuote: (quote, range) => {
        onOpenQuote(quote);
        if (range) jump(range, {}, "Quote shown in the text");
      },
      ...(onEditQuotedPerson && {
        editQuotedPerson: (quote: WebPageQuote) => {
          if (livePersonScope.current === personScope && personScope.canEdit)
            personScope.onEditQuotedPerson?.(quote);
        },
      }),
      toggle: (id) => patch({ open: { ...s.open, [id]: !s.open[id] } }),
    },
  );

  if (!pressing.current || !shown.current)
    shown.current = <LiftedWebPageBody {...values} />;
  const body = shown.current;
  return (
    <div className="web-page-body-frame">
      {body}
      <p role="status" className="visually-hidden">
        {said}
      </p>
      {s.showImgs && !values.blocks.some((block) => block.isFig) && (
        <p role="status">No article images were saved.</p>
      )}
    </div>
  );
}

/** r14's head for a web page without clean text (RS-DF-15). */
export function WebPageFailedHead({
  title,
  kind,
  onBack,
  head,
}: {
  title: string;
  kind: string;
  onBack(): void;
  head: SourceReasonHead;
}) {
  const { controller, state } = head;
  const root = useWhyControls(head);
  const reason = state.confirmed?.reason;
  const disabled =
    !controller.canWrite || state.busy || !state.confirmed || state.needsReload;
  const popover = state.open ? (
    <div
      data-f="whypop"
      role="dialog"
      aria-label="Why this source is here"
      style={{
        position: "absolute",
        top: 34,
        left: 0,
        zIndex: 30,
        width: 360,
        maxWidth: "calc(100vw - 40px)",
        boxSizing: "border-box",
        display: "grid",
        gap: 9,
        padding: "12px 14px",
        border: "1px solid #2f3540",
        borderRadius: 8,
        background: "#171a20",
        boxShadow: "0 12px 28px rgb(0 0 0 / 40%)",
      }}
    >
      <strong
        style={{ color: "#e0c58e", fontSize: 10, textTransform: "uppercase" }}
      >
        Why this?
      </strong>
      {!state.editing && reason && (
        <>
          <p style={{ margin: 0 }}>{reason.text}</p>
          <span>
            Last edited by {reason.updatedByName} ·{" "}
            {new Intl.DateTimeFormat("en-GB", {
              day: "numeric",
              month: "short",
            }).format(new Date(reason.updatedAt))}
          </span>
          <button
            type="button"
            data-f="whyedit"
            disabled={disabled}
            onClick={controller.edit}
          >
            Edit
          </button>
        </>
      )}
      {state.editing && (
        <>
          <textarea
            data-f="whytext"
            rows={4}
            aria-label="Why this source is here, optional, shared with the project"
            value={state.draft}
            readOnly={!controller.canWrite || state.busy}
            onChange={(event) => controller.change(event.target.value)}
          />
          <span aria-live="polite">
            {state.over
              ? "200-character limit. The extra text wasn’t added."
              : `${state.draft.length} / 200`}
          </span>
          <div className="action-row">
            <button
              type="button"
              data-f="whysave"
              disabled={disabled}
              onClick={() => void controller.save()}
            >
              Save
            </button>
            <button
              type="button"
              disabled={state.busy}
              onClick={controller.cancel}
            >
              Cancel
            </button>
          </div>
          <span>Shared with the project. Leave empty to remove.</span>
        </>
      )}
      <WhyStatus head={head} />
    </div>
  ) : null;
  return (
    <div ref={root} className="video-source-frame">
      <LiftedWebPageFailedHead
        {...webPageFailedHeadValues(title, kind, onBack, {
          reason,
          open: state.open,
          readOnly: !controller.canWrite,
          needsReload: state.needsReload,
          toggle: controller.toggle,
          popover,
        })}
      />
    </div>
  );
}
