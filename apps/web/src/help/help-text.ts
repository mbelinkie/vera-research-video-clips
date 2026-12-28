/**
 * The help text format (#840). Pages are plain text files in /help; its
 * README explains the format to whoever writes them. This file turns one file
 * into data. It touches no files itself, so the app, the web pages and the
 * tests all read help the same way.
 */

/** Where a person can be in Research, and what the panel calls it. */
export const helpScreens = {
  projects: "Projects",
  sources: "Sources",
  "sources-empty": "An empty project",
  "add-source": "Add a source",
  video: "Watching a video",
  page: "Reading a page",
  source: "A source",
  book: "Book",
  pdf: "PDF",
  picture: "Picture",
  sound: "Sound",
  library: "Library",
  "library-empty": "An empty Library",
  "library-item": "Library item",
  settings: "Project settings",
  "settings-members": "Project settings · Members",
  "settings-keywords": "Project settings · Keywords",
  "your-settings": "Your settings",
} as const;
export type HelpScreen = keyof typeof helpScreens;

export type HelpArea = "research" | "authoring";
export type HelpInline = string | { b: string } | { key: string };
export type DrawingPart = {
  kind:
    | "paper"
    | "button"
    | "main"
    | "text"
    | "video"
    | "field"
    | "key"
    | "chip"
    | "tag"
    | "tabs";
  text: string;
};
export type HelpBlock =
  | { kind: "text"; text: HelpInline[] }
  | { kind: "heading"; text: string }
  | { kind: "steps"; items: { title: HelpInline[]; text: HelpInline[] }[] }
  | { kind: "list"; items: HelpInline[][] }
  | { kind: "table"; rows: HelpInline[][][] }
  | { kind: "note"; paragraphs: HelpInline[][] }
  | { kind: "feature"; id: string; title: string; blocks: HelpBlock[] }
  | { kind: "drawing"; label: string; rows: DrawingPart[][] };

export type HelpPage = {
  id: string;
  title: string;
  summary: string;
  area: HelpArea;
  kind: "page" | "quick-start" | "handy";
  order: number;
  screens: Partial<Record<HelpScreen, number>>;
  related: string[];
  search: string;
  blocks: HelpBlock[];
};
export type HelpEmptyScreen = {
  screen: "sources-empty" | "library-empty";
  title: string;
  line: string;
  button: string;
  link: string;
  page: string;
};
export type HelpText = {
  /** Where the web pages are, or "" while they have no address. */
  address: string;
  pages: HelpPage[];
  emptyScreens: HelpEmptyScreen[];
};
export type HelpFile = { name: string; text: string };

/** What a file needs before anyone but its writer may see it. */
type Status = "placeholder" | "approved";

function fail(file: string, problem: string): never {
  throw new Error(`help/${file}: ${problem}`);
}

