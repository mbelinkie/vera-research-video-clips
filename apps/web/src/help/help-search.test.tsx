import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

import { HelpBlocks, keyLabel } from "./help-article.tsx";
import {
  helpExcerpt,
  helpIndex,
  markWords,
  searchHelp,
} from "./help-search.ts";
import type { HelpPage } from "./help-text.ts";
import { forWork } from "./work-width.ts";

vi.mock("./help-article.css", () => ({}));
vi.mock("./help-panel.css", () => ({}));
const { List } = await import("./help-panel.tsx");
const { help } = await import("./help-state.ts");

const page = (id: string, more: Partial<HelpPage> = {}): HelpPage => ({
  id,
  title: `Page ${id}`,
  summary: `About ${id}`,
  area: "research",
  kind: "page",
  order: 1,
  screens: {},
  related: [],
  search: "",
  blocks: [{ kind: "text", text: ["Words"] }],
  ...more,
});
const pages = [
  page("clips", {
    title: "Save a clip",
    search: "excerpt",
    blocks: [
      {
        kind: "text",
        text: ["Press ", { b: "Log clip" }, " or ", { key: "C" }],
      },
      {
        kind: "feature",
        id: "find",
        title: "Find words",
        blocks: [{ kind: "text", text: ["Search a transcript."] }],
      },
    ],
  }),
  page("other", {
    blocks: [{ kind: "text", text: ["You can clip a quote too."] }],
  }),
];

it("puts a title match first, and needs every word", () => {
  const index = helpIndex(pages);
  const ids = (query: string) =>
    searchHelp(index, query).map(({ page, feature }) => feature ?? page);
  expect(ids("clip")).toEqual(["clips", "other"]);
  expect(ids("  CLI ")).toEqual(["clips", "other"]);
  expect(ids("clip quote")).toEqual(["other"]);
  expect(ids("excerpt")).toEqual(["clips"]);
  expect(ids("transcript")).toEqual(["find"]);
  // The start of a word only, and never a search pattern.
  expect(ids("lip")).toEqual([]);
  expect(ids(".*")).toEqual([]);
  expect(ids("(")).toEqual([]);
  expect(ids(" ")).toEqual([]);
});

it("takes any punctuation as it is typed", () => {
  const [entry] = helpIndex([
    page("signs", {
      blocks: [{ kind: "text", text: ["What's new: sign-in, by e-mail."] }],
    }),
  ]);
  for (const query of ["what's", "sign-in", "e-mail", "sign-in,"]) {
    expect(searchHelp([entry!], query), query).toEqual([entry]);
    expect(helpExcerpt(entry!, query)).toBe(entry!.summary);
    expect(
      markWords(entry!.text, query).filter(({ hit }) => hit),
      query,
    ).toHaveLength(1);
  }
  // A sign is itself, never a pattern: "s.gn" does not find "sign".
  expect(searchHelp([entry!], "s.gn")).toEqual([]);
  for (let code = 33; code < 127; code++)
    for (const query of [
      String.fromCharCode(code),
      `a${String.fromCharCode(code)}b`,
    ]) {
      expect(() => searchHelp([entry!], query), query).not.toThrow();
      expect(() => helpExcerpt(entry!, query), query).not.toThrow();
      expect(() => markWords(entry!.text, query), query).not.toThrow();
    }
});

it("marks the words it found and cuts long text around them", () => {
  expect(markWords("Clip, then eclipse a clip", "clip")).toEqual([
    { text: "Clip", hit: true },
    { text: ", then eclipse a ", hit: false },
    { text: "clip", hit: true },
  ]);
  const long = `${"before ".repeat(20)}needle ${"after ".repeat(30)}`.trim();
  const [entry] = helpIndex([
    page("long", { blocks: [{ kind: "text", text: [long] }] }),
  ]);
  const cut = helpExcerpt(entry!, "needle");
  expect(cut).toMatch(/^…before.*needle after.*…$/u);
  expect(cut.length).toBeLessThan(130);
  expect(helpExcerpt(entry!, "long")).toBe("About long");
});

it("shows a Mac's keys on a Mac", () => {
  expect(keyLabel("Mod+Shift+F", true)).toBe("⌘⇧F");
  expect(keyLabel("Mod+Shift+F", false)).toBe("Ctrl+Shift+F");
  const blocks = [{ kind: "text" as const, text: [{ key: "Mod+F" }] }];
  expect(renderToStaticMarkup(<HelpBlocks blocks={blocks} mac />)).toBe(
    "<p><kbd>⌘F</kbd></p>",
  );
  expect(renderToStaticMarkup(<HelpBlocks blocks={blocks} />)).toBe(
    '<p><kbd data-mac="⌘F">Ctrl+F</kbd></p>',
  );
});

it("treats help text as text, never as HTML", () => {
  const html = renderToStaticMarkup(
    <HelpBlocks
      blocks={[{ kind: "text", text: ["<img src=x onerror=alert(1)>"] }]}
    />,
  );
  expect(html).toBe("<p>&lt;img src=x onerror=alert(1)&gt;</p>");
});

it("offers Authoring's help only to someone who can open Authoring", () => {
  const all = [page("research-page"), page("writing", { area: "authoring" })];
  const list = (authoring: boolean) =>
    renderToStaticMarkup(
      <List
        pages={all.filter(({ area }) => authoring || area === "research")}
        state={help.now()}
        authoring={authoring}
      />,
    );
  expect(list(false)).not.toMatch(/Authoring|writing/u);
  expect(list(true)).toContain("Looking for Authoring help?");
});

it("counts the panel's width in both ways to write a width rule", () => {
  const query = "(max-width: 1024px)";
  expect(forWork(query, 0)).toBe(query);
  expect(forWork(query, 340)).toBe("(max-width: 1364px)");
  expect(forWork("(width <= 900px), (height <= 760px)", 320)).toBe(
    "(width <= 1220px), (height <= 760px)",
  );
  expect(forWork("(min-width: 600px)", 320)).toBe("(min-width: 920px)");
  expect(forWork("(prefers-reduced-motion: reduce)", 320)).toBe(
    "(prefers-reduced-motion: reduce)",
  );
});
