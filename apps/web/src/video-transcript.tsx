import { keywordTerms } from "@research-video/transcript";
/**
 * The video source view's transcript column (RS-DF-13d, #256), lifted from
 * Capture Frame r13 (video-transcript.generated.tsx): search, keyword chips and
 * the project's published English transcript. Choosing a word plays from it
 * through the rail's transport. Without a transcript the column shows the
 * design's source status (Research App r14's pill and note).
 */
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal, flushSync } from "react-dom";

import { LiftedSourceStatus } from "./lifted/source-status.generated.tsx";
import { liftedCode as statusCode } from "./lifted/source-status-code.generated.ts";
import type { RailClip } from "./lifted/video-rail-list-values.ts";
import {
  LiftedVideoTranscript,
  type LiftedVideoTranscriptProps,
} from "./lifted/video-transcript.generated.tsx";
import {
  caretAfter,
  shiftSelection,
  initialTranscript,
  seekTarget,
  prepareVideoTranscript,
  searchMatches,
  transcriptText,
  videoTranscriptValues,
  wordAt,
  wordAtTime,
  wordSay,
  type TranscriptLoad,
  type TranscriptState,
  type TranscriptText,
} from "./lifted/video-transcript-values.ts";

import {
  keywordPhrasesFor,
  type ProjectKeywordPhrase,
} from "./project-keyword-phrases.ts";
import type { CaptureMarks } from "./lifted/capture-frame-values.ts";
import { selectionFromCaptureWords } from "./lifted/video-transcript-values.ts";
import type { TranscriptSelection } from "@research-video/contracts";
import { momentTranscriptRange } from "./transcript-moment-target.ts";
import { isTranscriptFindKey } from "./transcript-find-key.ts";
import { playingLine, usePlayingLine } from "./transcript-playback-line.ts";
import {
  clipPickingHint,
  computerTranslation,
  TranslatedStrip,
  TranslationStrip,
  type TranslationOffer,
} from "./translation-offer.tsx";

const { pillStyle } = statusCode() as { pillStyle(pill: string): string };
// Research App r14 line 634: the pill's warn and err colours.
const WARN = "border:1px solid #6b5a2c;background:#211c10;color:#e8cf95";
const ERR = "border:1px solid #724342;background:#1a1213;color:#f0c9c5";

type CaptureActions = {
  marks: CaptureMarks;
  selection?: TranscriptSelection | undefined;
  durationMs: number | undefined;
  /** The track clips can be logged from now, for someone who may log them. */
  logging?:
    | {
        track:
          import("@research-video/contracts").NormalizedTranscript | undefined;
      }
    | undefined;
  select(selection: TranscriptSelection): void;
  clear(): void;
};

