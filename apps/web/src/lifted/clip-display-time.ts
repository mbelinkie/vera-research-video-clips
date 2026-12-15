/**
 * Seconds for the lifted clip formatters, which decompose minutes and pad
 * seconds before rounding. Normalize only the carry windows so ordinary
 * design labels (including existing half-tenth ties) stay unchanged.
 * Missing, negative or non-finite timestamps display as zero. Display only.
 */
export function clipDisplaySeconds(ms?: number): number {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return 0;
  const withinMinute = ms % 60_000;
  const carriesIntoTen = withinMinute >= 9_950 && withinMinute < 10_000;
  const carriesIntoMinute = withinMinute >= 59_950;
  return carriesIntoTen || carriesIntoMinute
    ? Math.round(ms / 100) / 10
    : ms / 1_000;
}
