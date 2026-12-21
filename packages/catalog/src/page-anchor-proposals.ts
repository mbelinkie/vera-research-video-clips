import type { PageRegion } from "@research-video/contracts/page-revision";
import { exactTextSpans } from "@research-video/contracts/text-matching";

type SavedAnchor = Readonly<Pick<PageRegion, "id" | "kind" | "wordRange">>;
type WordRange = NonNullable<PageRegion["wordRange"]>;

export type PageAnchorProposal =
  | { regionId: string; outcome: "proposed"; wordRange: WordRange }
  | { regionId: string; outcome: "missing" | "ambiguous" };

const words = (text: string): string[] => text.match(/\S+/g) ?? [];

function indexedWords(tokens: readonly string[]) {
  const starts = new Map<number, number>();
  const ends = new Map<number, number>();
  let offset = 0;
  for (const [index, token] of tokens.entries()) {
    starts.set(offset, index);
    offset += token.length;
    ends.set(offset, index);
    offset++;
  }
  return { text: tokens.join(" "), starts, ends };
}

/**
 * Both text snapshots must correspond to their respective captures, using
 * the same whitespace-delimited word stream as the saved region's range.
 * Do not substitute mutable source extraction for capture-associated text.
 * Ranges are zero-based and inclusive; only whitespace reflow is ignored.
 * Results preserve saved region order and are advisory positions only:
 * no pixel geometry, author confirmation, or trusted refresh evidence is
 * produced. The recapture review must establish these independently (#526).
 */
export function proposePageAnchors(
  previousText: string,
  replacementText: string,
  regions: readonly SavedAnchor[],
): PageAnchorProposal[] {
  let oldWords: string[] | undefined;
  let next: ReturnType<typeof indexedWords> | undefined;

  return regions.map((region): PageAnchorProposal => {
    const regionId = region.id;
    const missing = { regionId, outcome: "missing" } as const;
    const range = region.wordRange;
    if (
      region.kind !== "text" ||
      !range ||
      !Number.isSafeInteger(range.start) ||
      !Number.isSafeInteger(range.end) ||
      range.start < 0 ||
      range.end < range.start
    )
      return missing;

    oldWords ??= words(previousText);
    if (range.end >= oldWords.length) return missing;

    next ??= indexedWords(words(replacementText));
    if (!next.text) return missing;

    const needle = oldWords.slice(range.start, range.end + 1).join(" ");
    let found: WordRange | undefined;
    for (const span of exactTextSpans(next.text, needle)) {
      const start = next.starts.get(span.start);
      const end = next.ends.get(span.end);
      if (start === undefined || end === undefined) continue;
      if (found) return { regionId, outcome: "ambiguous" };
      found = { start, end };
    }
    return found
      ? { regionId, outcome: "proposed", wordRange: found }
      : missing;
  });
}
