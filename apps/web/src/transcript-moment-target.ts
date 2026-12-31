import type { TranscriptText } from "./lifted/video-transcript-values.ts";

/** Inclusive displayed-word range for a paused saved-moment cue, not playback
 * follow. Exact measured words win; otherwise reveal the nearest spoken line. */
export function momentTranscriptRange(
  text: TranscriptText,
  ms: number,
): [number, number] | undefined {
  if (!Number.isFinite(ms)) return undefined;
  // Display times are seconds derived from integer source milliseconds.
  // Compare line distances in milliseconds to keep midpoint ties exact.
  const t = ms / 1_000;
  const measured = text.W.findIndex(
    (word) => !word.gap && word.measured && word.s <= t && t < word.e,
  );
  if (measured >= 0) {
    const boundary = text.W[measured]!.boundary;
    const sameToken = (i: number) => {
      const word = text.W[i];
      return (
        boundary?.tokenId &&
        word &&
        !word.gap &&
        word.measured &&
        word.boundary?.segmentId === boundary.segmentId &&
        word.boundary.tokenId === boundary.tokenId
      );
    };
    // One measured token can be split into several displayed words.
    let a = measured;
    let b = measured;
    while (a > 0 && sameToken(a - 1)) a--;
    while (b + 1 < text.W.length && sameToken(b + 1)) b++;
    return [a, b];
  }

  let best: [number, number] | undefined;
  let distance = Infinity;
  for (const line of text.VSENT) {
    const first = text.W[line.first];
    const last = text.W[line.last];
    if (line.gap || !first || !last || first.gap || last.gap) continue;
    const start = Math.round(line.s * 1_000);
    const end = Math.round(line.e * 1_000);
    const contains = start <= ms && ms < end;
    const d = Math.max(start - ms, ms - end, 0);
    // Display order is chronological. Prefer the later containing cue on
    // overlap, but the earlier displayed line for an equal gap distance.
    if (d < distance || (d === distance && contains)) {
      best = [line.first, line.last];
      distance = d;
    }
  }
  return best;
}