export function VideoTranscript({
  load,
  keywords,
  clips,
  userId,
  ph,
  playing,
  sought = 0,
  onSeek,
  capture,
  keywordTarget,
  momentCueRef,
  translation,
}: {
  load: TranscriptLoad;
  momentCueRef?: RefObject<((ms: number) => void) | undefined> | undefined;
  /** What can be done about a video that isn't in English. */
  translation?: TranslationOffer | undefined;
  keywordTarget?:
    | {
        intentId: string;
        aliasPhrase: string;
        seekMs?: number;
        segmentIds?: string[] | undefined;
      }
    | undefined;
  keywords: readonly ProjectKeywordPhrase[];
  clips: readonly RailClip[] | undefined;
  userId?: string | undefined;
  /** The playhead in seconds, and whether the player is playing. */
  ph: number;
  playing: boolean;
  /** Changes each time someone asks to go somewhere in the video. */
  sought?: number | undefined;
  /** Play from a time, in milliseconds. */
  onSeek(ms: number): void;
  capture?: CaptureActions | undefined;
}) {
  const [chosen, setChosen] = useState<"original" | "english">();
  // Someone who watched the English arrive sees it, whatever they prefer.
  if (load.state === "ready" && load.foreign && !chosen) setChosen("english");
  const spoken =
    load.state === "ready" ? computerTranslation(load.published) : undefined;
  const english =
    load.state === "ready" && spoken ? load.published?.english : undefined;
  const shown =
    load.state !== "ready"
      ? undefined
      : ((chosen === "original"
          ? spoken
          : chosen === "english"
            ? english
            : undefined) ?? load.transcript);
  // Either published track can supply a selection when logging is available.
  const alternate =
    shown && load.state === "ready" && shown !== load.transcript
      ? shown
      : undefined;
  const alternateText = useMemo(
    () => (alternate ? transcriptText(alternate) : undefined),
    [alternate],
  );
  // Follows the track on screen, so the original marks its own phrases.
  const language = shown?.track.language;
  const phrases = useMemo(
    () => keywordPhrasesFor(keywords, language),
    [keywords, language],
  );
  if (load.state !== "ready") {
    const status =
      load.state === "loading"
        ? { pill: "Transcript loading", tone: WARN, body: "" }
        : load.state === "pending"
          ? {
              pill: "Transcript pending",
              tone: WARN,
              body: "Captions are being prepared. They will appear here when ready.",
            }
          : load.state === "unavailable"
            ? {
                pill: "Transcript unavailable",
                tone: WARN,
                body: "This project has no published English transcript for this video yet. You can still play it and use its logged clips and moments.",
              }
            : {
                pill: "Transcript unavailable",
                tone: ERR,
                body:
                  load.state === "error" && load.retrying
                    ? `${load.message} Trying again automatically.`
                    : load.message,
              };
    return (
      <section
        className="video-source-frame video-transcript video-transcript--status"
        aria-label="Transcript"
        role={
          load.state === "loading" || load.state === "pending"
            ? "status"
            : undefined
        }
      >
        <LiftedSourceStatus
          other={{
            pill: status.pill,
            pillStyle: pillStyle(status.tone),
            body: status.body,
            canType: false,
            failed: false,
            typeLabel: "",
          }}
          oRetry={() => undefined}
          oTyped={() => undefined}
          oRetryNote=""
        />
      </section>
    );
  }
  const lengthMs = 1_000 * (load.text.VSENT.at(-1)?.e ?? 0);
  return (
    <TranscriptColumn
      key={alternate ? "alternate" : "loaded"}
      text={alternateText ?? load.text}
      strip={
        spoken ? (
          <TranslatedStrip
            language={spoken.track.language}
            showingOriginal={shown === spoken}
            pickHint={
              shown && load.published && capture?.logging
                ? clipPickingHint(load.published, capture.logging.track)
                : undefined
            }
            onToggle={() =>
              setChosen(shown === spoken ? "english" : "original")
            }
          />
        ) : load.foreign && translation ? (
          <TranslationStrip offer={translation} lengthMs={lengthMs} />
        ) : undefined
      }
      keywordTarget={keywordTarget}
      momentCueRef={momentCueRef}
      transcript={shown ?? load.transcript}
      capture={
        load.foreign || (alternate && !capture?.logging?.track)
          ? undefined
          : capture
      }
      keywords={phrases}
      clips={clips}
      userId={userId}
      ph={ph}
      playing={playing}
      sought={sought}
      onSeek={onSeek}
    />
  );
}

/** The playhead only moves this far at once when someone seeks. Shorter seeks
 * are known from `sought`. */
const SEEK_SECONDS = 2;
/** A long transcript draws this many words first, several screens' worth. The
 * rest waits until the page has opened, unless someone wants it sooner, and
 * then comes a few thousand words a frame, so nothing freezes (#777). */
const FIRST_WORDS = 1_200;
const REST_AFTER_MS = 300;
const WORDS_A_FRAME = 3_000;
const LONG_WORDS = 3_000;
const SEARCH_FIELD = 'input[data-f="search"]';

function canRestoreFocus(element: HTMLElement | null): element is HTMLElement {
  return Boolean(
    element?.isConnected &&
    element.getClientRects().length &&
    getComputedStyle(element).visibility === "visible" &&
    !element.matches(":disabled") &&
    !element.closest("[inert]"),
  );
}

