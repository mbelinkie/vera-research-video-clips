/**
 * The strip over a transcript whose word times are still being measured
 * (#782). The aligner reports no progress, so the bar and the time left are
 * estimates, and the bar stays short of full until the times are really in.
 */
import type { TranscriptWordTimingStatus } from "@research-video/contracts";

// From the installed pilot on 2026-12-22: 4 to 6 minutes for 6 to 14 minute
// videos, most of it whatever the length.
const FIXED_MS = 200_000;
const SHARE_OF_LENGTH = 5 / 60;
const FULLEST = 0.95;
/** Past the estimate by this much, stop promising a time. */
const LONG = 1.5;

export type WordTimingNotice = { text: string; progress?: number };

export function wordTimingNotice(
  status: TranscriptWordTimingStatus | undefined,
  lengthMs: number,
): WordTimingNotice | undefined {
  if (status?.state === "unavailable")
    return { text: "Word timing didn't finish. You can still select by line." };
  if (status?.state !== "pending") return undefined;
  if (status.runningMs === undefined)
    return { text: "Word timing is waiting to start", progress: 0 };
  const expected = FIXED_MS + lengthMs * SHARE_OF_LENGTH;
  const left = expected - status.runningMs;
  return {
    text: `Timing each word · ${
      left > 0
        ? `about ${Math.max(1, Math.round(left / 60_000))} min left`
        : status.runningMs < expected * LONG
          ? "should be done soon"
          : "taking longer than usual"
    }`,
    progress: Math.min(FULLEST, status.runningMs / expected),
  };
}

export function WordTimingStrip({ notice }: { notice: WordTimingNotice }) {
  return (
    <div
      data-f="word-timing"
      style={{
        display: "flex",
        alignItems: "center",
        gap: 12,
        padding: "7px 10px",
        border: "1px solid #2f3540",
        borderRadius: 6,
        background: "#14171c",
        color: "#e7e4dd",
        font: "500 12px/1.3 Inter,sans-serif",
      }}
    >
      <span style={{ flex: 1, minWidth: 0 }}>{notice.text}</span>
      {notice.progress !== undefined && (
        <span
          role="progressbar"
          aria-label="Word timing, estimated"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(notice.progress * 100)}
          style={{
            flex: "0 1 140px",
            height: 4,
            borderRadius: 2,
            overflow: "hidden",
            background: "#2f3540",
          }}
        >
          <span
            style={{
              display: "block",
              width: `${notice.progress * 100}%`,
              height: "100%",
              background: "#c49b50",
              transition: "width 1s linear",
            }}
          />
        </span>
      )}
    </div>
  );
}
