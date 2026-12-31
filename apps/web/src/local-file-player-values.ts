export type LocalMediaMode = "original" | "converted" | "preview";
export type LocalRange = { startMs: number; endMs: number };

export type LocalAttempt = {
  mode: LocalMediaMode;
  generation: number;
  offsetMs: number;
  retried: boolean;
  failedAt?: number;
};

export function eligibleOriginal(path: string, originalUrl?: string) {
  return path && originalUrl === path + "/original" ? originalUrl : undefined;
}

export function initialAttempt(originalUrl?: string): LocalAttempt {
  return {
    mode: originalUrl ? "original" : "preview",
    generation: 0,
    offsetMs: 0,
    retried: false,
  };
}

export function localAttemptUrl(
  path: string,
  originalUrl: string | undefined,
  attempt: LocalAttempt,
) {
  if (!eligibleOriginal(path, originalUrl)) return undefined;
  if (attempt.mode === "original") return originalUrl;
  if (
    attempt.mode === "converted" &&
    Number.isSafeInteger(attempt.offsetMs) &&
    attempt.offsetMs >= 0
  )
    return path + "/playable?start=" + attempt.offsetMs / 1000;
  return undefined;
}

export function failLocalAttempt(
  attempt: LocalAttempt,
  checks: number,
): LocalAttempt {
  if (attempt.mode === "preview") return attempt;
  return {
    ...attempt,
    mode: attempt.mode === "original" ? "converted" : "preview",
    generation: attempt.generation + 1,
    offsetMs: 0,
    ...(attempt.mode === "converted" ? { failedAt: checks } : {}),
  };
}

// A registered local video can decode its audio while Chromium silently
// rejects the picture codec. Only check an actually playing original, not
// an unloaded element, a paused seek, or a shared/converted stream.
export function originalPlayingWithoutPicture(
  mode: LocalMediaMode,
  media: Pick<
    HTMLVideoElement,
    "readyState" | "paused" | "seeking" | "videoWidth"
  >,
) {
  return (
    mode === "original" &&
    media.readyState >= 2 &&
    !media.paused &&
    !media.seeking &&
    media.videoWidth === 0
  );
}

export function retryLocalAttempt(
  attempt: LocalAttempt,
  checks: number,
  originalUrl?: string,
): LocalAttempt {
  if (
    !originalUrl ||
    attempt.mode !== "preview" ||
    attempt.retried ||
    attempt.failedAt === undefined ||
    checks <= attempt.failedAt
  )
    return attempt;
  return {
    mode: "original",
    offsetMs: 0,
    generation: attempt.generation + 1,
    retried: true,
  };
}

export function restartConverted(
  attempt: LocalAttempt,
  offsetMs: number,
): LocalAttempt {
  return { ...attempt, offsetMs, generation: attempt.generation + 1 };
}

function positiveFinite(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value > 0;
}

export function rangePlayable(
  mode: LocalMediaMode,
  range: LocalRange,
  offsetMs: number,
  loadedSeconds: number,
  durationMs?: number,
) {
  if (
    !Number.isSafeInteger(range.startMs) ||
    !Number.isSafeInteger(range.endMs) ||
    range.startMs < 0 ||
    range.endMs <= range.startMs
  )
    return false;
  if (
    mode === "converted" &&
    Number.isSafeInteger(durationMs) &&
    positiveFinite(durationMs)
  )
    return range.endMs <= durationMs;
  return (
    positiveFinite(loadedSeconds) &&
    range.startMs >= offsetMs &&
    (mode === "converted"
      ? (range.endMs - offsetMs) / 1000 <= loadedSeconds
      : range.endMs <= offsetMs + Math.round(loadedSeconds * 1000))
  );
}

/** The shared preview holds only the start of the file, and ends before this. */
export function rangePastPreview(
  mode: LocalMediaMode,
  range: LocalRange,
  loadedSeconds: number,
) {
  return (
    mode === "preview" &&
    positiveFinite(loadedSeconds) &&
    range.endMs > range.startMs &&
    range.endMs > Math.round(loadedSeconds * 1000)
  );
}

type MediaClock = Pick<
  HTMLMediaElement,
  "currentTime" | "duration" | "seekable" | "pause" | "play"
>;

export function canSeek(media: Pick<MediaClock, "seekable">, seconds: number) {
  for (let i = 0; i < media.seekable.length; i++)
    if (seconds >= media.seekable.start(i) && seconds <= media.seekable.end(i))
      return true;
  return false;
}

// A converted stream is not assumed seekable, even if metadata has a duration.
export function convertedRangeTarget(
  range: LocalRange,
  offsetMs: number,
  media: Pick<MediaClock, "currentTime" | "duration" | "seekable">,
) {
  const relative = (range.startMs - offsetMs) / 1000;
  if (
    relative >= 0 &&
    (relative === 0 ||
      (positiveFinite(media.duration) && relative < media.duration)) &&
    ((relative === 0 && media.currentTime === 0) || canSeek(media, relative))
  )
    return { kind: "seek" as const, seconds: relative };
  return { kind: "restart" as const, offsetMs: range.startMs };
}

export function playLocalRange(media: MediaClock, seconds: number) {
  if (media.currentTime !== seconds) media.currentTime = seconds;
  return media.play();
}

export function stopLocalRange(
  media: MediaClock,
  mode: LocalMediaMode,
  offsetMs: number,
  endMs: number,
) {
  // Compare in media seconds: multiplying a fractional clock by 1000
  // can round an exact Out down (e.g. 1.001 seconds).
  const relative = (endMs - offsetMs) / 1000;
  if (!Number.isFinite(media.currentTime) || media.currentTime < relative)
    return false;
  media.pause();
  if (mode !== "converted") {
    media.currentTime = relative;
  } else if (canSeek(media, relative)) {
    // The seekable interval may change between the check and assignment.
    try {
      media.currentTime = relative;
    } catch {
      /* Playback is already paused. */
    }
  }
  return true;
}

// Source transcript navigation must never assign absolute time into a fragment.
export function seekLocalSource(
  media: MediaClock,
  sourceMs: number,
  convertedOffsetMs?: number,
) {
  if (!Number.isFinite(sourceMs) || sourceMs < 0) return false;
  const seconds = (sourceMs - (convertedOffsetMs ?? 0)) / 1000;
  if (
    seconds < 0 ||
    (convertedOffsetMs !== undefined
      ? !canSeek(media, seconds)
      : !positiveFinite(media.duration) || seconds > media.duration)
  )
    return false;
  media.currentTime = seconds;
  return true;
}

export type RangeCommand = {
  generation: number;
  rangeKey: string;
  endMs: number;
  pending: boolean;
};

export function commandMatches(
  command: RangeCommand | undefined,
  generation: number,
  rangeKey: string,
): command is RangeCommand {
  return (
    command !== undefined &&
    command.generation === generation &&
    command.rangeKey === rangeKey
  );
}

// Consume a pending command only once, and only for the active element and range.
export function beginRangeCommand(
  command: RangeCommand | undefined,
  generation: number,
  rangeKey: string,
  activeElement: boolean,
) {
  if (
    !activeElement ||
    !commandMatches(command, generation, rangeKey) ||
    !command.pending
  )
    return undefined;
  command.pending = false;
  return command;
}