// Selection blue takes precedence in the lifted design. Retain that background
// and give the overlapping portion an amber edge, not a replacement selection.
function withSelectedMomentFlash(
  chunks: LiftedVideoTranscriptProps["chunks"],
  text: TranscriptText,
  flash: NonNullable<TranscriptState["flash"]>,
): LiftedVideoTranscriptProps["chunks"] {
  const from = text.WC[flash.a];
  const last = text.W[flash.b];
  const lastOffset = text.WC[flash.b];
  if (from === undefined || lastOffset === undefined || !last) return chunks;
  const to = lastOffset + last.t.length;
  return chunks.map((chunk) => ({
    ...chunk,
    runs: chunk.runs.flatMap((run) => {
      if (
        typeof run.t !== "string" ||
        typeof run.c !== "number" ||
        !run.st.includes("background:#b9d3f5")
      )
        return [run];
      const start = Math.max(from - run.c, 0);
      const end = Math.min(to - run.c, run.t.length);
      if (start >= end) return [run];
      const pieces = [];
      if (start) pieces.push({ ...run, t: run.t.slice(0, start) });
      pieces.push({
        ...run,
        c: run.c + start,
        t: run.t.slice(start, end),
        st: run.st + ";box-shadow:inset 0 -2px #f4e1b9",
      });
      if (end < run.t.length)
        pieces.push({ ...run, c: run.c + end, t: run.t.slice(end) });
      return pieces;
    }),
  }));
}

