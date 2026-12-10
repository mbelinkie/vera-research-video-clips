import type { LibrarySource } from "@research-video/contracts";
import { createElement, isValidElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { selectionQuote } from "../quote-spans.ts";
import {
  articleByline,
  articleRuns,
  webPageArticleValues,
  type WebPageQuote,
} from "./web-page-article-values.ts";
import { LiftedWebPageArticle } from "./web-page-article.generated.tsx";

const text = "First  line.\nLiteral <strong>markup</strong>\tEnd. 🌳";

const source: LibrarySource = {
  id: "source-a",
  projectId: "project-a",
  kind: "web_page",
  version: 1,
  bibliography: {
    title: { value: "Actual title" },
    authors: { value: ["First author", "Second author"] },
    publication: { value: "Actual publication" },
    date: { value: "2026-11-19" },
  },
  details: { extraction: { status: "ready", text } },
};

function quote(id: string, content: WebPageQuote["content"]): WebPageQuote {
  return {
    id,
    sourceId: source.id,
    projectId: source.projectId,
    kind: "quote",
    content,
    createdBy: "author-a",
    createdAt: "2026-11-19T00:00:00Z",
    updatedAt: "2026-11-19T00:00:00Z",
    version: 1,
    notes: "",
    topics: [],
  };
}

describe("real article display projection", () => {
  it("never normalizes text or duplicates an overlapping saved quote", () => {
    const a = quote("a", selectionQuote(text, 0, 17));
    const b = quote("b", selectionQuote(text, 7, 30));
    const runs = articleRuns(text, [a, b], "b");
    expect(runs.map((r) => r.text).join("")).toBe(text);
    expect(runs.map((r) => [r.start, r.end, r.quoteIds, r.active])).toEqual([
      [0, 7, ["a"], false],
      [7, 17, ["a", "b"], true],
      [17, 30, ["b"], true],
      [30, text.length, [], false],
    ]);
  });

  it("refuses ambiguous matches and uses real context to distinguish repeats", () => {
    const repeated = "One repeat; Two repeat.";
    expect(
      articleRuns(repeated, [quote("q", { text: "repeat" })], "q"),
    ).toEqual([
      {
        start: 0,
        end: repeated.length,
        text: repeated,
        quoteIds: [],
        active: false,
      },
    ]);
    const start = repeated.lastIndexOf("repeat");
    const runs = articleRuns(
      repeated,
      [quote("q", selectionQuote(repeated, start, start + 6))],
      "q",
    );
    expect(runs.filter((r) => r.active).map((r) => r.start)).toEqual([start]);
  });

  it("supports empty and unmatched text and preserves Unicode", () => {
    expect(articleRuns("", [])).toEqual([]);
    const unicode = "🌳  quote\n";
    expect(articleRuns(unicode, [quote("q", { text: "missing" })])).toEqual([
      {
        start: 0,
        end: unicode.length,
        text: unicode,
        quoteIds: [],
        active: false,
      },
    ]);
    expect(articleRuns(unicode, [quote("q", { text: "🌳" })])[0]).toMatchObject(
      {
        start: 0,
        end: 2,
        text: "🌳",
        quoteIds: ["q"],
      },
    );
  });

  it("builds the generated document from real scoped values and literal marks", () => {
    const saved = quote("mine", selectionQuote(text, 0, 17));
    const selected = {
      ...quote("selected", selectionQuote(text, 7, 30)),
      createdBy: "other",
    };
    const foreign = {
      ...quote("foreign", { text: "End." }),
      sourceId: "another-source",
    };
    const wrongProject = {
      ...quote("wrong-project", { text: "🌳" }),
      projectId: "another-project",
    };
    const values = webPageArticleValues({
      source,
      quotes: [saved, saved, foreign, wrongProject],
      selectedQuote: selected,
      userId: saved.createdBy,
    });
    expect(values.articleTitle).toBe("Actual title");
    expect(values.articleByline).toBe(
      "First author, Second author · Actual publication · 2026-11-19",
    );
    expect(values.blocks).toHaveLength(1);
    const block = values.blocks[0]!;
    expect(block.isFig).toBe(false);
    expect(
      block.runs
        .map((r) =>
          isValidElement<{ children: string }>(r.t) ? r.t.props.children : r.t,
        )
        .join(""),
    ).toBe(text);
    expect(block.runs.map((r) => r.c)).toEqual([0, 7, 17, 30]);
    expect(block.runs[0]?.st).toContain("border-bottom:2px solid");
    expect(block.runs[2]?.st).toContain("border-bottom:2px dotted");
    const html = renderToStaticMarkup(
      createElement(LiftedWebPageArticle, values),
    );
    expect(html).toContain('data-quote-ids="mine selected"');
    expect(html).toContain('data-active-quote="true"');
    expect(html).toContain("&lt;strong&gt;");
    expect(html).not.toContain("<strong>");
    expect(html).not.toContain("foreign");
    expect(html).not.toContain("wrong-project");
    expect(html).not.toContain("article picture");
    expect(html).not.toContain("The block where the shade came back");
  });

  it("does not fabricate metadata, extraction or foreign selected highlights", () => {
    const missing = { ...source, bibliography: {}, details: {} };
    expect(articleByline(missing)).toBe("");
    expect(webPageArticleValues({ source: missing, quotes: [] })).toMatchObject(
      {
        articleTitle: "Web page",
        articleByline: "",
        blocks: [],
      },
    );
    const local = quote("q", { text: "End." });
    const foreign = { ...local, sourceId: "other" };
    const html = renderToStaticMarkup(
      createElement(
        LiftedWebPageArticle,
        webPageArticleValues({
          source,
          quotes: [local],
          selectedQuote: foreign,
        }),
      ),
    );
    expect(html).toContain('data-quote-ids="q"');
    expect(html).not.toContain("data-active-quote");
  });
});
