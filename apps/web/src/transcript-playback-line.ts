/**
 * The caption being spoken (#782). Until word times arrive, and where the
 * aligner missed a word, playback can only be followed by the caption's line.
 * It is painted as a browser highlight over the design's own runs, so moving
 * it never renders the transcript again.
 */
import { useLayoutEffect, type RefObject } from "react";

import type { TranscriptText } from "./lifted/video-transcript-values.ts";

const NAME = "playing-line";
/** A dash or a "(Laughter)" is not a word anyone waits to hear. */
const SPOKEN = /^(?![([].*[)\]]$).*[\p{L}\p{N}]/u;

/** The first and last word of the caption being spoken at `t` seconds, or
 * nothing where measured words already say what is playing. */
export function playingLine(
  text: TranscriptText,
  t: number,
): [number, number] | undefined {
  const line = text.VSENT.findLast(
    (sentence) => !sentence.gap && t >= sentence.s && t < sentence.e,
  );
  if (!line) return undefined;
  let missed = false;
  for (let i = line.first; i <= line.last; i++) {
    const word = text.W[i]!;
    if (!word.measured) {
      missed ||= SPOKEN.test(word.t);
      continue;
    }
    if (t < word.s) break;
    if (t < word.e) return undefined;
    missed = false;
  }
  return missed ? [line.first, line.last] : undefined;
}

/** Shades `line` in the column's text, under any selection or Find match. */
export function usePlayingLine(
  textRef: RefObject<HTMLElement | null>,
  text: TranscriptText,
  line: readonly [number, number] | undefined,
) {
  // Every commit: Find, clips and selection can replace the runs it covers.
  useLayoutEffect(() => {
    if (typeof Highlight === "undefined" || !textRef.current || !line) return;
    const from = text.WC[line[0]]!;
    const to = text.WC[line[1]]! + text.W[line[1]]!.t.length;
    const ranges = lineRanges(textRef.current, from, to);
    if (!ranges.length) return;
    CSS.highlights.set(NAME, new Highlight(...ranges));
    return () => void CSS.highlights.delete(NAME);
  });
}

function lineRanges(root: HTMLElement, from: number, to: number): Range[] {
  const ranges: Range[] = [];
  for (const run of root.querySelectorAll<HTMLElement>("[data-c]")) {
    let at = Number(run.dataset.c);
    if (at >= to) break;
    // The design's own shading (a selection, a match) wins.
    if (run.style.backgroundColor) continue;
    // The lift runtime wraps interpolated text in a span.
    const walker = document.createTreeWalker(run, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const length = node.textContent?.length ?? 0;
      const start = Math.max(from - at, 0);
      const end = Math.min(to - at, length);
      if (start < end) {
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, end);
        ranges.push(range);
      }
      at += length;
    }
  }
  return ranges;
}
