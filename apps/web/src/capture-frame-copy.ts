import { normalizeYouTubeUrl } from "@research-video/providers";
import {
  derivePlayerRangeTranscriptAttachment,
  deriveTranscriptSelection,
} from "@research-video/transcript";
import {
  hostedLoggingTracks,
  hostedNativeEnglishTrack,
  hostedSelectionTrack,
} from "./clip-request.ts";
import {
  completeCaptureRange,
  formatCaptureTime,
  parseCaptureTime,
} from "./lifted/capture-frame-values.ts";
import type { CaptureSaveInput } from "./capture-frame-save.ts";

/** Copy is a read-only action. Validate current evidence and never claim silence
 * based merely on an absent transcript. No log/save request is made. */
export function captureClipboardText(input: CaptureSaveInput): string {
  const range = completeCaptureRange(input.marks, input.durationMs);
  if (
    !range ||
    parseCaptureTime(input.inText) !== range.startMs ||
    parseCaptureTime(input.outText) !== range.endMs
  )
    throw new Error("Choose a complete, valid In and Out range.");
  const details = input.details;
  if (
    !details ||
    details.sourceId !== input.sourceId ||
    !details.title.trim() ||
    !input.providerMediaId
  )
    throw new Error("The selected source citation is unavailable.");
  const video = normalizeYouTubeUrl(details.url);
  if (
    video.videoId !== input.providerMediaId ||
    (input.transcript && input.transcript.track.videoId !== video.videoId)
  )
    throw new Error("The video or transcript belongs to another source.");

  let excerpt: string;
  const description = input.description.trim();
  if (input.selection) {
    const draft = input.selection;
    if (!input.transcript) throw new Error("The transcript is unavailable.");
    // The words may come from either published track, as when saving. Text
    // without every required track can only be copied from the one on screen.
    const tracks = input.published && hostedLoggingTracks(input.published);
    const selected = tracks
      ? hostedSelectionTrack(tracks, draft)
      : input.transcript;
    if (!selected)
      throw new Error(
        "The transcript selection changed. Select the passage again.",
      );
    const evidence = deriveTranscriptSelection({
      transcript: selected,
      anchor: {
        segmentId: draft.firstSegmentId,
        ...(draft.firstTokenId ? { tokenId: draft.firstTokenId } : {}),
      },
      focus: {
        segmentId: draft.lastSegmentId,
        ...(draft.lastTokenId ? { tokenId: draft.lastTokenId } : {}),
      },
      sourceDurationMs: input.durationMs!,
    });
    if (
      draft.trackId !== evidence.trackId ||
      draft.transcriptVersion !== evidence.transcriptVersion ||
      draft.text !== evidence.text ||
      draft.timingPrecision !== evidence.timingPrecision ||
      draft.transcriptStartMs !== range.startMs ||
      draft.transcriptEndMs !== range.endMs ||
      evidence.transcriptStartMs !== range.startMs ||
      evidence.transcriptEndMs !== range.endMs ||
      !evidence.text.trim()
    )
      throw new Error(
        "The transcript selection changed. Select the passage again.",
      );
    excerpt = "“" + evidence.text.trim() + "”";
  } else if (input.speech === "speech" && input.attach) {
    const native = input.published
      ? hostedLoggingTracks(input.published)?.display
      : hostedNativeEnglishTrack(input.transcript);
    const evidence =
      native &&
      derivePlayerRangeTranscriptAttachment({
        transcript: native,
        sourceStartMs: range.startMs,
        sourceEndMs: range.endMs,
        exportStartMs: range.startMs,
        exportEndMs: range.endMs,
      });
    if (!evidence?.text.trim())
      throw new Error("No verified transcript evidence overlaps this range.");
    excerpt = "“" + evidence.text.trim() + "”";
  } else {
    if (!input.speech)
      throw new Error("Choose the speech status for this manual range.");
    if (
      input.speech === "no_speech" &&
      (!input.userId || input.attestation?.actor.id !== input.userId)
    )
      throw new Error(
        "A current member must explicitly attest that this range has no speech.",
      );
    if (!description)
      throw new Error("Enter a description for this manual range.");
    const label =
      input.speech === "no_speech"
        ? "No speech"
        : input.speech === "speech"
          ? "Speech description; not a transcript"
          : "Transcript unavailable";
    excerpt = "[" + label + "] " + description;
  }

  const citationUrl = new URL(video.canonicalUrl);
  citationUrl.searchParams.set("t", String(Math.floor(range.startMs / 1000)));
  return [
    excerpt,
    formatCaptureTime(range.startMs) + " – " + formatCaptureTime(range.endMs),
    details.title.trim() + ". YouTube, " + citationUrl.toString(),
  ].join("\n");
}

export async function copyCapture(
  input: CaptureSaveInput,
  clipboard: Pick<Clipboard, "writeText"> | undefined,
): Promise<{ error: boolean; text: string }> {
  let text: string;
  try {
    text = captureClipboardText(input);
  } catch (error) {
    return {
      error: true,
      text: error instanceof Error ? error.message : "Cannot copy this clip.",
    };
  }
  try {
    if (!clipboard) throw new Error("Clipboard unavailable");
    await clipboard.writeText(text);
    return { error: false, text: "Copied with citation." };
  } catch {
    return {
      error: true,
      text: "Copy was blocked or the clipboard is unavailable.",
    };
  }
}
