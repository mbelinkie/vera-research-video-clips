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
export function audioVisiblePeaks(
  peaks: readonly number[],
  duration: number,
  window: AudioRange,
  maxBars = 320,
) {
  if (!peaks.length || duration <= 0 || window.endMs <= window.startMs)
    return [];
  const bin = duration / peaks.length;
  const first = Math.max(0, Math.floor(window.startMs / bin));
  const last = Math.min(peaks.length, Math.ceil(window.endMs / bin));
  const step = Math.max(1, Math.ceil((last - first) / maxBars));
  return Array.from(
    { length: Math.max(0, Math.ceil((last - first) / step)) },
    (_, i) => first + i * step,
  ).flatMap((index) => {
    const stop = Math.min(last, index + step);
    let peak = 0;
    for (let i = index; i < stop; i++) peak = Math.max(peak, peaks[i]!);
    const start = Math.max(window.startMs, index * bin);
    const end = Math.min(window.endMs, stop * bin);
    return end > start
      ? [
          {
            index,
            peak,
            left:
              ((start - window.startMs) / (window.endMs - window.startMs)) *
              100,
            width: ((end - start) / (window.endMs - window.startMs)) * 100,
          },
        ]
      : [];
  });
}