function readFields(
  file: HelpFile,
  allowed: readonly string[],
): { fields: Record<string, string>; body: string } {
  const match = /^---\n([\s\S]*?)\n---(?:\n([\s\S]*))?$/u.exec(
    file.text.replace(/\r\n/gu, "\n"),
  );
  if (!match) fail(file.name, "must start with its details between --- lines");
  const fields: Record<string, string> = {};
  for (const line of match[1]!.split("\n")) {
    if (!line.trim()) continue;
    const field = /^([a-z-]+):\s*(.*)$/u.exec(line);
    if (!field) fail(file.name, `cannot read the line "${line}"`);
    const name = field[1]!;
    if (!allowed.includes(name)) fail(file.name, `has no use for "${name}"`);
    if (name in fields) fail(file.name, `says "${name}" twice`);
    fields[name] = field[2]!.trim().replace(/^(["'])(.*)\1$/u, "$2");
  }
  return { fields, body: match[2] ?? "" };
}

function need(file: HelpFile, fields: Record<string, string>, name: string) {
  return fields[name] || fail(file.name, `needs "${name}"`);
}

function readStatus(file: HelpFile, fields: Record<string, string>): Status {
  const status = need(file, fields, "status");
  if (status !== "placeholder" && status !== "approved")
    fail(file.name, `status must be placeholder or approved, not "${status}"`);
  return status;
}

const words = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((word) => word.trim())
    .filter(Boolean);

/** **bold** is a name on screen; `key` is a key. */
export function readInline(text: string): HelpInline[] {
  return text
    .split(/(\*\*.+?\*\*|`.+?`)/u)
    .filter(Boolean)
    .map((part) =>
      /^\*\*.+\*\*$/u.test(part)
        ? { b: part.slice(2, -2) }
        : /^`.+`$/u.test(part)
          ? { key: part.slice(1, -1) }
          : part,
    );
}

const drawingParts = {
  button: true,
  main: true,
  text: true,
  video: true,
  field: true,
  key: true,
  chip: true,
  tag: true,
  tabs: true,
  paper: true,
} satisfies Record<DrawingPart["kind"], true>;

function readDrawing(file: string, label: string, lines: string[]): HelpBlock {
  if (!label) fail(file, "a drawing needs words that describe it");
  const rows = lines
    .filter((line) => line.trim())
    .map((line) =>
      line.split(" | ").map((part): DrawingPart => {
        const match = /^\s*([a-z]+)(?::\s*(.*))?$/u.exec(part);
        if (!match || !Object.hasOwn(drawingParts, match[1]!))
          fail(file, `cannot draw "${part.trim()}"`);
        return {
          kind: match[1] as DrawingPart["kind"],
          text: (match[2] ?? "").trim(),
        };
      }),
    );
  if (!rows.length) fail(file, "a drawing is empty");
  return { kind: "drawing", label, rows };
}

export const helpSlug = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-|-$/gu, "");

export function readHelpBlocks(file: string, body: string): HelpBlock[] {
  const top: HelpBlock[] = [];
  // A handy feature owns what follows it, up to the next heading.
  let into = top;
  const lines = body.split("\n");
  let at = 0;
  const run = (start: RegExp) => {
    const found: string[] = [];
    while (at < lines.length && lines[at]!.trim()) {
      const line = lines[at]!;
      if (start.test(line)) found.push(line.replace(start, "").trim());
      else if (found.length)
        found[found.length - 1] += ` ${line.trim()}`; // a wrapped line
      else break;
      at++;
    }
    return found;
  };
  while (at < lines.length) {
    const line = lines[at]!;
    if (!line.trim()) {
      at++;
    } else if (line.startsWith("```")) {
      const drawing = /^```drawing(?:\s+(.*))?$/u.exec(line);
      if (!drawing) fail(file, `cannot read "${line}"`);
      const end = lines.indexOf("```", at + 1);
      if (end < 0) fail(file, "a drawing has no end");
      into.push(
        readDrawing(file, (drawing[1] ?? "").trim(), lines.slice(at + 1, end)),
      );
      at = end + 1;
    } else if (line.startsWith("### ")) {
      const title = line.slice(4).trim();
      const feature = {
        kind: "feature" as const,
        id: helpSlug(title),
        title,
        blocks: [],
      };
      top.push(feature);
      into = feature.blocks;
      at++;
    } else if (line.startsWith("## ")) {
      into = top;
      top.push({ kind: "heading", text: line.slice(3).trim() });
      at++;
    } else if (/^#|^\s*<|^!\[/u.test(line)) {
      // No page title, HTML or picture: those would need code to be safe.
      fail(file, `cannot read "${line}"`);
    } else if (/^\d+\.\s/u.test(line)) {
      into.push({
        kind: "steps",
        items: run(/^\d+\.\s+/u).map((step) => {
          const match = /^\*\*(.+?)\*\*\s*(.*)$/u.exec(step);
          if (!match) fail(file, `a step must start with **bold**: "${step}"`);
          return { title: readInline(match[1]!), text: readInline(match[2]!) };
        }),
      });
    } else if (/^[-*]\s/u.test(line)) {
      into.push({ kind: "list", items: run(/^[-*]\s+/u).map(readInline) });
    } else if (line.startsWith("|")) {
      const rows: HelpInline[][][] = [];
      for (; lines[at]?.startsWith("|"); at++) {
        const cells = lines[at]!.trim()
          .replace(/^\||\|$/gu, "")
          .split("|")
          .map((cell) => cell.trim());
        // Markdown's rule under the first row, and an empty first row.
        if (cells.every((cell) => /^:?-*:?$/u.test(cell))) continue;
        rows.push(cells.map(readInline));
      }
      into.push({ kind: "table", rows });
    } else if (line.startsWith(">")) {
      const paragraphs = [""];
      for (; lines[at]?.startsWith(">"); at++) {
        const text = lines[at]!.slice(1).trim();
        if (!text) paragraphs.push("");
        else paragraphs[paragraphs.length - 1] += ` ${text}`;
      }
      into.push({
        kind: "note",
        paragraphs: paragraphs
          .map((text) => text.trim())
          .filter(Boolean)
          .map(readInline),
      });
    } else {
      const text: string[] = [];
      while (
        at < lines.length &&
        lines[at]!.trim() &&
        !/^(?:```|#|\||>|[-*]\s|\d+\.\s)/u.test(lines[at]!)
      )
        text.push(lines[at++]!.trim());
      if (!text.length) fail(file, `cannot read "${line}"`);
      into.push({ kind: "text", text: readInline(text.join(" ")) });
    }
  }
  return top;
}

function readPage(file: HelpFile): HelpPage & { status: Status } {
  const { fields, body } = readFields(file, [
    "title",
    "summary",
    "status",
    "area",
    "kind",
    "order",
    "screens",
    "related",
    "search",
  ]);
  const id = file.name.replace(/^.*\/|\.md$/gu, "");
  if (id !== helpSlug(id))
    fail(file.name, "use small letters, numbers and - in the file name");
  const area = fields.area || "research";
  if (area !== "research" && area !== "authoring")
    fail(file.name, `area must be research or authoring, not "${area}"`);
  const kind = fields.kind || "page";
  if (kind !== "page" && kind !== "quick-start" && kind !== "handy")
    fail(file.name, `kind must be page, quick-start or handy, not "${kind}"`);
  const screens: HelpPage["screens"] = {};
  for (const entry of words(fields.screens)) {
    const match = /^([a-z-]+)(?:\s+(\d+))?$/u.exec(entry);
    if (!match || !Object.hasOwn(helpScreens, match[1]!))
      fail(file.name, `there is no screen "${entry}"`);
    screens[match[1] as HelpScreen] = Number(match[2] ?? 99);
  }
  const blocks = readHelpBlocks(file.name, body);
  if (!blocks.length) fail(file.name, "has no text");
  const features = blocks.flatMap((block) =>
    block.kind === "feature" ? [block.id] : [],
  );
  if (new Set(features).size !== features.length)
    fail(file.name, "has two features with the same name");
  return {
    id,
    title: need(file, fields, "title"),
    summary: need(file, fields, "summary"),
    status: readStatus(file, fields),
    area,
    kind,
    order: Number(fields.order || 99),
    screens,
    related: words(fields.related),
    search: fields.search ?? "",
    blocks,
  };
}

function readEmptyScreen(file: HelpFile): HelpEmptyScreen & { status: Status } {
  const names = ["title", "line", "button", "link", "page"] as const;
  const { fields, body } = readFields(file, ["screen", "status", ...names]);
  if (body.trim()) fail(file.name, "keeps all its words between the --- lines");
  const screen = need(file, fields, "screen");
  if (screen !== "sources-empty" && screen !== "library-empty")
    fail(file.name, `there is no empty screen "${screen}"`);
  const [title, line, button, link, page] = names.map((name) =>
    need(file, fields, name),
  ) as [string, string, string, string, string];
  const status = readStatus(file, fields);
  return { screen, status, title, line, button, link, page };
}

/**
 * Every file is checked, but only approved ones come out: a placeholder never
 * reaches the app or the web pages, whatever the setting says.
 */
export function readHelp(files: {
  pages: readonly HelpFile[];
  emptyScreens: readonly HelpFile[];
}): Omit<HelpText, "address"> {
  const pages = files.pages.map(readPage);
  const ids = new Set(pages.map(({ id }) => id));
  for (const page of pages)
    for (const id of page.related)
      if (!ids.has(id) || id === page.id)
        fail(`pages/${page.id}.md`, `cannot send the reader on to "${id}"`);
  const approved = pages
    .filter(({ status }) => status === "approved")
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
    .map(({ status: _, ...page }) => page);
  const shown = new Map(approved.map((page) => [page.id, page]));
  for (const page of approved)
    page.related = page.related.filter(
      (id) =>
        // A Research page must not name an Authoring page to someone who
        // cannot open Authoring.
        shown.has(id) &&
        (page.area === "authoring" || shown.get(id)!.area === "research"),
    );
  const screens = files.emptyScreens.map((file) => {
    const screen = readEmptyScreen(file);
    if (!ids.has(screen.page))
      fail(file.name, `there is no page "${screen.page}"`);
    return screen;
  });
  if (new Set(screens.map(({ screen }) => screen)).size !== screens.length)
    throw new Error("help/empty-screens: two files are for the same screen");
  return {
    pages: approved,
    emptyScreens: screens
      .filter(({ status, page }) => status === "approved" && shown.has(page))
      .map(({ status: _, ...screen }) => screen),
  };
}
