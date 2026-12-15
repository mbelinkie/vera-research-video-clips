import { createElement, Fragment, type ReactNode } from "react";
import {
  audioRoles,
  type AudioRange,
  type AudioRole,
} from "../audio-player.tsx";
import { clipTimeLabel } from "./library-detail-values.ts";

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

/**
 * The r14 audio card (#card-audio, RS-DF-18 #261) filled from the live
 * selection. Where a field is still empty the card keeps the design's own
 * guidance for it ("Optional · Sound effect, …"), which is true of the form;
 * the design's sample values and its retired transcript-gate note are not
 * shown.
 */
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
  const excerpt = valid ? input.excerpt?.trim() : undefined;
  const transcriptLabel =
    input.transcript === "ready" && excerpt
      ? excerpt
      : role !== "speech"
        ? "Shown for Speech when ready. Otherwise “Transcript pending”."
        : input.transcript === "ready"
          ? "Transcript ready"
          : input.transcript === "error"
            ? "Transcript unavailable"
            : input.transcript === "loading"
              ? "Loading transcript…"
              : "Transcript pending";
  return {
    heading: "Audio · Selection",
    rangeLabel:
      valid && range
        ? `${clipTimeLabel(range.startMs)} – ${clipTimeLabel(range.endMs)}`
        : "No valid range",
    nameLabel: input.name.trim() || "Required",
    roleLabel: role
      ? audioRoles[role]
      : "Optional · Sound effect, Ambience, Music or Speech",
    speakerLabel:
      role === "speech"
        ? input.speaker?.trim() || "Not recorded"
        : "Optional, and only when the role is Speech",
    transcriptLabel,
    note: "The audio role describes the sound. The speaker is attribution.",
  };
}

/**
 * The design's card holds literal text, not template slots, so each value is
 * passed as a fragment: the lift runtime then adds no sc-interp span.
 */
export function plainCardText<T extends Record<string, string>>(
  values: T,
): Record<keyof T, ReactNode> {
  return Object.fromEntries(
    Object.entries(values).map(([key, text]) => [
      key,
      createElement(Fragment, null, text),
    ]),
  ) as Record<keyof T, ReactNode>;
}