function TranscriptColumn({
  text,
  transcript,
  keywords,
  clips,
  userId,
  ph,
  playing,
  sought = 0,
  onSeek,
  capture,
  keywordTarget,
  momentCueRef,
  strip,
}: {
  text: TranscriptText;
  momentCueRef?: RefObject<((ms: number) => void) | undefined> | undefined;
  strip?: ReactNode;
  keywordTarget?:
    | {
        intentId: string;
        aliasPhrase: string;
        seekMs?: number;
        segmentIds?: string[] | undefined;
      }
    | undefined;
  transcript: import("@research-video/contracts").NormalizedTranscript;
  keywords: readonly string[];
  clips: readonly RailClip[] | undefined;
  userId?: string | undefined;
  ph: number;
  playing: boolean;
  sought?: number | undefined;
  onSeek(ms: number): void;
  capture?: CaptureActions | undefined;
}) {
  const [s, setS] = useState<TranscriptState>(initialTranscript);
  const scRef = useRef<HTMLDivElement>(null);
  // Opening shows the top of the text, so the words there need not wait for all
  // the others to be laid out. Once drawn, the whole text stays drawn. Playing
  // it, scrolling it or doing anything in it needs the whole text at once.
  const [drawn, setDrawn] = useState(() =>
    text.W.length < LONG_WORDS ? Infinity : FIRST_WORDS,
  );
  const whole = drawn === Infinity || playing || s !== initialTranscript;
  if (whole && drawn !== Infinity) setDrawn(Infinity);
  const length = text.W.length;
  useEffect(() => {
    if (drawn === Infinity) return;
    const sc = scRef.current;
    const next = drawn + WORDS_A_FRAME;
    const draw = () => setDrawn(next < length ? next : Infinity);
    const drawAll = () => setDrawn(Infinity);
    let timer: number | undefined;
    let frame: number | undefined;
    if (drawn === FIRST_WORDS) timer = window.setTimeout(draw, REST_AFTER_MS);
    // After this frame is on screen, not before it.
    else
      frame = requestAnimationFrame(() => {
        timer = window.setTimeout(draw);
      });
    sc?.addEventListener("scroll", drawAll, { passive: true });
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      window.clearTimeout(timer);
      sc?.removeEventListener("scroll", drawAll);
    };
  }, [drawn, length]);
  /** For a handler that measures the text before its own update is drawn. */
  const drawWhole = () => {
    if (!whole) flushSync(() => setDrawn(Infinity));
  };
  const handledKeywordTarget = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (
      !keywordTarget ||
      handledKeywordTarget.current === keywordTarget.intentId
    )
      return;
    handledKeywordTarget.current = keywordTarget.intentId;
    const matches = searchMatches(text.W, keywordTarget.aliasPhrase);
    const seekMs = keywordTarget.seekMs;
    const exact =
      seekMs === undefined
        ? 0
        : matches.findIndex(([start, end]) => {
            const terms = keywordTerms(
              text.W.slice(start, end + 1)
                .map((word) => word.t)
                .join(" "),
            );
            const wanted = keywordTerms(keywordTarget.aliasPhrase);
            return (
              seekTarget(text, start) === seekMs &&
              terms.length === wanted.length &&
              wanted.every((term, i) => terms[i] === term) &&
              (!keywordTarget.segmentIds ||
                text.W[start]?.boundary?.segmentId ===
                  keywordTarget.segmentIds[0])
            );
          });
    // A prefix-only or differently timed Find result cannot substitute for the
    // verified track/time. If the display's word map differs, leave Find clear.
    if (exact >= 0) {
      setS((current) => ({
        ...current,
        q: keywordTarget.aliasPhrase,
        mi: exact,
      }));
      if (matches[exact]) pendingMatch.current = matches[exact][0];
    } else {
      setS((current) => ({ ...current, q: "", mi: 0 }));
      const word = text.W.findIndex(
        (w) => !w.gap && w.s * 1000 <= seekMs! && seekMs! < w.e * 1000,
      );
      if (word >= 0) pendingMatch.current = word;
    }
  }, [keywordTarget, text]);
  const [said, setSaid] = useState("");
  // The design's own search and keyword rows, which the strip sits under.
  const [tools, setTools] = useState<Element | null>(null);
  useLayoutEffect(
    () => setTools(sectionRef.current?.querySelector("[data-keep]") ?? null),
    [],
  );
  const sectionRef = useRef<HTMLElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const pendingMatch = useRef<number | undefined>(undefined);
  const pendingMoment = useRef<
    { text: TranscriptText; range: [number, number] } | undefined
  >(undefined);
  const follow = useRef({
    text,
    ph,
    sought,
    held: false,
    seeked: false,
    at: -1,
    /** Where following last left the text: anywhere else is the reader's. */
    place: 0,
  });
  const drag = useRef<{ anchor: number; x: number; y: number; moved: boolean }>(
    undefined,
  );
  const keyboardAnchor = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (capture?.marks.inMs === undefined && capture?.marks.outMs === undefined)
      keyboardAnchor.current = undefined;
  }, [capture?.marks.inMs, capture?.marks.outMs]);
  const hasSpeech = text.W.some((word) => !word.gap && word.t.trim());
  useEffect(() => {
    if (!hasSpeech) return;
    const find = (event: globalThis.KeyboardEvent) => {
      if (
        !isTranscriptFindKey(event) ||
        document.querySelector(
          'dialog[open], [role="dialog"][aria-modal="true"]',
        )
      )
        return;
      const field =
        sectionRef.current?.querySelector<HTMLInputElement>(SEARCH_FIELD);
      if (!field || !canRestoreFocus(field)) return;
      const active = document.activeElement;
      if (active !== field) {
        previousFocus.current =
          active instanceof HTMLElement && active !== document.body
            ? active
            : null;
        field.focus({ preventScroll: true });
      }
      // Leave native Find alone if the browser refused to focus the field.
      if (document.activeElement !== field) {
        previousFocus.current = null;
        return;
      }
      event.preventDefault();
      field.select();
    };
    window.addEventListener("keydown", find);
    return () => {
      window.removeEventListener("keydown", find);
      previousFocus.current = null;
    };
  }, [hasSpeech]);
  const timers = useRef<number[]>([]);
  const patch = (next: Partial<TranscriptState>) =>
    setS((current) => ({ ...current, ...next }));
  const [momentFlash, setMomentFlash] = useState(false);
  const fadeFlash = (a: number, b: number) => {
    timers.current = [
      window.setTimeout(() => patch({ flash: { a, b, ph: 2 } }), 650),
      window.setTimeout(() => patch({ flash: null }), 1900),
    ];
  };
  const startFlash = (a: number, b: number, moment = false) => {
    setMomentFlash(moment);
    timers.current.forEach((timer) => window.clearTimeout(timer));
    patch({ flash: { a, b, ph: 1 } });
    if (!moment) fadeFlash(a, b);
  };
  // Only the currently mounted ready column can receive a moment click.
  // No retained intent crosses a loading state or track change.
  useLayoutEffect(() => {
    if (!momentCueRef) return;
    const reveal = (ms: number) => {
      const range = momentTranscriptRange(text, ms);
      if (!range) return;
      pendingMatch.current = undefined;
      pendingMoment.current = { text, range };
      setDrawn(Infinity);
      startFlash(...range, true);
    };
    momentCueRef.current = reveal;
    return () => {
      if (momentCueRef.current === reveal) momentCueRef.current = undefined;
    };
  });
  // A replacement word map must not inherit flash indices or timers.
  const flashText = useRef(text);
  useLayoutEffect(() => {
    if (flashText.current === text) return;
    flashText.current = text;
    pendingMoment.current = undefined;
    timers.current.forEach((timer) => window.clearTimeout(timer));
    patch({ flash: null });
  }, [text]);
  const say = (message: string) => {
    setSaid("");
    window.setTimeout(() => setSaid(message), 20);
  };

  // Where word `i` itself sits, not the merged span it is in, which can be
  // taller than the column.
  const wordTop = (i: number) => {
    const sc = scRef.current;
    const offset = text.WC[i];
    if (!sc || offset === undefined) return undefined;
    for (const run of sc.querySelectorAll<HTMLElement>("[data-c]")) {
      let relative = offset - Number(run.dataset.c);
      if (relative < 0 || relative >= (run.textContent?.length ?? 0)) continue;
      // The lift runtime wraps interpolated text in a span.
      const walker = document.createTreeWalker(run, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const length = node.textContent?.length ?? 0;
        if (relative >= length) {
          relative -= length;
          continue;
        }
        const range = document.createRange();
        range.setStart(node, relative);
        range.setEnd(node, relative + 1);
        return (
          range.getBoundingClientRect().top -
          sc.getBoundingClientRect().top +
          sc.scrollTop
        );
      }
    }
    return undefined;
  };
  // The strip over the text comes and goes; the passage being read must not
  // move with it. The browser may already have clamped `scrollTop` by now, so
  // the last position someone could see is the one to work from.
  const seen = useRef({ top: 0, scrolled: 0 });
  useEffect(() => {
    const sc = scRef.current;
    if (!sc) return;
    const note = () => {
      seen.current = {
        top: sc.getBoundingClientRect().top,
        scrolled: sc.scrollTop,
      };
    };
    note();
    sc.addEventListener("scroll", note, { passive: true });
    return () => sc.removeEventListener("scroll", note);
  }, []);
  const hasStrip = Boolean(strip && tools);
  useLayoutEffect(() => {
    const sc = scRef.current;
    if (!sc) return;
    const { top } = sc.getBoundingClientRect();
    const { scrolled } = seen.current;
    if (scrolled > 0) sc.scrollTop = scrolled + top - seen.current.top;
    seen.current = { top, scrolled: sc.scrollTop };
  }, [hasStrip]);
  // The part of the text someone can see. The column can run past the window,
  // so its own edges are not always the ones that hide a word.
  const shown = (sc: HTMLElement) => {
    const box = sc.getBoundingClientRect();
    let from = Math.max(0, -box.top);
    let to = Math.min(sc.clientHeight, window.innerHeight - box.top);
    // Mostly scrolled off the page: all that is left is the column itself.
    if (to - from < 200) [from, to] = [0, sc.clientHeight];
    return { top: sc.scrollTop + from, bottom: sc.scrollTop + to };
  };
  /** Where the text sits on screen, however it was scrolled there. */
  const placeOf = (sc: HTMLElement) =>
    sc.scrollTop - sc.getBoundingClientRect().top;
  const inView = (i: number) => {
    const sc = scRef.current;
    const top = wordTop(i);
    if (!sc || top === undefined) return false;
    const view = shown(sc);
    return top >= view.top && top <= view.bottom;
  };
  // The design's scrollTo (line 276).
  const scrollTo = (i: number, ifNeeded = false) => {
    const sc = scRef.current;
    const top = wordTop(i);
    if (!sc || top === undefined) return;
    const view = shown(sc);
    if (ifNeeded && top > view.top + 40 && top < view.bottom - 60) return;
    sc.scrollTop = Math.max(0, top - 110 - (view.top - sc.scrollTop));
  };
  // Only the transcript scrolls, not the page.
  const scrollMatch = (i: number) => {
    const sc = scRef.current;
    const top = wordTop(i);
    if (!sc || top === undefined) return;
    sc.scrollTop = top - Math.min(110, sc.clientHeight / 3);
  };
  // The design's charAt (line 247): the text offset under the pointer.
  const charAt = (x: number, y: number) => {
    const range = document.caretRangeFromPoint?.(x, y);
    if (!range) return undefined;
    const node = range.startContainer;
    const el = node.nodeType === 3 ? node.parentElement : (node as Element);
    const run = el?.closest<HTMLElement>("[data-c]");
    if (!run || !textRef.current?.contains(run)) return undefined;
    return (
      Number(run.dataset.c) + (node.nodeType === 3 ? range.startOffset : 0)
    );
  };
  const play = (i: number) => {
    const ms = seekTarget(text, i);
    if (ms === undefined) return;
    follow.current.held = false;
    onSeek(ms);
  };

  const select = (anchor: number, focus: number) => {
    if (!capture) return;
    try {
      const selection = selectionFromCaptureWords(
        transcript,
        text,
        anchor,
        focus,
        capture.durationMs,
      );
      if (!selection) return say("Choose transcript words with valid timing.");
      capture.select(selection);
      say(`Selected ${selection.text}`);
    } catch {
      say("The transcript selection is unavailable.");
    }
  };

  // The view follows the playing word, as the design's tick does, or the
  // caption being spoken where no word is timed.
  const word = playing ? wordAtTime(text, ph) : -1;
  const line = playing && word < 0 ? playingLine(text, ph) : undefined;
  usePlayingLine(textRef, text, line);
  const playW = line ? line[0] : word;
  // Measured word times can arrive while someone is reading elsewhere (#716).
  // The view stays where they left it until playback reaches it or they seek.
  useLayoutEffect(() => {
    const last = follow.current;
    const seeked =
      sought !== last.sought || Math.abs(ph - last.ph) >= SEEK_SECONDS;
    follow.current = {
      text,
      ph,
      sought,
      held: last.text !== text || (last.held && !seeked),
      seeked,
      // After a seek into a pause, where they were before no longer matters.
      at: last.text !== text ? -1 : seeked ? playW : last.at,
      place: last.place,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, ph, sought]);
  useLayoutEffect(() => {
    const sc = scRef.current;
    if (playW < 0 || drag.current || !sc) return;
    const last = follow.current;
    const { at } = last;
    const moved = Math.abs(placeOf(sc) - last.place) >= 1;
    last.at = playW;
    last.place = placeOf(sc);
    // Someone who scrolls to read elsewhere is not pulled back by every new
    // word or caption, only once playback reaches them or they seek. If they
    // only nudged the text and playback itself then ran off it, it is followed.
    if (moved && at >= 0 && !last.seeked && (!inView(at) || inView(playW)))
      last.held = true;
    if (last.held) {
      // Wait for the scroll to rest, and for playback to come in from the top
      // edge by itself, so that following again does not jump the text.
      if (moved || !inView(playW) || wordTop(playW)! <= shown(sc).top + 40)
        return;
      last.held = false;
    }
    scrollTo(playW, true);
    last.place = placeOf(sc);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playW, sought]);
  // Run after the playing-word follow and after React commits new runs.
  // Explicit Find navigation wins over any previous playhead in this commit.
  useLayoutEffect(() => {
    const i = pendingMatch.current;
    if (i !== undefined) {
      pendingMatch.current = undefined;
      if (pendingMoment.current) patch({ flash: null });
      pendingMoment.current = undefined;
      scrollMatch(i);
      return;
    }
    const moment = pendingMoment.current;
    if (!moment || !whole) return;
    pendingMoment.current = undefined;
    if (moment.text === text) {
      scrollTo(moment.range[0]);
      // Drawing and measuring a long transcript can take longer than the
      // amber interval. Start its lifetime only after the committed reveal.
      fadeFlash(...moment.range);
    }
  });

  useEffect(() => {
    const move = (event: globalThis.MouseEvent) => {
      const d = drag.current;
      if (
        d &&
        Math.abs(event.clientX - d.x) + Math.abs(event.clientY - d.y) >= 4
      )
        d.moved = true;
    };
    const up = (event: globalThis.MouseEvent) => {
      const d = drag.current;
      if (!d) return;
      drag.current = undefined;
      if (d.moved) {
        const c = charAt(event.clientX, event.clientY);
        if (c === undefined) return;
        const focus = wordAt(text.WC, text.W, c).i;
        keyboardAnchor.current = d.anchor;
        patch({ caret: focus });
        select(d.anchor, focus);
        return;
      }
      keyboardAnchor.current = undefined;
      patch({ caret: d.anchor });
      play(d.anchor);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    return () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
  });
  // The flash timers end only with the column: a re-render must not cancel
  // them, or the flash never fades.
  useEffect(
    () => () => timers.current.forEach((timer) => window.clearTimeout(timer)),
    [],
  );

  const inMs = capture?.marks.inMs;
  const outMs = capture?.marks.outMs;
  const selection = capture?.selection;
  const prepared = useMemo(
    () =>
      prepareVideoTranscript(
        {
          text,
          keywords,
          clips,
          userId,
          marks: { inMs, outMs },
          selection,
        },
        s,
      ),
    [text, keywords, clips, userId, inMs, outMs, selection, s],
  );
  const values = videoTranscriptValues(
    {
      text,
      keywords,
      clips,
      userId,
      ph,
      playing,
      marks: capture?.marks,
      selection: capture?.selection,
    },
    s,
    {
      textRef,
      scRef,
      setQ: (event) => patch({ q: event.target.value, mi: 0 }),
      searchKey: (event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        const previous = previousFocus.current;
        previousFocus.current = null;
        if (canRestoreFocus(previous)) previous.focus({ preventScroll: true });
        if (document.activeElement !== previous)
          textRef.current?.focus({ preventScroll: true });
      },
      textDown: (event: MouseEvent<HTMLDivElement>) => {
        if (event.button !== 0) return;
        event.preventDefault();
        textRef.current?.focus({ preventScroll: true });
        const c = charAt(event.clientX, event.clientY);
        if (c === undefined) return;
        drag.current = {
          anchor: wordAt(text.WC, text.W, c).i,
          x: event.clientX,
          y: event.clientY,
          moved: false,
        };
      },
      textKey: (event: KeyboardEvent<HTMLDivElement>) => {
        if (event.key === "Escape" && capture) {
          event.preventDefault();
          event.stopPropagation();
          keyboardAnchor.current = undefined;
          capture.clear();
          return;
        }
        const word = text.W[s.caret];
        if ((event.key === "Enter" || event.key === " ") && word) {
          event.preventDefault();
          play(s.caret);
          return;
        }
        const shifted = event.shiftKey
          ? shiftSelection(
              event.key,
              s.caret,
              keyboardAnchor.current,
              text.W.length,
            )
          : undefined;
        const caret =
          shifted?.caret ?? caretAfter(event.key, s.caret, text.W.length);
        if (caret === undefined) return;
        event.preventDefault();
        event.stopPropagation();
        if (!text.W[caret]) return;
        if (shifted) {
          keyboardAnchor.current = shifted.anchor;
          select(shifted.anchor, caret);
        } else keyboardAnchor.current = undefined;
        patch({ caret });
        drawWhole();
        scrollTo(caret, true);
        say(wordSay(text.W[caret]!));
      },
      textFocus: () => patch({ tf: true }),
      textBlur: () => patch({ tf: false }),
      jumpMatch: ([a], next, message) => {
        pendingMatch.current = a;
        patch(next);
        play(a);
        say(message);
      },
      jump: ([a, b], next, message) => {
        patch(next);
        drawWhole();
        scrollTo(a);
        pendingMoment.current = undefined;
        // The design's flash (line 280): amber, then fading out.
        startFlash(a, b);
        say(message);
      },
    },
    prepared,
    whole ? undefined : drawn,
  );
  return (
    <section
      ref={sectionRef}
      className="video-source-frame video-transcript"
      aria-label="Transcript"
      onBlurCapture={(event) => {
        // A direct click or Tab back into Find starts a new focus session.
        if (event.target.matches(SEARCH_FIELD)) previousFocus.current = null;
      }}
    >
      <LiftedVideoTranscript
        {...values}
        chunks={
          momentFlash && s.flash?.ph === 1
            ? withSelectedMomentFlash(values.chunks, text, s.flash)
            : values.chunks
        }
      />
      {strip && tools && createPortal(strip, tools)}
      <p role="status" className="visually-hidden">
        {said}
      </p>
    </section>
  );
}
