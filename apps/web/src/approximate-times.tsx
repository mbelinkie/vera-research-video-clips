/**
 * What a clip says while its In and Out are only its captions' edges (#783):
 * whether they will tighten by themselves, or have to be set by ear.
 */
import { useCallback, type CSSProperties } from "react";

import {
  TranscriptWordTimingStatusSchema,
  type ClipSelection,
  type TranscriptWordTimingStatus,
} from "@research-video/contracts";

import {
  readExactClipCandidate,
  type LibraryClip,
} from "./library-clip-metadata.ts";
import {
  projectPath,
  readResearch,
  ResearchRequestError,
  type ResearchRequest,
} from "./research-library-data.ts";
import { useResearchRead } from "./research-refresh.ts";

export function approximateTimes(
  selection: ClipSelection | undefined,
  state: TranscriptWordTimingStatus["state"] | undefined,
  untouched = true,
): string | undefined {
  if (
    !selection ||
    selection.selectionType === "player_time_range" ||
    selection.timingPrecision === "word" ||
    selection.exportStartMs !== selection.transcriptStartMs ||
    selection.exportEndMs !== selection.transcriptEndMs
  )
    return undefined;
  if (
    state === "pending" &&
    untouched &&
    selection.firstTokenId &&
    selection.lastTokenId
  )
    return "Approximate times. This clip will tighten when word timing is done.";
  return state === "unavailable"
    ? "Approximate times: word timing didn't finish. Set In and Out by ear."
    : "Approximate times. Set In and Out by ear.";
}

const polling = {
  intervalMs: 5_000,
  while: (read: { waiting: boolean }) => read.waiting,
};

/** The alert on a logged clip. A clip that tightens gets a new version, which
 * the Library's own refresh brings in. */
export function LibraryClipTimes({
  request,
  item,
  videoId,
}: {
  request: ResearchRequest;
  item: LibraryClip;
  videoId: string;
}) {
  const load = useCallback(
    async (signal: AbortSignal) => {
      const clip = await readExactClipCandidate(request, item, signal);
      if (!clip || !approximateTimes(clip.selection, undefined))
        return { text: undefined, waiting: false };
      let state: TranscriptWordTimingStatus["state"] | undefined;
      try {
        ({ state } = await readResearch(
          request,
          `${projectPath(item.projectId)}/transcripts/word-timing/${encodeURIComponent(videoId)}`,
          TranscriptWordTimingStatusSchema,
          { signal },
        ));
      } catch (error) {
        // The transcript can be gone; the clip's times are approximate anyway.
        if (!(error instanceof ResearchRequestError) || error.status !== 404)
          throw error;
      }
      return {
        text: approximateTimes(
          clip.selection,
          state,
          clip.exportStatus === "not_requested",
        ),
        waiting: state === "pending",
      };
    },
    // Catalog polling recreates an unchanged record.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [request, item.projectId, item.id, item.sourceId, item.version, videoId],
  );
  const { data } = useResearchRead(load, true, 0, polling);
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
