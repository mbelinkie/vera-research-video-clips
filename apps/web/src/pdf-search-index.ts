// Search the already-authorized PDF.js document. Nothing here fetches bytes,
// changes a page's text layer, or supplies text/geometry for saved quotes.
import {
  articleWords,
  type ArticleWords,
} from "./lifted/web-page-body-values.ts";
import { norm, occ } from "./lifted/video-transcript-values.ts";

/** PDF.js inserts spacing for glyph gaps itself; do not insert spaces at
 * arbitrary font/item boundaries. The renderer uses disableNormalization too. */
export type PdfTextItem = { str: string; hasEOL: boolean } | { type: string };
export type PdfTextDocument = {
  numPages: number;
  getPage(page: number): Promise<{
    streamTextContent(options: {
      disableNormalization: true;
    }): ReadableStream<{ items: PdfTextItem[] }>;
  }>;
};

export type PdfItemOffset = {
  /** Index into TextLayer.textContentItemsStr/textDivs, including empty items. */
  item: number;
  start: number;
  end: number;
};
type TextPage = {
  page: number;
  kind: "text";
  text: string;
  items: PdfItemOffset[];
  words: ArticleWords;
};
export type IndexedPdfPage =
  | TextPage
  | { page: number; kind: "no-text" }
  | { page: number; kind: "unavailable"; reason: "read" | "limit" | "skipped" };

export type PdfMatch = { page: number; start: number; end: number };
export type PdfItemRange = { item: number; start: number; end: number };
export type PdfIndex = {
  pages: IndexedPdfPage[];
  noTextPages: number[];
  unavailablePages: number[];
};
export type PdfIndexProgress = { completed: number; total: number };
export type PdfSearchMode = "find" | "keyword";
export type YieldToReader = () => Promise<void>;
export const yieldToReader: YieldToReader = () =>
  new Promise((resolve) => setTimeout(resolve, 0));

// Bound retained text/word and item objects separately. An exceptional page
// is explicitly unavailable, never a zero-hit page or a truncated match list.
// A normal 300-page report fits well within this budget.
const maxPageChars = 200_000;
const maxPageItems = 25_000;
const maxDocumentChars = 4_000_000;
const maxDocumentItems = 250_000;
const maxDocumentWords = 500_000;
// Distinct labels may normalize to the same phrase. Bound the combined
// result size as well as the index; an error is preferable to partial totals.
const maxScanMatches = 1_000_000;

export function indexPage(
  page: number,
  source: readonly PdfTextItem[],
): IndexedPdfPage {
  let text = "";
  const items: PdfItemOffset[] = [];
  for (const entry of source) {
    if (!("str" in entry)) continue;
    const start = text.length;
    text += entry.str;
    items.push({ item: items.length, start, end: text.length });
    if (entry.hasEOL) text += "\n";
    if (text.length > maxPageChars || items.length > maxPageItems)
      return { page, kind: "unavailable", reason: "limit" };
  }
  if (!text.trim()) return { page, kind: "no-text" };
  const words = articleWords(text);
  // Expand compatibility ligatures only in the comparison key. The original
  // UTF-16 text and offsets (including the single ligature glyph) stay intact.
  for (const word of words.W) word.n = norm(word.t.normalize("NFKC"));
  return { page, kind: "text", text, items, words };
}

/** Fail closed if the displayed TextLayer came from a different extraction
 * (or PDF.js truncated it). Never guess from DOM child order. */
export function samePdfTextItems(
  page: IndexedPdfPage,
  rendered: readonly string[],
): boolean {
  return (
    page.kind === "text" &&
    page.items.length === rendered.length &&
    page.items.every(
      ({ item, start, end }) => rendered[item] === page.text.slice(start, end),
    )
  );
}

/** Map a page-local match to original item's UTF-16 offsets, ignoring inserted
 * line separators and empty items. Suitable for Range on verified text divs. */
export function matchItemRanges(
  page: IndexedPdfPage,
  match: PdfMatch,
): PdfItemRange[] {
  if (
    page.kind !== "text" ||
    page.page !== match.page ||
    !Number.isInteger(match.start) ||
    !Number.isInteger(match.end) ||
    match.start < 0 ||
    match.start >= match.end ||
    match.end > page.text.length
  )
    return [];
  // Binary search first possible overlapping item, then walk just the hit.
  let lo = 0;
  let hi = page.items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (page.items[mid]!.end <= match.start) lo = mid + 1;
    else hi = mid;
  }
  const ranges: PdfItemRange[] = [];
  for (let i = lo; i < page.items.length; i++) {
    const { item, start, end } = page.items[i]!;
    if (start >= match.end) break;
    const from = Math.max(start, match.start);
    const to = Math.min(end, match.end);
    if (from < to) ranges.push({ item, start: from - start, end: to - start });
  }
  return ranges;
}

/** The approved reader's Find: any part of a single word, or a phrase that may
 * begin inside its first word ("level rise" in "sea-level rise") and stop
 * inside its last. One character alone means the start of a word, since it
 * would otherwise mark most of the page. */
