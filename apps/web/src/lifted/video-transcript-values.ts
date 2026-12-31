/**
 * The lifted transcript column's template values (RS-DF-13d, #256): the
 * project's published English transcript as Capture Frame r13 shows a video's
 * text, made with the design's own code (video-transcript-code.generated.ts):
 * its chunking, its run styles (playing word, keywords, search matches,
 * logged-clip underlines) and its keyword chips. The design builds the same
 * values in `renderVals` (lines 316–345, 401–411).
 *
 * Timing stays honest: a word carries its own time only when that word was
 * timed. Otherwise it carries its caption line's time, a click seeks to the
 * start of that line and the word is never shown as playing.
 */
import type {
  TranscriptSelection,
  NormalizedTranscript,
  PublishedClipEvidenceTracks,
  TranscriptToken,
} from "@research-video/contracts";
import {
  allowsOverlappingCueTiming,
  deriveTranscriptSelection,
  keywordTerms,
  type TranscriptSelectionBoundary,
} from "@research-video/transcript";
import type { CaptureMarks } from "./capture-frame-values.ts";

import type { LiftedVideoTranscriptProps } from "./video-transcript.generated.tsx";
import { liftedCode } from "./video-transcript-code.generated.ts";
import type { RailClip } from "./video-rail-list-values.ts";

/** A transcript word, in the design's shape (`VW`): seconds, normalized text. */
export type Word = {
  t: string;
  n: string;
  s: number;
  e: number;
  gap?: true;
  /** Both ends are this word's own, so it can be shown as playing. */
  measured?: true;
  boundary?: TranscriptSelectionBoundary;
};
/** A caption line (the design's sentence, `VSENT`). */
export type Sentence = {
  first: number;
  last: number;
  s: number;
  e: number;
  pause: number;
  gap?: true;
  txt: string;
};
export type TranscriptText = {
  W: Word[];
  VSENT: Sentence[];
  /** Each word's character offset (the design's `offs`). */
  WC: number[];
  /** True only when every word carries its own time. */
  wordTimed: boolean;
};

/** What the column shows: loading, the text, none published, or a failure. */
export type TranscriptLoad =
  | { state: "loading" }
  | {
      state: "ready";
      text: TranscriptText;
      transcript: NormalizedTranscript;
      published?: PublishedClipEvidenceTracks;
      /** The video's own language, with no English yet: reading only. */
      foreign?: true;
    }
  | { state: "unavailable" }
  | { state: "pending" }
  | { state: "terminal"; message: string }
  | { state: "error"; message: string; retrying?: true };

/** Silence this long between caption lines shows as a "No speech" stretch. */
export const GAP_MIN_SECONDS = 5;

/** The design's chunk length (its `chunkMin` default, 10 s). */
const CHUNK_MIN = 10;

type Run = { c: number; t: string; st: string };
type DesignCode = {
  toks(text: string): string[];
  fmtShort(seconds: number): string;
  NAV_ON: string;
  NAV_OFF: string;
  chunkify(min: number): { first: number; last: number; s: number }[];
  runsFor(indexes: number[]): Run[];
  kwStyle(on: boolean): string;
};
type Flash = { a: number; b: number; ph: 1 | 2 };
type Logged = { mine: boolean };

const code = (
  s: { playing: boolean; tf: boolean; caret: number },
  W: Word[],
  WC: number[],
  fl: Flash | null,
  playW: number,
  mIdx: number[],
  isKw: boolean[],
  lgOf: (Logged | null)[],
  VSENT: Sentence[],
  highlight: [number, number] | null = null,
) =>
  liftedCode(
    s,
    W,
    WC,
    highlight,
    fl,
    playW,
    mIdx,
    isKw,
    lgOf,
    VSENT,
  ) as unknown as DesignCode;

const design = code(
  { playing: false, tf: false, caret: 0 },
  [],
  [],
  null,
  -1,
  [],
  [],
  [],
  [],
);

