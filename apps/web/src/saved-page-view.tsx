/**
 * A saved web page as people see it (#865): its picture in strips, with every
 * word in place and invisible on top. Selection works from the words' boxes
 * (saved-page-selection.ts), so it is right across a join, in columns and in
 * any script. The words are real text, so a screen reader, the browser's own
 * selection and Find reach them.
 */
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import type { SavedPage, SavedPageWordRange } from "@research-video/contracts";
import {
  canRevealSavedPage,
  type SavedPageRevealTarget,
} from "./saved-page-reveal.ts";
import { PdfHighlights } from "./pdf-highlights.tsx";
import { useResearchImage } from "./research-catalog.tsx";
import { projectPath, type ResearchRequest } from "./research-library-data.ts";
import {
  isMoveKey,
  moveWord,
  paragraphOf,
  selectedBoxes,
  selectedText,
  wordAt,
  wordMiddle,
  wordRange,
  type SavedPageIndex,
  type WordSelection,
} from "./saved-page-selection.ts";

/** One line of invisible text, and where each of its words starts in it. */
type TextLine = { text: string; starts: number[]; size: number; fit: number };

function textLines({ words, lines }: SavedPageIndex): TextLine[] {
  const pen = document.createElement("canvas").getContext("2d");
  return lines.map(({ start, end, left, right, top, bottom }) => {
    let text = "";
    const starts: number[] = [];
    for (let i = start; i <= end; i++) {
      if (i > start && words[i]!.before) text += " ";
      starts.push(text.length);
      text += words[i]!.text;
    }
    const next = words[end + 1];
    if (next?.before && next.paragraph === words[end]!.paragraph) text += " ";
    const size = (bottom - top) * 0.8;
    if (pen) pen.font = `${size}px sans-serif`;
    const width = pen?.measureText(text.trimEnd()).width;
    return { text, starts, size, fit: width ? (right - left) / width : 1 };
  });
}

/** Drawn once for a page. Zooming only scales what holds it. */
const PageText = memo(function PageText({
  page,
  lines,
}: {
  page: SavedPageIndex;
  lines: readonly TextLine[];
}) {
  const paragraphs: ReactNode[] = [];
  let at = 0;
  while (at < lines.length) {
    const { paragraph } = page.words[page.lines[at]!.start]!;
    const parts: ReactNode[] = [];
    for (; at < lines.length; at++) {
      const line = page.lines[at]!;
      if (page.words[line.start]!.paragraph !== paragraph) break;
      const { text, size, fit } = lines[at]!;
      parts.push(
        <span
          key={at}
          data-line={at}
          style={{
            left: line.left,
            top: line.top,
            height: line.bottom - line.top,
            lineHeight: `${line.bottom - line.top}px`,
            fontSize: size,
            transform: `scaleX(${fit})`,
          }}
        >
          {text}
        </span>,
      );
    }
    paragraphs.push(
      <p
        key={paragraph}
        style={{ margin: 0 }}
        dir={page.paragraphs[paragraph]!.rtl ? "rtl" : "ltr"}
      >
        {parts}
      </p>,
    );
  }
  return paragraphs;
});

type StripState = "loading" | "settled";

