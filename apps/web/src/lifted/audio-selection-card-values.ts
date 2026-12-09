import {
  audioRoles,
  audioTime,
  type AudioRange,
  type AudioRole,
} from "../audio-player.tsx";

type TranscriptState = "loading" | "absent" | "ready" | "error";

export type AudioSelectionCardInput = {
  durationMs: number | undefined;
  range: AudioRange | undefined;
  name: string;
  sourceRole: AudioRole | undefined;
  // An untouched selection inherits the source role; an empty choice does not.
  role: AudioRole | "" | undefined;
  transcript: TranscriptState;
  // The caller supplies only an excerpt whose transcript bounds are covered
  // by the current selection, and speaker attribution for that exact record.
  excerpt?: string | undefined;
  speaker?: string | undefined;
};

export function audioSelectionCardValues(input: AudioSelectionCardInput) {
  const role = input.role ?? input.sourceRole ?? "";
  const { range, durationMs } = input;
  const valid =
    durationMs !== undefined &&
    Number.isSafeInteger(durationMs) &&
    durationMs > 0 &&
    range !== undefined &&
    Number.isSafeInteger(range.startMs) &&
    Number.isSafeInteger(range.endMs) &&
    range.startMs >= 0 &&
    range.startMs < range.endMs &&
    range.endMs <= durationMs;
  const transcriptLabel =
    input.transcript === "ready"
      ? (valid && input.excerpt?.trim()) || "Transcript ready"
      : role !== "speech"
        ? "Not applicable"
        : input.transcript === "error"
          ? "Transcript unavailable"
          : input.transcript === "loading"
            ? "Loading transcript…"
            : "Transcript pending";
  return {
    heading: "Audio selection",
    rangeLabel:
      valid && range
        ? `${audioTime(range.startMs)} – ${audioTime(range.endMs)}`
        : "No valid range",
    nameLabel: input.name.trim() || "Not named",
    roleLabel: role ? audioRoles[role] : "No role",
    speakerLabel:
      role === "speech"
        ? input.speaker?.trim() || "Not recorded"
        : "Not applicable",
    transcriptLabel,
    note: "The audio role describes the sound. Speaker is attribution. Selection timing uses the source recording.",
  };
}
