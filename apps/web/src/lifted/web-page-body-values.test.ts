import { createElement, isValidElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { LibraryItem, LibrarySource } from "@research-video/contracts";
import { occ, searchMatches } from "./video-transcript-values.ts";
import { LiftedWebPageBody } from "./web-page-body.generated.tsx";

import {
  articleWords,
  initialArticle,
  snapToWords,
  spanOf,
  webPageBodyValues,
  wordsOf,
  type BodyActions,
} from "./web-page-body-values.ts";

const projectId = "11111111-1111-4111-8111-111111111111";
const sourceId = "22222222-2222-4222-8222-222222222222";
const me = "33333333-3333-4333-8333-333333333333";
const maya = "44444444-4444-4444-8444-444444444444";

const text =
  "On Fairmount Street, the  pavement was hot.\nThe bus shelter was empty.\n\n" +
  "“Shade is infrastructure,” she said. The council listened.";

const source = {
  id: sourceId,
  projectId,
  kind: "web_page",
  bibliography: {
    title: { value: "The block", state: "confirmed" },
    authors: { value: ["Priya Natarajan"], state: "confirmed" },
    publication: { value: "Heat Island Weekly", state: "confirmed" },
    date: { value: "12 Aug 2026", state: "confirmed" },
  },
  details: { extraction: { status: "ready", text } },
} as unknown as LibrarySource;

const quote = (
  id: string,
  body: string,
  createdBy: string,
  createdAt: string,
  extra: Record<string, string> = {},
) =>
  ({
    id,
    projectId,
    sourceId,
    kind: "quote",
    createdBy,
    createdAt,
    content: { text: body, ...extra },
  }) as unknown as Extract<LibraryItem, { kind: "quote" }>;

const actions: BodyActions = {
  jump: () => undefined,
  openQuote: () => undefined,
  toggle: () => undefined,
  setQ: () => undefined,
  searchKey: () => undefined,
  textDown: () => undefined,
  textKey: () => undefined,
  textFocus: () => undefined,
  textBlur: () => undefined,
  textRef: null,
  scRef: null,
  listRef: null,
  toggleImgs: () => undefined,
  tools: null,
};

const values = (
  over: Partial<Parameters<typeof webPageBodyValues>[0]> = {},
  bodyActions: BodyActions = actions,
) =>
  webPageBodyValues(
    {
      source,
      text,
      words: articleWords(text),
      quotes: [
        quote("q1", "the  pavement was hot.", maya, "2026-11-17T16:05:00Z"),
        quote(
          "q2",
          "“Shade is infrastructure,” she said.",
          me,
          "2026-11-19T15:30:00Z",
          {
            speaker: "Marisol Vega",
          },
        ),
      ],
      keywords: ["Heat island", "Pavement", "Bus shelter", "Council"],
      userId: me,
      memberName: (id) => (id === maya ? "Maya Chen" : ""),
      compact: false,
      ...over,
    },
    initialArticle,
    bodyActions,
  );

describe("web page body values", () => {
  it("shares Unicode word matching without rewriting article text or offsets", () => {
    const raw = "Привет, мир  привет!\nCafe\u0301 café";
    const words = articleWords(raw);
    expect(searchMatches(words.W, "прив")).toEqual([
      [0, 0],
      [2, 2],
    ]);
    expect(searchMatches(words.W, "café")).toEqual([
      [3, 3],
      [4, 4],
    ]);
    expect(occ(words.W, "привет")).toEqual([
      [0, 0],
      [2, 2],
    ]);
    expect(occ(words.W, "прив")).toEqual([]);
    for (const [i, word] of words.W.entries())
      expect(raw.slice(words.WC[i], words.WC[i]! + word.t.length)).toBe(word.t);
  });

  it("splits paragraphs on blank lines and keeps every word's offset", () => {
    const words = articleWords(text);
    expect(words.paragraphs.map((p) => p.length)).toEqual([12, 8]);
    for (const [i, w] of words.W.entries())
      expect(text.slice(words.WC[i], words.WC[i]! + w.t.length)).toBe(w.t);
    const span = {
      start: text.indexOf("pavement"),
      end: text.indexOf("hot.") + 4,
    };
    expect(spanOf(words, 6, 4)).toEqual(span);
    expect(
      wordsOf(words, { start: span.start + 2, end: span.end - 1 }),
    ).toEqual([4, 6]);
  });

  it("snaps a selection to whole words, either way round", () => {
    const words = articleWords(text);
    const at = text.indexOf("avement");
    expect(snapToWords(words, at, at + 10)).toEqual([4, 5]);
    expect(snapToWords(words, at + 10, at)).toEqual([4, 5]);
    // Only the space between two words: no word.
    expect(snapToWords(words, at + 7, at + 8)).toBeUndefined();
    expect(snapToWords(words, at, at)).toBeUndefined();
  });

  it("renders each paragraph's runs as the exact clean text", () => {
    const { blocks } = values();
    const paragraphs = text.split("\n\n");
    expect(blocks.map((b) => b.runs.map((r) => r.t).join(""))).toEqual(
      paragraphs,
    );
    for (const block of blocks)
      for (const run of block.runs)
        expect(text.slice(Number(run.c)).startsWith(String(run.t))).toBe(true);
  });

  it("keeps a plain paragraph's own spacing to its last character", () => {
    const plain = "First  line.\nLiteral <b>x</b> end.";
    const v = values({
      source: {
        ...source,
        details: { extraction: { status: "ready", text: plain } },
      } as LibrarySource,
      text: plain,
      words: articleWords(plain),
      quotes: [],
    });
    expect(v.blocks.map((b) => b.runs.map((r) => r.t).join(""))).toEqual([
      plain,
    ]);
  });

  it("underlines logged quotes, mine in gold, and bolds keywords", () => {
    const runs = values().blocks.flatMap((b) => b.runs);
    const styleOf = (word: string) =>
      runs.find((r) => String(r.t).includes(word))!.st;
    expect(styleOf("pavement")).toContain("border-bottom:2px dotted #8b929e");
    expect(styleOf("pavement")).toContain("font-weight:700");
    expect(styleOf("infrastructure")).toContain(
      "border-bottom:2px solid #c49b50",
    );
    expect(styleOf("council")).toContain("font-weight:700");
    expect(styleOf("council")).not.toContain("border-bottom");
  });

  it("lists the logged quotes newest first with who, logger and day", () => {
    const v = values();
    const day = (instant: string) =>
      new Intl.DateTimeFormat("en-GB", {
        day: "numeric",
        month: "short",
      }).format(new Date(instant));
    const marisolDay = day("2026-11-19T15:30:00Z");
    const mayaDay = day("2026-11-17T16:05:00Z");
    expect(v.listHead).toBe("Logged on this page (2)");
    expect(v.orderNote).toBe("Newest first");
    expect(v.logged.map((l) => l.meta)).toEqual([
      `Marisol Vega · You · ${marisolDay}`,
      `Maya Chen · ${mayaDay}`,
    ]);
    expect(v.logged[0]!.swatch).toContain("solid #c49b50");
    expect(v.logged[1]!.aria).toMatch(
      new RegExp(`^Quote, logged by Maya Chen, ${mayaDay}`),
    );
  });

  it("offers exact per-card person actions only for writable, readable quotes in scope", () => {
    const first = quote("q1", "Words", maya, "2026-11-17T16:05:00Z", {
      speakerTitle: "Archivist",
    });
    const second = quote("q2", "Other words", me, "2026-11-19T15:30:00Z", {
      speaker: "Marisol Vega",
    });
    const editQuotedPerson = vi.fn();
    const openQuote = vi.fn();
    const toggle = vi.fn();
    const a = { ...actions, editQuotedPerson, openQuote, toggle };
    const data = {
      canEditQuotedPerson: true,
      quotes: [
        first,
        second,
        { ...first, id: "wrong-source", sourceId: "wrong" },
        { ...first, id: "wrong-project", projectId: "wrong" },
      ],
    };
    const v = values(data, a);
    expect(v.logged.map((l) => l.id)).toEqual(["q2", "q1"]);
    expect(v.logged.map((l) => renderToStaticMarkup(l.personAction))).toEqual([
      '<button type="button" class="article-quote-person-action">Edit quoted person</button>',
      '<button type="button" class="article-quote-person-action">Add quoted person</button>',
    ]);
    for (const l of v.logged) {
      expect(isValidElement<{ onClick(): void }>(l.personAction)).toBe(true);
      if (isValidElement<{ onClick(): void }>(l.personAction))
        l.personAction.props.onClick();
    }
    expect(editQuotedPerson).toHaveBeenCalledTimes(2);
    expect(editQuotedPerson.mock.calls[0]?.[0]).toBe(second);
    expect(editQuotedPerson.mock.calls[1]?.[0]).toBe(first);
    expect(openQuote).not.toHaveBeenCalled();
    expect(toggle).not.toHaveBeenCalled();
    for (const denied of [
      values({ ...data, canEditQuotedPerson: false }, a),
      values({ ...data, canEditQuotedPerson: undefined }, a),
      values({ ...data, quotesError: "Read refused" }, a),
      values(data),
    ])
      expect(denied.logged.every((l) => l.personAction === null)).toBe(true);
  });

  it("renders the optional native button outside the quote opener and before Show all", () => {
    const longQuote = quote(
      "long",
      "x".repeat(201),
      me,
      "2026-11-19T15:30:00Z",
    );
    const data = { quotes: [longQuote] };
    const a = { ...actions, editQuotedPerson: vi.fn() };
    const render = (v: ReturnType<typeof values>) =>
      renderToStaticMarkup(createElement(LiftedWebPageBody, v));
    const without = render(values(data, a));
    const withAction = render(
      values({ ...data, canEditQuotedPerson: true }, a),
    );
    const button =
      '<button type="button" class="article-quote-person-action">Add quoted person</button>';
    expect(without).not.toContain("article-quote-person-action");
    expect(withAction).toContain(
      `</div></div>${button}<button type="button" data-f="showall"`,
    );
    expect(withAction.replace(button, "")).toBe(without);
  });

  it("names keyword hits in the project's order and counts the rest", () => {
    const v = values();
    expect(v.kwChips.map((k) => [k.label, k.count])).toEqual([
      ["Pavement", "1"],
      ["Bus shelter", "1"],
      ["Council", "1"],
    ]);
    expect(v.kwRest).toBe("+1 no hits");
  });

  it("never shows another source's quote or a picture count it does not know", () => {
    const v = values({
      quotes: [
        {
          ...quote("q3", "The bus shelter", me, "2026-11-20T00:00:00Z"),
          sourceId: "55555555-5555-4555-8555-555555555555",
        },
      ],
    });
    expect(v.logged).toEqual([]);
    expect(renderToStaticMarkup(v.showImgsLabel)).toBe("Show images");
    expect(v.toggleImgs).toBe(actions.toggleImgs);
    expect(renderToStaticMarkup(v.picsHead)).toBe("Pictures");
    expect(v.pics).toEqual([]);
  });

  it("uses the design's rail width: 380 px, 340 px compact", () => {
    expect(values().bodyGrid).toBe(
      "min-height:0;display:grid;grid-template-columns:minmax(0,1fr) 380px",
    );
    expect(values({ compact: true }).bodyGrid).toMatch(/ 340px$/);
  });
});

it("reveals saved article images without changing the text runs", () => {
  const withImages = {
    ...source,
    details: {
      extraction: {
        status: "ready",
        text,
        images: [
          { url: "https://example.org/a.png", caption: "Shelter", after: 10 },
        ],
      },
    },
  } as LibrarySource;
  const input = {
    source: withImages,
    text,
    words: articleWords(text),
    quotes: [],
    keywords: [],
    compact: false,
    memberName: () => "",
  };
  const before = webPageBodyValues(input, initialArticle, actions);
  const after = webPageBodyValues(
    input,
    { ...initialArticle, showImgs: true },
    actions,
  );
  expect(before.blocks.every((block) => !block.isFig)).toBe(true);
  expect(
    after.blocks.filter((block) => block.isFig).map((block) => block.cap),
  ).toEqual(["Shelter"]);
  expect(after.blocks.filter((block) => block.isP)).toEqual(before.blocks);
  expect(after.showImgs).toBe(true);
});
