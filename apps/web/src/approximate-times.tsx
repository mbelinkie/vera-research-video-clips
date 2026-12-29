/**
 * What a clip says while its In and Out are only its captions' edges (#783):
 * whether they will tighten by themselves tonight (#1180), or have to be set
 * by ear.
 */
import { useCallback, type CSSProperties } from "react";

import type { ClipCandidate, ClipSelection } from "@research-video/contracts";

import {
  readExactClipCandidate,
  type LibraryClip,
} from "./library-clip-metadata.ts";
import type { ResearchRequest } from "./research-library-data.ts";
import { useResearchRead } from "./research-refresh.ts";

/** How long a clip nothing has tried yet is still expected to tighten. */
const TIMED_WITHIN_MS = 2 * 24 * 60 * 60_000;

export function approximateTimes(
  selection: ClipSelection | undefined,
  /** Absent while the clip is still being picked. */
  clip?: Pick<
    ClipCandidate,
    | "createdAt"
    | "exportStatus"
    | "languageEvidence"
    | "rangeRevision"
    | "wordTiming"
  >,
  now = Date.now(),
): string | undefined {
  if (
    !selection ||
    selection.selectionType === "player_time_range" ||
    selection.timingPrecision === "word" ||
    selection.exportStartMs !== selection.transcriptStartMs ||
    selection.exportEndMs !== selection.transcriptEndMs
  )
    return undefined;
  if (!clip)
    return "Approximate times. Clips from English videos tighten overnight.";
  if (clip.wordTiming === "running")
    return "Approximate times. This clip is tightening now.";
  const evidence = clip.languageEvidence;
  return clip.wordTiming !== "settled" &&
    evidence?.schemaVersion === 2 &&
    // Only the captions' own English is timed, not a translation of them.
    evidence.native.trackId === evidence.english.trackId &&
    !evidence.preferred &&
    (clip.rangeRevision ?? 1) === 1 &&
    !["queued", "processing"].includes(clip.exportStatus) &&
    // A try that failed waits for the next quiet night, however long that is.
    (clip.wordTiming === "waiting" ||
      now - Date.parse(clip.createdAt) < TIMED_WITHIN_MS)
    ? "Approximate times. This clip tightens overnight, when the Mac isn’t busy."
    : "Approximate times. Set In and Out by ear.";
}

/** The alert on a logged clip. A clip that tightens gets a new version, which
 * the Library's own refresh brings in. */
export function LibraryClipTimes({
  request,
  item,
}: {
  request: ResearchRequest;
  item: LibraryClip;
}) {
  const load = useCallback(
    async (signal: AbortSignal) => {
      const clip = await readExactClipCandidate(request, item, signal);
      return { text: clip && approximateTimes(clip.selection, clip) };
    },
    // Catalog polling recreates an unchanged record.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [request, item.projectId, item.id, item.sourceId, item.version],
  );
  const { data } = useResearchRead(load, true, 0);
  // First among the detail's notices, above the player.
  return data?.text ? (
    <ApproximateTimes text={data.text} style={{ order: -1, margin: 0 }} />
  ) : null;
}

/** The Library design's own notice (its `hiddennote`). */
export function ApproximateTimes({
  text,
  style,
}: {
  text: string;
  style?: CSSProperties;
}) {
  return (
    <p
      role="status"
      data-f="approximate-times"
      style={{
        margin: "8px 16px",
        padding: "9px 11px",
        border: "1px solid #806a3f",
        borderRadius: 7,
        background: "#262117",
        color: "#f4e1b9",
        font: "500 12.5px/1.45 Inter,sans-serif",
        ...style,
      }}
    >
      {text}
    </p>
  );
}