function Strip({
  request,
  path,
  index,
  top,
  height,
  state,
  onDone,
  onRetry,
}: {
  request: ResearchRequest;
  path: string;
  index: number;
  top: number;
  height: number;
  state: StripState | undefined;
  onDone(index: number): void;
  onRetry(index: number): void;
}) {
  const [attempt, setAttempt] = useState(0);
  const image = useResearchImage(
    request,
    state ? path : undefined,
    attempt,
    undefined,
    {
      retryBusy: true,
    },
  );
  // An exhausted 429 still owns the queue's turn. Try again restarts it.
  const settled = !!image && !image.busy;
  useEffect(() => {
    if (state === "loading" && settled) onDone(index);
  }, [state, settled, index, onDone]);
  return (
    <div
      style={{
        position: "absolute",
        insetInline: 0,
        top,
        // A strip that failed offers a button, which the words would cover.
        ...(image && !image.url
          ? { zIndex: 1, background: "#ffffff" }
          : { height }),
        color: "#16181c",
        userSelect: "none",
      }}
    >
      {image?.url ? (
        // The words say what the picture shows.
        <img
          src={image.url}
          alt=""
          draggable={false}
          style={{ height: "100%" }}
        />
      ) : image ? (
        <p role="alert">
          This part of the page couldn’t be loaded. Its words still work.{" "}
          <button
            type="button"
            onMouseDown={(event) => event.stopPropagation()}
            onClick={() => {
              if (image.busy) setAttempt((n) => n + 1);
              else onRetry(index);
            }}
          >
            Try again
          </button>
        </p>
      ) : (
        <p role="status">Loading picture…</p>
      )}
    </div>
  );
}

const sameRange = (a: SavedPageWordRange, b: SavedPageWordRange) =>
  a.start === b.start && a.end === b.end;