function findWords(W: ArticleWords["W"], query: string): [number, number][] {
  const parts = query.split(/\s+/).map(norm).filter(Boolean);
  const last = parts.length - 1;
  const out: [number, number][] = [];
  if (last < 0) return out;
  const anywhere = [...parts[0]!].length > 1;
  for (let i = 0; i + last < W.length; i++)
    if (
      parts.every((part, k) => {
        const word = W[i + k]!.n;
        if (last === 0)
          return anywhere ? word.includes(part) : word.startsWith(part);
        if (k === 0) return word.endsWith(part);
        return k === last ? word.startsWith(part) : word === part;
      })
    )
      out.push([i, i + last]);
  return out;
}

function matchesOnPage(
  entry: IndexedPdfPage,
  query: string,
  mode: PdfSearchMode,
): PdfMatch[] {
  if (entry.kind !== "text") return [];
  const { W, WC } = entry.words;
  return (mode === "find" ? findWords(W, query) : occ(W, query)).map(
    ([a, b]) => ({
      page: entry.page,
      start: WC[a]!,
      end: WC[b]! + W[b]!.t.length,
    }),
  );
}

function searchableQuery(query: string, mode: PdfSearchMode): string {
  const value = query.normalize("NFKC").trim();
  const tokens = value.split(/\s+/).map(norm);
  // occ intentionally follows the existing webpage semantics, but an empty
  // normalized token must not match an empty-normalized punctuation item.
  if (!tokens.some(Boolean) || (mode === "keyword" && !tokens.every(Boolean)))
    return "";
  return value;
}

/** Physical-page order, then extraction order. No cross-page phrases. */
export function pageMatches(
  pages: readonly IndexedPdfPage[],
  query: string,
  mode: PdfSearchMode,
): PdfMatch[] {
  const value = searchableQuery(query, mode);
  return value ? pages.flatMap((page) => matchesOnPage(page, value, mode)) : [];
}

export function advanceMatch(
  count: number,
  current: number | undefined,
  step: 1 | -1,
): number | undefined {
  if (count <= 0) return undefined;
  if (current === undefined || current < 0 || current >= count)
    return step === 1 ? 0 : count - 1;
  return (current + step + count) % count;
}

async function readPage(
  pdf: PdfTextDocument,
  page: number,
  signal: AbortSignal,
): Promise<IndexedPdfPage> {
  signal.throwIfAborted();
  const proxy = await pdf.getPage(page);
  signal.throwIfAborted();
  const reader = proxy
    .streamTextContent({ disableNormalization: true })
    .getReader();
  const cancel = () => {
    // PDF.js requires an Error before it marks the worker stream closed.
    // Otherwise late chunks can reach the already cancelled browser reader.
    void reader.cancel(new Error("PDF indexing stopped")).catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  let finished = false;
  try {
    const items: PdfTextItem[] = [];
    let chars = 0;
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) {
        finished = true;
        break;
      }
      for (const entry of value.items) {
        if (!("str" in entry)) continue;
        chars += entry.str.length + Number(entry.hasEOL);
        if (chars > maxPageChars || items.length >= maxPageItems)
          return { page, kind: "unavailable", reason: "limit" };
        // Do not retain the original PDF.js geometry/styles or page proxy.
        items.push({ str: entry.str, hasEOL: entry.hasEOL });
      }
    }
    return indexPage(page, items);
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!finished) cancel();
    reader.releaseLock();
  }
}

/** At most one page extraction in flight. Aborting also cancels an active
 * stream; a pending getPage cannot be canceled, but cannot publish results. */
export async function collectPdfPages(
  pdf: PdfTextDocument,
  signal: AbortSignal,
  onProgress: (progress: PdfIndexProgress) => void,
  pause: YieldToReader = yieldToReader,
  skipped: ReadonlySet<number> = new Set(),
): Promise<PdfIndex> {
  const pages: IndexedPdfPage[] = [];
  const noTextPages: number[] = [];
  const unavailablePages: number[] = [];
  let chars = 0;
  let items = 0;
  let words = 0;
  for (let page = 1; page <= pdf.numPages; page++) {
    signal.throwIfAborted();
    let entry: IndexedPdfPage;
    try {
      entry = skipped.has(page)
        ? { page, kind: "unavailable", reason: "skipped" }
        : await readPage(pdf, page, signal);
    } catch {
      signal.throwIfAborted();
      entry = { page, kind: "unavailable", reason: "read" };
    }
    signal.throwIfAborted();
    if (entry.kind === "text") {
      if (
        chars + entry.text.length > maxDocumentChars ||
        items + entry.items.length > maxDocumentItems ||
        words + entry.words.W.length > maxDocumentWords
      )
        entry = { page, kind: "unavailable", reason: "limit" };
      else {
        chars += entry.text.length;
        items += entry.items.length;
        words += entry.words.W.length;
      }
    }
    pages.push(entry);
    if (entry.kind === "no-text") noTextPages.push(page);
    if (entry.kind === "unavailable") unavailablePages.push(page);
    onProgress({ completed: page, total: pdf.numPages });
    await pause();
    signal.throwIfAborted();
  }
  return { pages, noTextPages, unavailablePages };
}