// Capture Frame r13 line 138, with Unicode word characters for transcript
// and article Find. Keep the design's apostrophe and hyphen rules;
// NFC makes canonically equivalent spellings match without rewriting display text.
export const norm = (t: string) =>
  t
    .toLowerCase()
    .normalize("NFC")
    .replace(/[‘’]/g, "'")
    .replace(/[^\p{L}\p{M}\p{Nd}'-]/gu, "")
    .replace(/^'+|'+$/g, "");

function keywordOccurrences({ W, VSENT }: TranscriptText) {
  // Sources scans segment text. Display tokens can split a single term, so
  // only use word-level highlights when the whole cue maps term for term.
  const terms: { term: string; first: number; last: number; cue: number }[] =
    [];
  let cue = 0;
  for (const sentence of VSENT) {
    if (sentence.gap) continue;
    const segmentTerms = keywordTerms(sentence.txt);
    if (!segmentTerms.length) continue;
    const words = W.slice(sentence.first, sentence.last + 1).flatMap(
      (word, offset) =>
        keywordTerms(word.t).map((term) => ({
          term,
          index: sentence.first + offset,
        })),
    );
    const aligned =
      words.length === segmentTerms.length &&
      words.every(({ term }, i) => term === segmentTerms[i]);
    segmentTerms.forEach((term, i) => {
      terms.push({
        term,
        first: aligned ? words[i]!.index : sentence.first,
        last: aligned ? words[i]!.index : sentence.last,
        cue,
      });
    });
    cue++;
  }
  return (phrase: string) => {
    const wanted = keywordTerms(phrase);
    const matches: [number, number][] = [];
    if (!wanted.length) return matches;
    for (let i = 0; i + wanted.length <= terms.length; i++) {
      const first = terms[i]!;
      const last = terms[i + wanted.length - 1]!;
      if (
        last.cue - first.cue < 20 &&
        wanted.every((term, offset) => terms[i + offset]?.term === term)
      ) {
        matches.push([first.first, last.last]);
      }
    }
    return matches;
  };
}

/** Whole-word matches for the article and PDF readers. */
export function occ(W: readonly Word[], phrase: string) {
  const n = design.toks(phrase).map(norm);
  const out: [number, number][] = [];
  if (!n.length) return out;
  for (let i = 0; i + n.length <= W.length; i++)
    if (n.every((part, k) => W[i + k]?.n === part))
      out.push([i, i + n.length - 1]);
  return out;
}

/** Words a time range covers (the design's `wordsIn`, line 235). */
export function wordsIn(
  W: readonly Word[],
  a: number,
  b: number,
  first = 0,
  end = W.length,
) {
  const out: number[] = [];
  for (let i = first; i < end; i++) {
    const w = W[i]!;
    if (
      w.gap
        ? w.s < b - 0.05 && w.e > a + 0.05
        : Math.min(b, w.e) - Math.max(a, w.s) >= 0.5 * (w.e - w.s) - 0.01
    )
      out.push(i);
  }
  return out;
}

/** Index blocks rather than assuming monotone word times. Captions can
 * overlap and unaligned tokens can carry the entire cue's time. Leave
 * the design's 10 ms tolerance and final coverage decision to wordsIn. */
function loggedWords(
  W: Word[],
  clips: readonly RailClip[] | undefined,
  userId: string | undefined,
) {
  const lgOf = new Array<Logged | null>(W.length).fill(null);
  if (!clips?.length) return lgOf;
  const blocks = [];
  for (let first = 0; first < W.length; first += 64) {
    const end = Math.min(first + 64, W.length);
    let startTime = Infinity,
      endTime = -Infinity;
    for (let i = first; i < end; i++) {
      startTime = Math.min(startTime, W[i]!.s);
      endTime = Math.max(endTime, W[i]!.e);
    }
    blocks.push({ first, end, startTime, endTime });
  }
  for (const clip of clips) {
    const logged = { mine: Boolean(userId) && clip.createdBy === userId };
    const a = clip.startMs / 1000,
      b = clip.endMs / 1000;
    for (const block of blocks) {
      if (block.endTime < a - 0.01 || block.startTime > b + 0.01) continue;
      for (const i of wordsIn(W, a, b, block.first, block.end))
        if (!W[i]!.gap && (!lgOf[i] || logged.mine)) lgOf[i] = logged;
    }
  }
  return lgOf;
}

/** The design's words and caption lines, from a published transcript. */
export function transcriptText(
  transcript: NormalizedTranscript,
): TranscriptText {
  // Most words of a long transcript come up again and again.
  const splits = new Map<string, readonly { t: string; n: string }[]>();
  const split = (words: string) => {
    let parts = splits.get(words);
    if (!parts) {
      parts = design.toks(words).map((t) => ({ t, n: norm(t) }));
      splits.set(words, parts);
    }
    return parts;
  };
  const W: Word[] = [];
  const VSENT: Sentence[] = [];
  const segments = [...transcript.segments].sort(
    (a, b) => a.startMs - b.startMs || a.ordinal - b.ordinal,
  );
  const tokens = new Map<string, NormalizedTranscript["tokens"]>();
  for (const token of transcript.tokens) {
    const group = tokens.get(token.segmentId);
    if (group) group.push(token);
    else tokens.set(token.segmentId, [token]);
  }
  let wordTimed = transcript.track.timingPrecision === "word";
  const overlap = allowsOverlappingCueTiming(transcript.track);
  let coveredEnd = 0;
  segments.forEach((segment, index) => {
    const s0 = segment.startMs / 1_000;
    const e0 = segment.endMs / 1_000;
    const previous = VSENT[VSENT.length - 1];
    const previousEnd = overlap ? coveredEnd : previous?.e;
    coveredEnd = Math.max(coveredEnd, e0);
    if (
      previous &&
      previousEnd !== undefined &&
      s0 - previousEnd >= GAP_MIN_SECONDS
    ) {
      const gap = Math.round(s0 - previousEnd);
      W.push({
        t: `No speech · ${gap} s`,
        n: "",
        s: previousEnd,
        e: s0,
        gap: true,
      });
      VSENT.push({
        first: W.length - 1,
        last: W.length - 1,
        s: previousEnd,
        e: s0,
        pause: 0,
        gap: true,
        txt: "[no speech]",
      });
    }
    const timed = (tokens.get(segment.id) ?? [])
      .slice()
      .sort((a, b) => a.ordinal - b.ordinal);
    const first = W.length;
    const wordTrack =
      transcript.track.timingPrecision === "word" &&
      timed.length > 0 &&
      timed.every(
        (token) =>
          token.startMs !== undefined &&
          token.endMs !== undefined &&
          token.alignmentStatus !== "unaligned",
      );
    const isMeasured = (token: TranscriptToken) =>
      wordTrack || token.alignmentStatus === "acoustic";
    // Automatic captions report where some words start; only the end is
    // derived. That start is for seeking: the track stays estimated, or cue
    // timed once alignment has missed the word, and it is never "measured".
    const hasCaptionStart = (token: TranscriptToken) =>
      token.endTiming === "derived" &&
      token.startMs !== undefined &&
      token.endMs !== undefined &&
      transcript.track.source === "youtube-auto" &&
      (transcript.track.timingPrecision === "estimated" ||
        transcript.track.alignment !== undefined);
    // Some words of a line can have their own time without the others, as long
    // as they are the line's own words.
    const partlyTimed =
      !wordTrack &&
      timed.some((token) => isMeasured(token) || hasCaptionStart(token)) &&
      timed.flatMap((token) => design.toks(token.text)).join(" ") ===
        design.toks(segment.text).join(" ");
    if (wordTrack || partlyTimed) {
      for (const token of timed) {
        const measured = isMeasured(token);
        const own = measured || hasCaptionStart(token);
        if (!measured) wordTimed = false;
        for (const { t, n } of split(token.text))
          W.push({
            t,
            n,
            s: own ? token.startMs! / 1_000 : s0,
            e: own ? token.endMs! / 1_000 : e0,
            ...(measured ? { measured } : {}),
            boundary: { segmentId: segment.id, tokenId: token.id },
          });
      }
    } else {
      // Caption timing: every word carries its line's time. It is still picked
      // by itself when the line's words are known one by one.
      wordTimed = false;
      const words = timed.flatMap((token) =>
        split(token.text).map((part) => ({ ...part, tokenId: token.id })),
      );
      const line = design.toks(segment.text);
      const known = words.map(({ t }) => t).join(" ") === line.join(" ");
      line.forEach((t, k) =>
        W.push({
          t,
          n: known ? words[k]!.n : norm(t),
          s: s0,
          e: e0,
          boundary: {
            segmentId: segment.id,
            ...(known ? { tokenId: words[k]!.tokenId } : {}),
          },
        }),
      );
    }
    if (W.length === first) return;
    const next = segments[index + 1];
    VSENT.push({
      first,
      last: W.length - 1,
      s: s0,
      e: e0,
      pause: next
        ? Math.max(0, next.startMs / 1_000 - (overlap ? coveredEnd : e0))
        : 0,
      txt: segment.text,
    });
  });
  let c = 0;
  const WC = W.map((w) => {
    const at = c;
    c += w.t.length + 1;
    return at;
  });
  return { W, VSENT, WC, wordTimed };
}

/** Reuse the already prepared words only for the very same publication object.
 * A held capture or a new snapshot with matching IDs must use its own words. */
export function captureTranscriptText(
  transcript: NormalizedTranscript | undefined,
  prepared: Extract<TranscriptLoad, { state: "ready" }> | undefined,
): TranscriptText | undefined {
  if (!transcript) return undefined;
  return prepared?.transcript === transcript
    ? prepared.text
    : transcriptText(transcript);
}

/** The word at character offset `c` (the design's `wordAt`, line 249). */
export function wordAt(WC: readonly number[], W: readonly Word[], c: number) {
  let lo = 0;
  let hi = WC.length - 1;
  while (lo < hi) {
    const m = (lo + hi + 1) >> 1;
    if (WC[m]! <= c) lo = m;
    else hi = m - 1;
  }
  return { i: lo, inSp: c >= WC[lo]! + (W[lo]?.t.length ?? 0) };
}

/**
 * The word playing at `t` seconds (the design's `wordAtTime`, line 283), or
 * -1. Only a word with its own measured time counts: a caption's words share one.
 */
export function wordAtTime(text: TranscriptText, t: number) {
  return text.W.findIndex((w) => w.measured && t >= w.s && t < w.e + 0.05);
}

/** Where choosing word `i` seeks the player, in milliseconds. */
export function seekTarget(text: TranscriptText, i: number) {
  const w = text.W[i];
  return w ? Math.round(w.s * 1_000) : undefined;
}

/** The caret after an arrow key (the design's `textKey`, line 271). */
export function caretAfter(key: string, caret: number, count: number) {
  if (key !== "ArrowLeft" && key !== "ArrowRight") return undefined;
  return Math.max(
    0,
    Math.min(count - 1, caret + (key === "ArrowRight" ? 1 : -1)),
  );
}

/** A Shift+arrow selection (the design's `textKey`, line 275): the first
 * press, with no anchor yet, selects the caret's own word; later presses move
 * the caret and extend from the anchor. */
export function shiftSelection(
  key: string,
  caret: number,
  anchor: number | undefined,
  count: number,
) {
  const next = caretAfter(key, caret, count);
  if (next === undefined) return undefined;
  return anchor === undefined
    ? { anchor: caret, caret }
    : { anchor, caret: next };
}

/** Search matches (the design's `M`, line 323): whole words, last one a prefix. */
export function searchMatches(W: readonly Word[], q: string) {
  const qn = q.trim() ? design.toks(q).map(norm).filter(Boolean) : [];
  const M: [number, number][] = [];
  if (qn.length)
    for (let i = 0; i + qn.length <= W.length; i++)
      if (
        qn.every((part, k) => {
          const n = W[i + k]!.n;
          return k === qn.length - 1 ? n.startsWith(part) : n === part;
        })
      )
        M.push([i, i + qn.length - 1]);
  return M;
}

/** What a word says to a screen reader when the caret reaches it. */
export function wordSay(w: Word) {
  return w.gap
    ? `No speech, ${Math.round(w.e - w.s)} seconds. Enter plays from it.`
    : w.t;
}

export type TranscriptState = {
  q: string;
  mi: number;
  kwOn: string;
  kwAt: Record<string, number>;
  caret: number;
  tf: boolean;
  flash: Flash | null;
};
export const initialTranscript: TranscriptState = {
  q: "",
  mi: 0,
  kwOn: "",
  kwAt: {},
  caret: 0,
  tf: false,
  flash: null,
};

type Handlers = Pick<
  LiftedVideoTranscriptProps,
  | "setQ"
  | "searchKey"
  | "textDown"
  | "textKey"
  | "textFocus"
  | "textBlur"
  | "textRef"
  | "scRef"
>;

type StaticTranscriptInput = {
  text: TranscriptText;
  keywords: readonly string[];
  clips: readonly RailClip[] | undefined;
  userId?: string | undefined;
  marks?: CaptureMarks | undefined;
  selection?: TranscriptSelection | undefined;
};

/** Prepare the overlays and unplayed runs once per transcript/interaction state.
 * The generated design styles are still the authority for every run. */
export function prepareVideoTranscript(
  input: StaticTranscriptInput,
  s: TranscriptState,
) {
  const { W, WC, VSENT } = input.text;
  const kwOcc = input.keywords.length
    ? input.keywords.map(keywordOccurrences(input.text))
    : [];
  const isKw = new Array<boolean>(W.length).fill(false);
  kwOcc.forEach((os) =>
    os.forEach(([a, b]) => {
      for (let i = a; i <= b; i++) {
        if (!W[i]?.gap) isKw[i] = true;
      }
    }),
  );
  const M = searchMatches(W, s.q);
  // A refreshed transcript can have fewer occurrences than the old one.
  const mi = M.length ? Math.min(Math.max(s.mi, 0), M.length - 1) : 0;
  const mIdx = new Array<number>(W.length).fill(0);
  M.forEach(([a, b], k) => {
    for (let i = a; i <= b; i++) mIdx[i] = Math.max(mIdx[i]!, k === mi ? 2 : 1);
  });
  const lgOf = loggedWords(W, input.clips, input.userId);
  const highlight = captureHighlight(W, input.marks, input.selection);
  const designFor = (playing: boolean, playW: number) =>
    code(
      { playing, tf: s.tf, caret: s.caret },
      W,
      WC,
      s.flash,
      playW,
      mIdx,
      isKw,
      lgOf,
      VSENT,
      highlight,
    );
  const d = designFor(false, -1);
  const ranges = d.chunkify(CHUNK_MIN);
  const indexes = ranges.map((c) =>
    Array.from({ length: c.last - c.first + 1 }, (_, i) => c.first + i),
  );
  type Chunk = { time: string; runs: Run[] };
  // Made when first drawn, then kept, so an unchanged chunk keeps its identity.
  const made: Chunk[] = [];
  const chunk = (i: number) =>
    (made[i] ??= {
      time: d.fmtShort(ranges[i]!.s),
      runs: d.runsFor(indexes[i]!),
    });
  // A playing word only affects its chunk (including spaces adjacent to it).
  // Unaffected runs keep their original character offsets and object identity.
  let all: Chunk[] | undefined;
  const chunksAt = (playW: number, words = Infinity) => {
    const drawn =
      words === Infinity
        ? (all ??= ranges.map((_, i) => chunk(i)))
        : ranges.filter((c) => c.first < words).map((_, i) => chunk(i));
    if (playW < 0) return drawn;
    const i = ranges.findIndex((c) => c.first <= playW && playW <= c.last);
    if (i < 0 || i >= drawn.length) return drawn;
    const active = designFor(true, playW);
    const result = drawn.slice();
    result[i] = { ...chunk(i), runs: active.runsFor(indexes[i]!) };
    return result;
  };
  const hits = input.keywords
    .map((label, k) => ({ label, os: kwOcc[k]! }))
    .filter((x) => x.os.length);
  const none = input.keywords.filter((_, k) => !kwOcc[k]!.length);
  return { M, mi, hits, none, d, chunksAt };
}

/** The lifted column's values for a loaded transcript. */
export function videoTranscriptValues(
  input: StaticTranscriptInput & {
    /** The playhead, in seconds, and whether the player is playing. */
    ph: number;
    playing: boolean;
  },
  s: TranscriptState,
  actions: Handlers & {
    jump(
      range: [number, number],
      patch: Partial<TranscriptState>,
      message: string,
    ): void;
    jumpMatch(
      range: [number, number],
      patch: Partial<TranscriptState>,
      message: string,
    ): void;
  },
  prepared = prepareVideoTranscript(input, s),
  /** Draw only the paragraphs that start within this many words. */
  words = Infinity,
): LiftedVideoTranscriptProps {
  const { M, mi, hits, none, d, chunksAt } = prepared;
  const chunks = chunksAt(
    input.playing ? wordAtTime(input.text, input.ph) : -1,
    words,
  );
  const goMatch = (step: number) => {
    if (!M.length) return;
    const next = (mi + step + M.length) % M.length;
    actions.jumpMatch(
      M[next]!,
      { mi: next },
      `Match ${next + 1} of ${M.length}`,
    );
  };
  return {
    ...actions,
    q: s.q,
    searchPh: "Search transcript",
    matchLabel: s.q.trim()
      ? M.length
        ? `${mi + 1} of ${M.length}`
        : "None"
      : "",
    noMatches: !M.length,
    navBtn: M.length ? d.NAV_ON : d.NAV_OFF,
    prevMatch: () => goMatch(-1),
    nextMatch: () => goMatch(1),
    searchKey: (event) => {
      if (event.key !== "Enter" || event.nativeEvent.isComposing)
        return actions.searchKey?.(event);
      event.preventDefault();
      goMatch(event.shiftKey ? -1 : 1);
    },
    isArticle: false,
    showImgs: false,
    toggleImgs: () => undefined,
    blocks: [],
    isVideo: true,
    kwChips: hits.map(({ label, os }) => {
      const on = s.kwOn === label;
      const at = s.kwAt[label];
      return {
        label,
        count: on && at != null ? `${at + 1}/${os.length}` : String(os.length),
        aria: `${label}, ${os.length}${os.length === 1 ? " mention" : " mentions"}. Jump to next`,
        style: d.kwStyle(on),
        jump: () => {
          const nx = at == null || !on ? 0 : (at + 1) % os.length;
          actions.jump(
            os[nx]!,
            { kwOn: label, kwAt: { ...s.kwAt, [label]: nx } },
            `${label}, ${nx + 1} of ${os.length}`,
          );
        },
      };
    }),
    kwRest: none.length ? `+${none.length} no hits` : "",
    kwRestNames: `No hits here: ${none.join(", ")}`,
    chunks,
    textAria:
      "Transcript. Drag to select whole words. Arrow keys move by word, Shift with arrows selects. Escape clears.",
  };
}

/** Preserve canonical token/cue identities, including split display tokens. */
export function selectionFromCaptureWords(
  transcript: NormalizedTranscript,
  text: TranscriptText,
  anchor: number,
  focus: number,
  durationMs?: number,
) {
  const a = text.W[anchor]?.boundary;
  const b = text.W[focus]?.boundary;
  if (!a || !b) return undefined;
  const selection = deriveTranscriptSelection({
    transcript,
    anchor: a,
    focus: b,
  });
  if (
    durationMs !== undefined &&
    (!Number.isSafeInteger(durationMs) ||
      durationMs <= 0 ||
      selection.transcriptEndMs > durationMs)
  )
    return undefined;
  return selection;
}

/** Only complete ordered marks highlight a range; gaps are not speech evidence. */
export function captureHighlight(
  words: readonly Word[],
  marks?: CaptureMarks,
  selection?: TranscriptSelection | undefined,
): [number, number] | null {
  if (
    marks?.inMs === undefined ||
    marks.outMs === undefined ||
    marks.outMs <= marks.inMs
  )
    return null;
  // Words picked from a caption share its range, so go by the words.
  const tokenAt = (id: string | undefined) => (word: Word) =>
    id !== undefined && word.boundary?.tokenId === id;
  const first = words.findIndex(tokenAt(selection?.firstTokenId));
  const last = words.findLastIndex(tokenAt(selection?.lastTokenId));
  if (first >= 0 && last >= first) return [first, last];
  const hits = words.flatMap((word, index) =>
    !word.gap &&
    Math.round(word.e * 1000) > marks.inMs! &&
    Math.round(word.s * 1000) < marks.outMs!
      ? [index]
      : [],
  );
  return hits.length ? [hits[0]!, hits[hits.length - 1]!] : null;
}