export function SavedPageView({
  request,
  page,
  index,
  zoom,
  selection,
  mark,
  keywordReveal,
  locked,
  focusTurn,
  hidden = false,
  revealTarget,
  onRevealConsumed,
  onSelect,
}: {
  request: ResearchRequest;
  page: SavedPage;
  index: SavedPageIndex;
  /** 1 fits the page's width. */
  zoom: number;
  selection: WordSelection | undefined;
  /** A saved quote's words, or the ones being logged. */
  mark: SavedPageWordRange | undefined;
  keywordReveal?: { intentId: string; word: number } | undefined;
  /** A quote is being logged, so its words stay as they are. */
  locked: boolean;
  /** Goes up when the page should take the keyboard back from a closed form. */
  focusTurn: number;
  hidden?: boolean;
  /** Explicit quote navigation, consumed once by the reader. */
  revealTarget: SavedPageRevealTarget | undefined;
  onRevealConsumed(target: SavedPageRevealTarget): void;
  onSelect(selection: WordSelection | undefined): void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const { width } = viewport;
  const [caret, setCaret] = useState<number>();
  const [focused, setFocused] = useState(false);
  const [said, setSaid] = useState("");
  const [stripQueue, setStripQueue] = useState(() => ({
    request,
    strips: new Map<number, StripState>(),
  }));
  // A change in session invalidates the loaded pictures and starts a fresh queue.
  if (stripQueue.request !== request)
    setStripQueue({ request, strips: new Map() });
  // Handlers run between renders, so they read and write the latest here.
  const latest = useRef(selection);
  useLayoutEffect(() => {
    latest.current = selection;
  }, [selection]);
  const goal = useRef<number | undefined>(undefined);
  const { captured } = page;

  useLayoutEffect(() => {
    const element = scroller.current!;
    const measure = () => {
      const { clientWidth: width, clientHeight: height } = element;
      setViewport((current) =>
        current.width === (width || current.width) && current.height === height
          ? current
          : // Keep the last fitted width while hidden; do not reset the zoom/place.
            { width: width || current.width, height },
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const scale = (width * zoom) / captured.width;

  // Zooming keeps the middle of the view where it was.
  const drawn = useRef(0);
  useLayoutEffect(() => {
    const element = scroller.current!;
    const by = scale / drawn.current;
    if (hidden) return;
    if (scale && drawn.current && by !== 1) {
      const { clientHeight, clientWidth } = element;
      const top = (element.scrollTop + clientHeight / 2) * by;
      const left = (element.scrollLeft + clientWidth / 2) * by;
      element.scrollTop = top - clientHeight / 2;
      element.scrollLeft = left - clientWidth / 2;
    }
    if (scale) drawn.current = scale;
  }, [scale, hidden]);

  useEffect(() => {
    if (focusTurn && !hidden) surface.current?.focus({ preventScroll: true });
  }, [focusTurn]);
  // The selection stays when focus moves to a control, so copying does too.
  useEffect(() => {
    const copy = (event: ClipboardEvent) => {
      const now = latest.current;
      const native = window.getSelection();
      const target = event.target instanceof Element ? event.target : null;
      if (
        hidden ||
        !now ||
        !surface.current?.offsetParent ||
        target?.closest("input, textarea, [contenteditable]") ||
        (native &&
          !native.isCollapsed &&
          !layer.current?.contains(native.anchorNode))
      )
        return;
      event.preventDefault();
      event.clipboardData?.setData(
        "text/plain",
        selectedText(index, wordRange(now)),
      );
    };
    document.addEventListener("copy", copy);
    return () => document.removeEventListener("copy", copy);
  }, [index, hidden]);

  const reveal = useCallback(
    (at: number, margin = 24) => {
      const element = scroller.current;
      const word = index.words[at];
      if (!element || !word || !scale) return;
      const top = word.y * scale;
      const bottom = top + word.height * scale;
      const left = word.x * scale;
      const right = left + word.width * scale;
      if (top - margin < element.scrollTop) element.scrollTop = top - margin;
      else if (bottom + margin > element.scrollTop + element.clientHeight)
        element.scrollTop = bottom + margin - element.clientHeight;
      if (left - margin < element.scrollLeft)
        element.scrollLeft = left - margin;
      else if (right + margin > element.scrollLeft + element.clientWidth)
        element.scrollLeft = right + margin - element.clientWidth;
    },
    [index, scale],
  );
  // A new mark is not navigation: refreshes can move it while someone reads.
  // The owner clears the request after a visible, measured reveal. Remember
  // handled turns here too, including repeated layout effects before that clear.
  const handled = useRef<
    Partial<Record<SavedPageRevealTarget["kind"], number>>
  >({});
  useLayoutEffect(() => {
    const element = scroller.current;
    if (
      !element ||
      !canRevealSavedPage(
        revealTarget,
        page.id,
        index.words.length,
        {
          hidden,
          scale,
          measuredWidth: width,
          width: element.clientWidth,
          height: element.clientHeight,
        },
        handled.current,
      )
    )
      return;
    reveal(revealTarget.start, element.clientHeight / 4);
    handled.current[revealTarget.kind] = revealTarget.sequence;
    onRevealConsumed(revealTarget);
  }, [
    hidden,
    revealTarget,
    page.id,
    index,
    reveal,
    scale,
    width,
    viewport.height,
    onRevealConsumed,
  ]);

  const shownKeyword = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (
      !keywordReveal ||
      !scale ||
      shownKeyword.current === keywordReveal.intentId
    )
      return;
    shownKeyword.current = keywordReveal.intentId;
    reveal(keywordReveal.word, scroller.current!.clientHeight / 4);
  }, [keywordReveal, scale, reveal]);

  const lines = useMemo(() => textLines(index), [index]);
  /** The browser's own selection follows, for its menu and screen readers. */
  const showNatively = useCallback(
    ({ anchor, focus }: WordSelection) => {
      const point = (word: number, end: boolean) => {
        const line = index.lineOf[word]!;
        const node = layer.current?.querySelector(`[data-line="${line}"]`);
        const start = lines[line]!.starts[word - index.lines[line]!.start]!;
        return [
          node?.firstChild ?? null,
          start + (end ? index.words[word]!.text.length : 0),
        ] as const;
      };
      const backwards = focus < anchor;
      const [from, a] = point(anchor, backwards);
      const [to, b] = point(focus, !backwards);
      if (from && to) window.getSelection()?.setBaseAndExtent(from, a, to, b);
    },
    [index, lines],
  );
  const select = useCallback(
    (next: WordSelection | undefined) => {
      const now = latest.current;
      if (now?.anchor === next?.anchor && now?.focus === next?.focus) return;
      latest.current = next;
      if (next) showNatively(next);
      else window.getSelection()?.removeAllRanges();
      onSelect(next);
    },
    [onSelect, showNatively],
  );

  // A selection made by touch, a screen reader or the browser's menu.
  const dragging = useRef(false);
  useEffect(() => {
    if (locked || hidden) return;
    const adopt = () => {
      const native = window.getSelection();
      const root = layer.current;
      if (!native || native.isCollapsed || !root || dragging.current) return;
      if (!root.contains(native.anchorNode) || !root.contains(native.focusNode))
        return;
      const range = native.getRangeAt(0);
      const word = (node: Node, offset: number, last: boolean) => {
        const element = node.parentElement?.closest<HTMLElement>("[data-line]");
        if (node.nodeType !== Node.TEXT_NODE || !element) {
          // The browser can end a selection between lines.
          const all = [...root.querySelectorAll("[data-line]")];
          const line = last
            ? all.findLastIndex((each) => range.comparePoint(each, 1) <= 0)
            : all.findIndex((each) => range.comparePoint(each, 0) >= 0);
          return index.lines[line]?.[last ? "end" : "start"];
        }
        const line = Number(element.dataset.line);
        const { start, end } = index.lines[line]!;
        const { starts } = lines[line]!;
        if (last) return start + starts.findLastIndex((from) => from < offset);
        const k = starts.findIndex(
          (from, i) => from + index.words[start + i]!.text.length > offset,
        );
        return k < 0 ? end + 1 : start + k;
      };
      const start = word(range.startContainer, range.startOffset, false);
      const end = word(range.endContainer, range.endOffset, true);
      if (start === undefined || end === undefined || start > end) return;
      const now = latest.current;
      if (now && sameRange(wordRange(now), { start, end })) return;
      latest.current = { anchor: start, focus: end };
      onSelect(latest.current);
    };
    document.addEventListener("selectionchange", adopt);
    return () => document.removeEventListener("selectionchange", adopt);
  }, [index, lines, locked, hidden, onSelect]);

  const pointed = (clientX: number, clientY: number) => {
    const box = surface.current!.getBoundingClientRect();
    return wordAt(
      index,
      (clientX - box.left) / scale,
      (clientY - box.top) / scale,
    );
  };
  const stopDrag = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => stopDrag.current?.(), []);
  useEffect(() => {
    if (locked || hidden) stopDrag.current?.();
  }, [locked, hidden]);

  function press(event: MouseEvent<HTMLDivElement>) {
    if (event.button !== 0 || event.ctrlKey) return;
    // The browser would select by its own idea of where the words are.
    event.preventDefault();
    surface.current?.focus({ preventScroll: true });
    if (locked) return;
    const pressed = pointed(event.clientX, event.clientY);
    if (pressed === undefined) return;
    setSaid("");
    goal.current = undefined;
    setCaret(pressed);
    if (event.detail >= 3) return select(paragraphOf(index, pressed));
    const before = latest.current;
    // As with Shift+arrows, it can start from the last click.
    const start = event.shiftKey ? (before?.anchor ?? caret) : undefined;
    const extending = start !== undefined;
    const anchor = start ?? pressed;
    let begun = extending || event.detail === 2;
    if (begun) select({ anchor, focus: pressed });
    let [x, y] = [event.clientX, event.clientY];
    const [fromX, fromY] = [x, y];
    let frame = 0;
    const follow = () => {
      frame = 0;
      const element = scroller.current;
      if (!element) return;
      const focus = pointed(x, y);
      if (focus !== undefined) select({ anchor, focus });
      // Past the edge, keep scrolling while the button is down.
      const box = element.getBoundingClientRect();
      const past = (at: number, low: number, high: number) =>
        Math.max(
          -40,
          Math.min(40, (Math.min(0, at - low) || Math.max(0, at - high)) / 3),
        );
      const down = past(
        y,
        box.top,
        Math.min(box.bottom, window.innerHeight - 4),
      );
      const across = past(x, box.left, box.right);
      if (!down && !across) return;
      const was = [element.scrollTop, element.scrollLeft];
      element.scrollBy(across, down);
      if (was[0] !== element.scrollTop || was[1] !== element.scrollLeft)
        frame = requestAnimationFrame(follow);
    };
    const move = (moved: globalThis.MouseEvent) => {
      if (!(moved.buttons & 1)) return stop();
      [x, y] = [moved.clientX, moved.clientY];
      if (!begun && Math.hypot(x - fromX, y - fromY) < 4) return;
      begun = true;
      frame ||= requestAnimationFrame(follow);
    };
    const scrolled = () => {
      if (begun) frame ||= requestAnimationFrame(follow);
    };
    const stop = (released?: globalThis.MouseEvent) => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", stop);
      scroller.current?.removeEventListener("scroll", scrolled);
      cancelAnimationFrame(frame);
      stopDrag.current = undefined;
      dragging.current = false;
      if (!released) return;
      // An ordinary click clears the selection.
      if (!begun) return select(undefined);
      const focus = pointed(released.clientX, released.clientY);
      if (focus !== undefined && event.detail < 2 && !extending)
        select({ anchor, focus });
      setCaret(latest.current?.focus);
      announce(latest.current);
    };
    stopDrag.current?.();
    dragging.current = true;
    stopDrag.current = () => stop();
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", stop);
    scroller.current?.addEventListener("scroll", scrolled);
  }

  function announce(now: WordSelection | undefined, word?: number) {
    if (!now) return setSaid(word === undefined ? "" : index.words[word]!.text);
    const { start, end } = wordRange(now);
    const count = end - start + 1;
    setSaid(
      `${word === undefined ? "" : `${index.words[word]!.text}, `}${count} ${count === 1 ? "word" : "words"} selected`,
    );
  }
  /** Where the keyboard starts: the first word in view. */
  const firstInView = () => {
    const element = scroller.current!;
    return (
      wordAt(
        index,
        (element.scrollLeft + 8) / scale,
        (element.scrollTop + 8) / scale,
      ) ?? 0
    );
  };

  function key(event: KeyboardEvent<HTMLDivElement>) {
    if (event.target !== event.currentTarget || locked) return;
    const now = latest.current;
    if (event.key === "Escape") {
      if (!now) return;
      event.preventDefault();
      event.stopPropagation();
      select(undefined);
      return announce(undefined);
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a") {
      event.preventDefault();
      const all = { anchor: 0, focus: index.words.length - 1 };
      select(all);
      return announce(all);
    }
    if (
      !isMoveKey(event.key) ||
      event.metaKey ||
      (!event.shiftKey && (event.altKey || event.ctrlKey))
    )
      return;
    event.preventDefault();
    const from = now?.focus ?? caret ?? firstInView();
    const vertical = event.key === "ArrowUp" || event.key === "ArrowDown";
    if (!vertical) goal.current = undefined;
    else goal.current ??= wordMiddle(index.words[from]!);
    const across = goal.current ?? 0;
    let next: WordSelection | undefined;
    let to: number;
    if (event.shiftKey) {
      // As in the article text, the first press selects the word it is on.
      to =
        now || vertical || event.key === "Home" || event.key === "End"
          ? moveWord(index, from, event.key, across, now?.anchor)
          : from;
      next = { anchor: now?.anchor ?? from, focus: to };
    } else to = moveWord(index, from, event.key, across);
    select(next);
    setCaret(to);
    reveal(to);
    announce(next, to);
  }

  const density = window.devicePixelRatio || 1;
  // Whole screen pixels, so no line shows where two strips meet.
  const snap = (pixels: number) =>
    Math.round((pixels / page.scale) * scale * density) / density;
  const range = selection && wordRange(selection);
  const normal = (words: SavedPageWordRange | undefined) =>
    words && {
      rectangles: selectedBoxes(index, words).map((box) => ({
        x: box.x / captured.width,
        y: box.y / captured.height,
        width: box.width / captured.width,
        height: box.height / captured.height,
      })),
    };
  const [start, end] = [range?.start, range?.end];
  const [markFrom, markTo] = [mark?.start, mark?.end];
  const selected = useMemo(
    () =>
      normal(
        start === undefined || end === undefined ? undefined : { start, end },
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [index, start, end],
  );
  const marked = useMemo(
    () =>
      normal(
        markFrom === undefined || markTo === undefined
          ? undefined
          : { start: markFrom, end: markTo },
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [index, markFrom, markTo],
  );
  const stripDone = useCallback((index: number) => {
    setStripQueue((queue) => {
      if (queue.strips.get(index) !== "loading") return queue;
      return { ...queue, strips: new Map(queue.strips).set(index, "settled") };
    });
  }, []);
  const retryStrip = useCallback((index: number) => {
    setStripQueue((queue) => {
      const strips = new Map(queue.strips);
      strips.delete(index);
      return { ...queue, strips };
    });
  }, []);
  useEffect(() => {
    if (hidden || !scale || !viewport.height) return;
    const { scrollTop, clientHeight } = scroller.current!;
    const bottom = scrollTop + clientHeight;
    const rasterScale = scale / page.scale;
    setStripQueue((queue) => {
      if ([...queue.strips.values()].includes("loading")) return queue;
      let next: number | undefined;
      let closest = Infinity;
      for (const strip of page.strips) {
        if (queue.strips.has(strip.index)) continue;
        const distance = Math.max(
          0,
          strip.top * rasterScale - bottom,
          scrollTop - (strip.top + strip.height) * rasterScale,
        );
        if (distance < closest) {
          next = strip.index;
          closest = distance;
        }
      }
      if (next === undefined) return queue;
      return { ...queue, strips: new Map(queue.strips).set(next, "loading") };
    });
  }, [hidden, scale, viewport.height, page.scale, page.strips, stripQueue]);
  const typing =
    focused && !range && caret !== undefined ? index.words[caret] : undefined;
  const base = `${projectPath(page.projectId)}/saved-pages/${page.id}`;
  return (
    <>
      <div className="pdf-page-scroll" ref={scroller}>
        <div
          ref={surface}
          className="pdf-page saved-page"
          role="document"
          aria-label="Saved web page"
          aria-description="Arrow keys move one word at a time. Hold Shift to select."
          tabIndex={0}
          style={{
            width: captured.width * scale,
            height: snap(page.raster.height),
          }}
          onMouseDown={press}
          onKeyDown={key}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
        >
          {!!scale &&
            page.strips.map((strip) => (
              <Strip
                key={strip.index}
                request={request}
                path={`${base}/strips/${strip.index}`}
                top={snap(strip.top)}
                height={snap(strip.top + strip.height) - snap(strip.top)}
                index={strip.index}
                state={stripQueue.strips.get(strip.index)}
                onDone={stripDone}
                onRetry={retryStrip}
              />
            ))}
          <PdfHighlights highlight={marked} />
          <div
            className="saved-page-selection"
            data-words={range && `${range.start}-${range.end}`}
          >
            <PdfHighlights highlight={selected} />
          </div>
          {typing && (
            <span
              aria-hidden="true"
              style={{
                position: "absolute",
                boxShadow: "0 0 0 1.5px #2f6fd0",
                pointerEvents: "none",
                left: typing.x * scale,
                top: typing.y * scale,
                width: typing.width * scale,
                height: typing.height * scale,
              }}
            />
          )}
          <div
            ref={layer}
            className="pdf-text-layer saved-page-text"
            style={{
              fontFamily: "sans-serif",
              width: captured.width,
              height: captured.height,
              transform: `scale(${scale})`,
            }}
          >
            <PageText page={index} lines={lines} />
          </div>
        </div>
      </div>
      <p role="status" className="visually-hidden">
        {said}
      </p>
    </>
  );
}
