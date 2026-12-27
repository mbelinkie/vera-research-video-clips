export type AudioRange = { startMs: number; endMs: number };
export type AudioBound = keyof AudioRange;

export function validAudioRange(range: AudioRange, duration: number) {
  return (
    Number.isSafeInteger(range.startMs) &&
    Number.isSafeInteger(range.endMs) &&
    range.startMs >= 0 &&
    range.startMs < range.endMs &&
    range.endMs <= duration
  );
}
export function audioClamp(ms: number, duration: number) {
  return Math.round(Math.max(0, Math.min(duration, ms)));
}
export function moveAudioBound(
  range: AudioRange,
  bound: AudioBound,
  ms: number,
  duration: number,
): AudioRange {
  const other = bound === "startMs" ? range.endMs : range.startMs;
  if (!Number.isFinite(ms) || !Number.isFinite(other) || duration < 1)
    return range;
  return bound === "startMs"
    ? {
        ...range,
        startMs: audioClamp(ms, Math.min(duration, Math.max(0, other - 1))),
      }
    : {
        ...range,
        endMs: Math.max(
          Math.min(duration, other + 1),
          audioClamp(ms, duration),
        ),
      };
}
export function audioWindow(
  duration: number,
  width: number,
  center: number,
): AudioRange {
  const span = Math.min(duration, Math.max(1, Math.round(width)));
  const startMs = audioClamp(center - span / 2, duration - span);
  return { startMs, endMs: startMs + span };
}
export function audioPointerTime(
  window: AudioRange,
  clientX: number,
  left: number,
  width: number,
) {
  return (
    window.startMs +
    audioClamp(
      ((clientX - left) / Math.max(1, width)) * (window.endMs - window.startMs),
      window.endMs - window.startMs,
    )
  );
}
/** About a minute, with the start of the selection a third of the way in. */
export function audioRangeView(
  range: AudioRange,
  duration: number,
): AudioRange {
  const length = range.endMs - range.startMs;
  if (length > 40_000)
    return audioWindow(
      duration,
      length * 1.2,
      (range.startMs + range.endMs) / 2,
    );
  const start = Math.floor(Math.max(0, range.startMs - 20_000) / 1000) * 1000;
  return audioWindow(duration, 60_000, start + 30_000);
}
/**
 * One thin bar every 3 px, as an SVG path. Each bar is the root mean square of
 * the stored peaks in its slice of time, so a whole half hour still rises and
 * falls instead of filling up. A coarser sound repeats a peak, never invents one.
 */
export function audioBarsPath(
  peaks: readonly number[],
  duration: number,
  window: AudioRange,
  width: number,
  height: number,
) {
  const count = Math.floor(width / 3);
  if (!peaks.length || duration <= 0 || window.endMs <= window.startMs)
    return "";
  const bin = duration / peaks.length;
  const step = (window.endMs - window.startMs) / count;
  let path = "";
  for (let bar = 0; bar < count; bar++) {
    const start = window.startMs + bar * step;
    const first = Math.min(peaks.length - 1, Math.floor(start / bin));
    const last = Math.max(first + 1, Math.floor((start + step) / bin));
    const slice = peaks.slice(first, last);
    const level = Math.sqrt(
      slice.reduce((sum, peak) => sum + peak * peak, 0) / slice.length,
    );
    const peak = Math.max(0.03, level);
    const reach = peak * height * 0.46;
    path += `M${bar * 3 + 1} ${(height / 2 - reach).toFixed(1)}V${(height / 2 + reach).toFixed(1)}`;
  }
  return path;
}

export function audioTime(ms: number) {
  const seconds = (ms % 60000) / 1000;
  return `${Math.floor(ms / 60000)}:${seconds.toFixed(3).padStart(6, "0")}`;
}