/** Overlay provisional OCR on native image-only pages. The original index
 * remains authoritative for native text and unavailable/skipped pages. */
export function withRecognizedPdfPages(
  index: PdfIndex,
  recognized: ReadonlyMap<number, readonly PdfTextItem[]>,
): PdfIndex {
  if (!recognized.size) return index;
  let chars = 0;
  let items = 0;
  let words = 0;
  for (const page of index.pages) {
    if (page.kind !== "text") continue;
    chars += page.text.length;
    items += page.items.length;
    words += page.words.W.length;
  }
  const pages = index.pages.map((entry): IndexedPdfPage => {
    const source = recognized.get(entry.page);
    if (!source || entry.kind !== "no-text") return entry;
    const page = indexPage(entry.page, source);
    if (page.kind !== "text") return page;
    if (
      chars + page.text.length > maxDocumentChars ||
      items + page.items.length > maxDocumentItems ||
      words + page.words.W.length > maxDocumentWords
    )
      return { page: entry.page, kind: "unavailable", reason: "limit" };
    chars += page.text.length;
    items += page.items.length;
    words += page.words.W.length;
    return page;
  });
  return {
    pages,
    noTextPages: pages
      .filter((page) => page.kind === "no-text")
      .map((page) => page.page),
    unavailablePages: pages
      .filter((page) => page.kind === "unavailable")
      .map((page) => page.page),
  };
}

/** Scan the cached text cooperatively; the result is all-or-nothing. A
 * different query can cancel between pages without re-extracting the PDF. */
export async function scanPdfMatches(
  index: PdfIndex,
  queries: readonly string[],
  mode: PdfSearchMode,
  signal: AbortSignal,
  pause: YieldToReader = yieldToReader,
): Promise<Map<string, PdfMatch[]>> {
  const prepared = Array.from(new Set(queries), (label) => ({
    label,
    query: searchableQuery(label, mode),
    matches: [] as PdfMatch[],
  }));
  let operations = 0;
  let totalMatches = 0;
  let lastYield = performance.now();
  for (const page of index.pages) {
    signal.throwIfAborted();
    for (const entry of prepared) {
      if (!entry.query) continue;
      const matches = matchesOnPage(page, entry.query, mode);
      totalMatches += matches.length;
      if (totalMatches > maxScanMatches)
        throw new Error("PDF search results exceed the reader limit.");
      // Avoid spread argument limits on unusually dense pages.
      for (const match of matches) entry.matches.push(match);
      // A large keyword catalog shouldn't monopolize the reader even on one
      // dense page. Yield every few matcher calls, not once per document.
      if (++operations % 64 === 0 || performance.now() - lastYield >= 8) {
        await pause();
        signal.throwIfAborted();
        lastYield = performance.now();
      }
    }
  }
  signal.throwIfAborted();
  return new Map(prepared.map(({ label, matches }) => [label, matches]));
}

/** A project keyword and every phrase that counts as a mention of it. */
export type PdfKeyword = { label: string; phrases: readonly string[] };

/** Every mention of each keyword, whichever of its phrases was used, in page
 * order. Phrases that overlap in the text are one mention. */
export function groupKeywordMatches(
  found: ReadonlyMap<string, PdfMatch[]>,
  keywords: readonly PdfKeyword[],
): Map<string, PdfMatch[]> {
  return new Map(
    keywords.map(({ label, phrases }) => {
      const lists = phrases.flatMap((phrase) => {
        const list = found.get(phrase);
        return list?.length ? [list] : [];
      });
      if (lists.length < 2) return [label, lists[0] ?? []];
      const mentions: PdfMatch[] = [];
      for (const match of lists
        .flat()
        .sort(
          (a, b) => a.page - b.page || a.start - b.start || b.end - a.end,
        )) {
        const last = mentions.at(-1);
        if (last?.page === match.page && match.start < last.end)
          last.end = Math.max(last.end, match.end);
        else mentions.push({ ...match });
      }
      return [label, mentions];
    }),
  );
}

export type PdfSearchIdentity = {
  document: PdfTextDocument;
  /** Caller includes project, source version, digest and current access scope. */
  scope: string;
};

export function samePdfSearchIdentity(
  a: PdfSearchIdentity | undefined,
  b: PdfSearchIdentity | undefined,
): boolean {
  return !!a && !!b && a.document === b.document && a.scope === b.scope;
}

/** Check identity at read time as well as canceling effects: React may render
 * the new document/query before cleanup of the old effect runs. */
export function currentPdfSearchResult<T>(
  result:
    { identity: PdfSearchIdentity; revision: string; value: T } | undefined,
  identity: PdfSearchIdentity | undefined,
  revision: string,
): T | undefined {
  return result &&
    samePdfSearchIdentity(result.identity, identity) &&
    result.revision === revision
    ? result.value
    : undefined;
}
