/** Help search (#840). It runs in the browser, over text already on the page. */
import type { HelpArea, HelpBlock, HelpInline, HelpPage } from "./help-text.ts";

export type HelpEntry = {
  page: string;
  /** A single handy feature on that page. */
  feature?: string;
  title: string;
  summary: string;
  text: string;
  /** Words to find it by that are not on the page. */
  extra: string;
  area: HelpArea;
  /** The page's name, for a feature. */
  within?: string;
};

export const plain = (text: readonly HelpInline[]): string =>
  text
    .map((part) =>
      typeof part === "string" ? part : "b" in part ? part.b : part.key,
    )
    .join("");

const blockText = (block: HelpBlock): string => {
  switch (block.kind) {
    case "text":
      return plain(block.text);
    case "heading":
      return block.text;
    case "steps":
      return block.items
        .map(({ title, text }) => `${plain(title)} ${plain(text)}`)
        .join(" ");
    case "list":
      return block.items.map(plain).join(" ");
    case "table":
      return block.rows.flat().map(plain).join(" ");
    case "note":
      return block.paragraphs.map(plain).join(" ");
    // Features are found by themselves. A drawing's words are not the help.
    case "feature":
    case "drawing":
      return "";
  }
};
const textOf = (blocks: readonly HelpBlock[]) =>
  blocks.map(blockText).filter(Boolean).join(" ").replace(/\s+/gu, " ").trim();

export function helpIndex(pages: readonly HelpPage[]): HelpEntry[] {
  return pages.flatMap((page) => [
    {
      page: page.id,
      title: page.title,
      summary: page.summary,
      text: textOf(page.blocks),
      extra: page.search,
      area: page.area,
    },
    ...page.blocks.flatMap((block) =>
      block.kind === "feature"
        ? [
            {
              page: page.id,
              feature: block.id,
              title: block.title,
              summary: textOf(block.blocks),
              text: textOf(block.blocks),
              extra: "",
              area: page.area,
              within: page.title,
            },
          ]
        : [],
    ),
  ]);
}

const wordsOf = (query: string) =>
  query.toLowerCase().split(/\s+/u).filter(Boolean);
/** Only a pattern's own signs: with the "u" flag, escaping any other throws. */
const escaped = (word: string) => word.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&");
const starts = (word: string) =>
  new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped(word)}`, "u");

/** Every word must start a word on the page; a match in the title comes first. */
export function searchHelp(
  index: readonly HelpEntry[],
  query: string,
): HelpEntry[] {
  const words = wordsOf(query).map(starts);
  if (!words.length) return [];
  return index
    .flatMap((entry) => {
      const title = entry.title.toLowerCase();
      const extra = entry.extra.toLowerCase();
      const text = `${entry.summary} ${entry.text}`.toLowerCase();
      let score = 0;
      for (const word of words) {
        if (word.test(title)) score += 10;
        else if (word.test(extra)) score += 4;
        else if (word.test(text)) score += 2;
        else return [];
      }
      return [{ entry, score }];
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 9)
    .map(({ entry }) => entry);
}

/** The words around the match, or the summary when the match is elsewhere. */
export function helpExcerpt(entry: HelpEntry, query: string): string {
  const { text } = entry;
  const found = starts(wordsOf(query)[0] ?? "").exec(text.toLowerCase());
  if (!found) return entry.summary;
  if (text.length < 110) return text;
  const from = text.lastIndexOf(" ", Math.max(0, found.index - 36)) + 1;
  const to = text.indexOf(" ", found.index + 60);
  return `${from ? "…" : ""}${text.slice(from, to < 0 ? undefined : to)}${to < 0 ? "" : "…"}`;
}

/** Text split where the searched words are, to mark them. */
export function markWords(
  text: string,
  query: string,
): { text: string; hit: boolean }[] {
  const words = wordsOf(query).map(escaped);
  if (!words.length) return [{ text, hit: false }];
  const parts: { text: string; hit: boolean }[] = [];
  let at = 0;
  for (const match of text.matchAll(
    new RegExp(`(?<![\\p{L}\\p{N}])(?:${words.join("|")})`, "giu"),
  )) {
    if (match.index > at)
      parts.push({ text: text.slice(at, match.index), hit: false });
    parts.push({ text: match[0], hit: true });
    at = match.index + match[0].length;
  }
  if (at < text.length) parts.push({ text: text.slice(at), hit: false });
  return parts;
}
