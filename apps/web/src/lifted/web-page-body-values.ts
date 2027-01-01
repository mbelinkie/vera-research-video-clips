/**
 * The lifted web page body's template values (RS-DF-15, #258): Capture Frame
 * r13's article column and rail (web-page-body.generated.tsx), made from the
 * source's real clean text and logged quotes with the design's own code: its
 * run styles (keywords, search matches, logged underlines, caret, flash), its
 * keyword chips, its rail cards and its body grid. The design builds the same
 * values in `renderVals` (Capture Frame r13 lines 316–345, 386–451).
 *
 * The text is never rewritten. Each run carries its offset in the clean text
 * (`data-c`) and the text's own characters between its words, so a selection
 * maps back to an exact slice of the clean text.
 */
import {
  createElement,
  Fragment,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";

import { findExactQuoteSpan } from "../quote-spans.ts";
import { canEditLibraryQuote } from "../source-action-guards.ts";
import { liftedCode as bodyCode } from "./web-page-body-code.generated.ts";
import type { LiftedWebPageBodyProps } from "./web-page-body.generated.tsx";
import { liftedCode as railCode } from "./video-rail-list-code.generated.ts";
import { liftedCode as textCode } from "./video-transcript-code.generated.ts";
import { shortDate } from "./video-rail-list-values.ts";
import {
  norm,
  occ,
  searchMatches,
  type TranscriptState,
  type Word,
} from "./video-transcript-values.ts";
import {
  articleByline,
  webPageQuotes,
  webPageTitle,
  type WebPageQuote,
} from "./web-page-article-values.ts";

type Run = { c: number; t: string; st: string };
type TextCode = {
  runsFor(indexes: number[]): Run[];
  kwStyle(on: boolean): string;
  NAV_ON: string;
  NAV_OFF: string;
};
type RailCode = {
  cardStyle(values: {
    s: { listFlash: string };
    l: { id: string };
    isPl: boolean;
  }): string;
  textStyle(values: { video: boolean; longT: boolean; ex: boolean }): string;
  swatch(quote: { mine: boolean }): string;
};
const rail = railCode() as unknown as RailCode;

/** The clean text as the design's words: offsets, and paragraphs. */
export type ArticleWords = {
  W: Word[];
  WC: number[];
  /** Each paragraph's word indexes; a blank line starts a paragraph. */
  paragraphs: number[][];
};

export function articleWords(text: string): ArticleWords {
  const W: Word[] = [];
  const WC: number[] = [];
  const paragraphs: number[][] = [];
  let end = 0;
  for (const match of text.matchAll(/\S+/g)) {
    const at = match.index;
    if (!paragraphs.length || /\n[^\S\n]*\n/.test(text.slice(end, at)))
      paragraphs.push([]);
    paragraphs[paragraphs.length - 1]!.push(W.length);
    W.push({ t: match[0], n: norm(match[0]), s: 0, e: 0 });
    WC.push(at);
    end = at + match[0].length;
  }
  return { W, WC, paragraphs };
}

/** The words a span of the clean text touches, as the design's `[a, b]`. */
export function wordsOf(
  words: ArticleWords,
  span: { start: number; end: number },
): [number, number] | undefined {
  const ids = words.W.flatMap((w, i) =>
    words.WC[i]! < span.end && words.WC[i]! + w.t.length > span.start
      ? [i]
      : [],
  );
  return ids.length ? [ids[0]!, ids[ids.length - 1]!] : undefined;
}

/**
 * The whole words a selection from `start` to `end` touches (the design's
 * "Drag to select whole words"), or undefined when it holds no word.
 */
export function snapToWords(
  words: ArticleWords,
  start: number,
  end: number,
): [number, number] | undefined {
  const [from, to] = start <= end ? [start, end] : [end, start];
  const range = wordsOf(words, { start: from, end: to });
  return range && to > from ? range : undefined;
}

/** Words `a`..`b` (either order) as an exact span of the clean text. */
export function spanOf(words: ArticleWords, a: number, b: number) {
  const [first, last] = a <= b ? [a, b] : [b, a];
  return {
    start: words.WC[first]!,
    end: words.WC[last]! + words.W[last]!.t.length,
  };
}

/**
 * The design's runs, but carrying the text's own characters between words:
 * each run reaches the next one, and the last reaches `end`, the end of its
 * paragraph's last word.
 */
export function exactRuns(text: string, runs: readonly Run[], end: number) {
  return runs.map((run, index) => ({
    ...run,
    t: text.slice(run.c, runs[index + 1]?.c ?? end),
  }));
}

/** Text where the design has literal text: no interpolation span. */
const literal = (text: string) => createElement(Fragment, null, text);

export type ArticleState = Pick<
  TranscriptState,
  "q" | "mi" | "kwOn" | "kwAt" | "caret" | "tf" | "flash"
> & { open: Record<string, boolean>; showImgs: boolean };

export const initialArticle: ArticleState = {
  q: "",
  mi: 0,
  kwOn: "",
  kwAt: {},
  caret: 0,
  tf: false,
  flash: null,
  open: {},
  showImgs: false,
};

export type BodyData = {
  source: import("@research-video/contracts").LibrarySource;
  text: string;
  words: ArticleWords;
  quotes: readonly WebPageQuote[];
  /** The project's keyword labels, in the project's order. */
  keywords: readonly string[];
  userId?: string | undefined;
  memberName(id: string): string;
  /** The exact selection waiting to be logged, if any. */
  selection?: { start: number; end: number } | undefined;
  compact: boolean;
  /** Why the logged quotes could not be read, if they could not. */
  quotesError?: string | undefined;
  /** Optional write grant for the per-card person editor. */
  canEditQuotedPerson?: boolean | undefined;
};

export type BodyActions = Pick<
  LiftedWebPageBodyProps,
  | "setQ"
  | "searchKey"
  | "textDown"
  | "textKey"
  | "textFocus"
  | "textBlur"
  | "textRef"
  | "scRef"
  | "listRef"
  | "toggleImgs"
  | "tools"
> & {
  articleImage?(
    image: { url: string; caption: string; after: number },
    index: number,
  ): ReactNode;
  jump(
    range: [number, number],
    patch: Partial<ArticleState>,
    say: string,
  ): void;
  openQuote(quote: WebPageQuote, range: [number, number] | undefined): void;
  editQuotedPerson?(quote: WebPageQuote): void;
  toggle(id: string): void;
};

const newestFirst = (a: WebPageQuote, b: WebPageQuote) =>
  a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0;

export function webPageBodyValues(
  data: BodyData,
  s: ArticleState,
  actions: BodyActions,
): LiftedWebPageBodyProps {
  const { W, WC, paragraphs } = data.words;
  const quotes = webPageQuotes(data.source, data.quotes);
  const spans = new Map(
    quotes.map((quote) => {
      const span = findExactQuoteSpan(data.text, quote.content);
      return [quote.id, span && wordsOf(data.words, span)] as const;
    }),
  );
  const mine = (quote: WebPageQuote) =>
    data.userId !== undefined && quote.createdBy === data.userId;
  const lgOf = new Array<{ mine: boolean } | null>(W.length).fill(null);
  for (const quote of quotes) {
    const range = spans.get(quote.id);
    const l = { mine: mine(quote) };
    if (range)
      for (let i = range[0]; i <= range[1]; i++)
        if (!lgOf[i] || l.mine) lgOf[i] = l;
  }
  const kwOcc = data.keywords.map((label) => occ(W, label));
  const isKw = new Array<boolean>(W.length).fill(false);
  kwOcc.forEach((os) =>
    os.forEach(([a, b]) => {
      for (let i = a; i <= b; i++) isKw[i] = true;
    }),
  );
  const M = searchMatches(W, s.q);
  const mIdx = new Array<number>(W.length).fill(0);
  M.forEach(([a, b], k) => {
    for (let i = a; i <= b; i++) mIdx[i] = k === s.mi ? 2 : 1;
  });
  const hl = data.selection && wordsOf(data.words, data.selection);
  const d = textCode(
    { playing: false, tf: s.tf, caret: s.caret },
    W,
    WC,
    hl ?? null,
    s.flash,
    -1,
    mIdx,
    isKw,
    lgOf,
    [],
  ) as unknown as TextCode;
  const goMatch = (step: number) => {
    if (!M.length) return;
    const mi = (s.mi + step + M.length) % M.length;
    actions.jump(M[mi]!, { mi }, `Match ${mi + 1} of ${M.length}`);
  };
  const hits = data.keywords
    .map((label, k) => ({ label, os: kwOcc[k]! }))
    .filter((x) => x.os.length);
  const none = data.keywords.filter((_, k) => !kwOcc[k]!.length);
  const design = bodyCode(false, data.compact, false) as unknown as {
    rail: number;
    bodyGrid(rail: number): string;
  };
  const sorted = quotes.slice().sort(newestFirst);
  const extraction =
    "extraction" in data.source.details
      ? data.source.details.extraction
      : undefined;
  const images = extraction?.status === "ready" ? extraction.images : undefined;
  const blocks: Array<LiftedWebPageBodyProps["blocks"][number]> = [];
  const remaining = s.showImgs
    ? (images ?? [])
        .map((image, index) => ({ image, index }))
        .sort((a, b) => a.image.after - b.image.after)
    : [];
  const addImages = (end: number) => {
    while (remaining.length && remaining[0]!.image.after <= end) {
      const { image, index } = remaining.shift()!;
      blocks.push({
        isP: false,
        isFig: true,
        cap: actions.articleImage?.(image, index) ?? image.caption,
        runs: [],
      });
    }
  };
  for (const idx of paragraphs) {
    const end = spanOf(data.words, idx[0]!, idx[idx.length - 1]!).end;
    blocks.push({
      isP: true,
      isFig: false,
      cap: "",
      runs: exactRuns(data.text, d.runsFor(idx), end),
    });
    addImages(end);
  }
  addImages(Infinity);
  return {
    ...actions,
    q: s.q,
    searchPh: "Search this page",
    matchLabel: s.q.trim()
      ? M.length
        ? `${s.mi + 1} of ${M.length}`
        : "None"
      : "",
    noMatches: !M.length,
    navBtn: M.length ? d.NAV_ON : d.NAV_OFF,
    prevMatch: () => goMatch(-1),
    nextMatch: () => goMatch(1),
    searchKey: (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key !== "Enter") return actions.searchKey?.(event);
      event.preventDefault();
      goMatch(event.shiftKey ? -1 : 1);
    },
    isArticle: true,
    showImgs: s.showImgs,
    showImgsLabel: literal(
      images ? `Show images (${images.length})` : "Show images",
    ),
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
    articleTitle: literal(webPageTitle(data.source)),
    articleByline: literal(articleByline(data.source)),
    blocks,
    textAria:
      "Article text. Drag to select whole words. Arrow keys move by word, Shift with arrows selects. Escape clears.",
    textDown: actions.textDown as (event: MouseEvent<HTMLDivElement>) => void,
    listHead: `Logged on this page (${sorted.length})`,
    status: data.quotesError ?? "",
    hasLast: false,
    viewLibLabel: "View in Library",
    viewInLib: () => undefined,
    orderNote: data.quotesError ? "" : "Newest first",
    logged: sorted.map((quote) => {
      const { speaker, speakerTitle, text } = quote.content;
      const who = [speaker, speakerTitle].filter(Boolean).join(", ");
      const by = mine(quote) ? "You" : data.memberName(quote.createdBy);
      const date = shortDate(quote.createdAt);
      const long = text.length > 200;
      const ex = Boolean(s.open[quote.id]);
      const open = () => actions.openQuote(quote, spans.get(quote.id));
      const editPerson = actions.editQuotedPerson;
      const personAction =
        !data.quotesError &&
        editPerson &&
        canEditLibraryQuote(
          data.canEditQuotedPerson === true,
          quote,
          data.source,
        )
          ? createElement(
              "button",
              {
                type: "button",
                className: "article-quote-person-action",
                onClick: () => editPerson(quote),
              },
              speaker?.trim() ? "Edit quoted person" : "Add quoted person",
            )
          : null;
      return {
        id: quote.id,
        text,
        meta: [who, by, date].filter(Boolean).join(" · "),
        hasRange: false,
        range: "",
        playGlyph: "▶",
        aria: `Quote, logged by ${by}, ${date}: ${text.slice(0, 90)}. Enter shows it in the text.`,
        open,
        personAction,
        key: (event: KeyboardEvent<HTMLDivElement>) => {
          if (event.target !== event.currentTarget) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            open();
          }
        },
        cardStyle: rail.cardStyle({
          s: { listFlash: "" },
          l: quote,
          isPl: false,
        }),
        long,
        expanded: ex ? "true" : "false",
        toggleLabel: ex ? "Show less" : "Show all",
        toggle: () => actions.toggle(quote.id),
        textStyle: rail.textStyle({ video: false, longT: long, ex }),
        swatch: rail.swatch({ mine: mine(quote) }),
      };
    }),
    picsHead: literal("Pictures"),
    pics: [],
    bodyGrid: design.bodyGrid(design.rail),
    videoText: null,
    player: null,
    moments: null,
  };
}
