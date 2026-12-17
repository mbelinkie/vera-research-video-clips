export type TextSpan = { start: number; end: number };

/** Enumerate literal UTF-16 spans (end exclusive), including overlapping hits. */
export function* exactTextSpans(
  text: string,
  needle: string,
): Generator<TextSpan> {
  if (!needle) return;
  for (
    let start = text.indexOf(needle);
    start !== -1;
    start = text.indexOf(needle, start + 1)
  ) {
    yield { start, end: start + needle.length };
  }
}
