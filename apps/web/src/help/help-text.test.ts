import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { helpFolder, helpSetting, loadHelp } from "../../help-source.ts";
import { webConfig } from "../../vite.config.ts";
import { readHelp, readHelpBlocks } from "./help-text.ts";

const samples = fileURLToPath(
  new URL("../../../../tests/fixtures/help/", import.meta.url),
);
const file = (text: string, name = "pages/one.md") => ({ name, text });
const page = (status: string, more = "", body = "Words.") =>
  `---\ntitle: One\nsummary: Short\nstatus: ${status}\n${more}---\n\n${body}\n`;

it("is off unless the setting is on or an https address", () => {
  for (const value of [undefined, "", "off", " "])
    expect(helpSetting(value)).toEqual({ on: false, address: "" });
  expect(helpSetting("on")).toEqual({ on: true, address: "" });
  expect(helpSetting("https://help.example/vera/")).toEqual({
    on: true,
    address: "https://help.example/vera",
  });
  for (const value of ["yes", "1", "http://help.example", "https://a.b/?x=1"])
    expect(() => helpSetting(value)).toThrow("VITE_RESEARCH_HELP");
});

it("builds the app without any help text while the setting is off", () => {
  expect(loadHelp(undefined)).toBeNull();
  expect(loadHelp(undefined, samples)).toBeNull();
  for (const target of ["hosted", "desktop"] as const)
    expect(
      webConfig(target, "build", false, loadHelp(undefined)).define,
    ).toEqual({
      __VERA_HELP__: "null",
      "import.meta.env.VERA_HELP_ENABLED": "false",
    });
});

it("reads every real help file", () => {
  // Throws with the file's name and the problem when one cannot be read.
  expect(() => loadHelp("on", helpFolder)).not.toThrow();
});

it("offers the matching topic first after the screen's placeholder is approved", () => {
  const folder = join(helpFolder, "pages");
  const { pages } = readHelp({
    pages: readdirSync(folder)
      .filter((name) => name.endsWith(".md"))
      .map((name) =>
        file(
          readFileSync(join(folder, name), "utf8").replace(
            /^status: placeholder$/mu,
            "status: approved",
          ),
          name,
        ),
      ),
    emptyScreens: [],
  });
  const topics = {
    projects: "projects",
    sources: "sources",
    "add-source": "add-source",
    video: "video",
    page: "web-page",
    library: "library",
    "library-item": "library-item",
    book: "book",
    pdf: "pdf",
    picture: "picture",
    sound: "sound",
    "settings-members": "settings-members",
    "settings-keywords": "settings-keywords",
    "your-settings": "your-settings",
  } as const;
  for (const screen of Object.keys(topics) as (keyof typeof topics)[]) {
    const first = pages
      .filter(
        ({ area, screens }) =>
          area === "research" && screens[screen] !== undefined,
      )
      .sort((a, b) => a.screens[screen]! - b.screens[screen]!)[0];
    expect(first?.id, screen).toBe(topics[screen]);
  }
});

it("never lets a placeholder out, even when Help is on", () => {
  expect(
    readHelp({ pages: [file(page("placeholder"))], emptyScreens: [] }),
  ).toEqual({ pages: [], emptyScreens: [] });
  const help = loadHelp("on", samples)!;
  expect(help.pages.map(({ id }) => id)).toContain("log-clip");
  expect(help.pages.map(({ id }) => id)).not.toContain("unapproved");
  expect(JSON.stringify(help)).not.toMatch(/placeholder must/iu);
  // The real folder: whatever is approved, no placeholder word is in it.
  expect(JSON.stringify(loadHelp("on", helpFolder))).not.toMatch(
    /PLACEHOLDER/u,
  );
});

it("leaves out an empty screen whose page is a placeholder", () => {
  const screen = (status: string) =>
    file(
      `---\nscreen: library-empty\nstatus: ${status}\ntitle: T\nline: L\nbutton: B\nlink: K\npage: one\n---\n`,
      "empty-screens/library.md",
    );
  const shown = (pageStatus: string, status: string) =>
    readHelp({
      pages: [file(page(pageStatus))],
      emptyScreens: [screen(status)],
    }).emptyScreens.length;
  expect(shown("approved", "approved")).toBe(1);
  expect(shown("placeholder", "approved")).toBe(0);
  expect(shown("approved", "placeholder")).toBe(0);
});

it("drops links to placeholders, and from Research to Authoring", () => {
  const help = readHelp({
    pages: [
      file(page("approved", "related: two, three, four\n")),
      file(page("placeholder"), "pages/two.md"),
      file(page("approved", "area: authoring\n"), "pages/three.md"),
      file(page("approved"), "pages/four.md"),
    ],
    emptyScreens: [],
  });
  expect(help.pages.find(({ id }) => id === "one")!.related).toEqual(["four"]);
});

it("shows changed words by changing the text file alone", () => {
  const folder = mkdtempSync(join(tmpdir(), "vera-help-"));
  try {
    cpSync(samples, folder, { recursive: true });
    writeFileSync(
      join(folder, "pages/library.md"),
      page("approved", "", "Quite different words."),
    );
    const built = webConfig("hosted", "build", false, loadHelp("on", folder));
    expect(built.define!.__VERA_HELP__).toContain("Quite different words.");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

it("reads steps, tables, notes, features and drawings", () => {
  expect(
    readHelpBlocks(
      "x",
      "Press **Go** and\n`C`.\n\n1. **One.** First\n   line\n2. **Two.** Next\n\n| A | B |\n| --- | --- |\n| c | d |\n\n> Boxed\n>\n> twice\n\n### Find it\n\nWords\n\n```drawing A button\nmain: Go | field: x / 1 of 2\n```\n\n## End\n\n- item",
    ),
  ).toEqual([
    { kind: "text", text: ["Press ", { b: "Go" }, " and ", { key: "C" }, "."] },
    {
      kind: "steps",
      items: [
        { title: ["One."], text: ["First line"] },
        { title: ["Two."], text: ["Next"] },
      ],
    },
    {
      kind: "table",
      rows: [
        [["A"], ["B"]],
        [["c"], ["d"]],
      ],
    },
    { kind: "note", paragraphs: [["Boxed"], ["twice"]] },
    {
      kind: "feature",
      id: "find-it",
      title: "Find it",
      blocks: [
        { kind: "text", text: ["Words"] },
        {
          kind: "drawing",
          label: "A button",
          rows: [
            [
              { kind: "main", text: "Go" },
              { kind: "field", text: "x / 1 of 2" },
            ],
          ],
        },
      ],
    },
    { kind: "heading", text: "End" },
    { kind: "list", items: [["item"]] },
  ]);
});

it.each([
  ["Words with no details", "must start with its details"],
  [page("ready"), "status must be placeholder or approved"],
  [page("approved", "screens: kitchen\n"), 'there is no screen "kitchen"'],
  [page("approved", "related: nowhere\n"), 'send the reader on to "nowhere"'],
  [page("approved", "colour: red\n"), 'has no use for "colour"'],
  [page("approved", "", "<b>x</b>"), "cannot read"],
  [page("approved", "", "```drawing\ntext: x\n```"), "needs words"],
  [page("approved", "", "```drawing X\nrocket: x\n```"), 'draw "rocket: x"'],
])("says what is wrong with a file (%#)", (text, problem) => {
  expect(() => readHelp({ pages: [file(text)], emptyScreens: [] })).toThrow(
    problem,
  );
});
