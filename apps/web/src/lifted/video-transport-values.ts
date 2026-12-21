/**
 * The lifted player and transport's template values (RS-DF-13b, #256), made
 * from the real video with the design's own code
 * (video-transport-code.generated.ts). The design builds the same values in
 * Capture Frame r13's `renderVals` (lines 412–426).
 */
import {
  createElement,
  Fragment,
  type ChangeEvent,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
} from "react";

import {
  completeCaptureRange,
  type CaptureMarks,
  type CaptureBound,
} from "./capture-frame-values.ts";
import { videoLength } from "./video-source-head-values.ts";
import type { LiftedVideoTransportProps } from "./video-transport.generated.tsx";
import { liftedCode } from "./video-transport-code.generated.ts";

type DesignCode = {
  fmt(seconds: number): string;
  pct(seconds: number): number;
  markStyle(on: boolean): string;
  playerStyle(_: unknown): string;
  scrubPlayed(state: { ph: number }): string;
  scrubKnob(state: { ph: number }): string;
  volStyle(compact: boolean): string;
};

export type TransportState = {
  /** The playhead, in seconds. */
  ph: number;
  playing: boolean;
  /** 0–100. */
  vol: number;
  muted: boolean;
};

/** The design's start: paused at the beginning, volume 70, sound on. */
export const initialTransport: TransportState = {
  ph: 0,
  playing: false,
  vol: 70,
  muted: false,
};

export type TransportData = {
  /** The video's length in seconds, or 0 while it is unknown. */
  total: number;
  compact: boolean;
  /** Saved moments on this video, for the "2 moments ↓" link. */
  moments: number;
  /** Names the clip playing its range ("Your clip"), as the design's tag. */
  playTag?: string | undefined;
  marks?: CaptureMarks | undefined;
};

export type TransportActions = {
  togglePlay(): void;
  mark?(bound: CaptureBound): void;
  seek(seconds: number): void;
  setVolume(volume: number): void;
  toggleMute(): void;
  goMoments(): void;
  /** The time under a pointer at this window x. */
  timeAt(clientX: number): number;
  scrubRef: RefObject<HTMLDivElement | null>;
};

/** Use the recorded duration until the player supplies a valid duration. */
export function transportDurationMs(
  playerMs: number | undefined,
  sourceMs: number | undefined,
): number | undefined {
  const valid = (ms: number | undefined): ms is number =>
    ms !== undefined && Number.isFinite(ms) && ms > 0;
  return valid(playerMs) ? playerMs : valid(sourceMs) ? sourceMs : undefined;
}

/** The length, in seconds: the player's once it reports one, else the source's. */
export function transportTotal(
  playerMs: number | undefined,
  sourceMs: number | undefined,
) {
  return (transportDurationMs(playerMs, sourceMs) ?? 0) / 1_000;
}

/** A seek stays inside the video (only the start is known without a length). */
export function clampSeek(seconds: number, total: number) {
  const time = Math.max(0, seconds);
  return total > 0 ? Math.min(total, time) : time;
}

/**
 * The scrub's keys, as in the design: arrows step 5 s, J and L 10 s, Home and
 * End go to the ends. Undefined for a key that does not seek.
 */
export function scrubKeyTarget(key: string, ph: number, total: number) {
  const step: Record<string, number> = {
    ArrowLeft: -5,
    ArrowRight: 5,
    j: -10,
    l: 10,
  };
  if (key in step) return clampSeek(ph + (step[key] ?? 0), total);
  if (key === "Home") return 0;
  if (key === "End" && total > 0) return total;
  return undefined;
}

/** Only the mounted, writable capture workflow can start a new clip. */
export function captureTransportRefusal(
  mounted: boolean,
  canWrite: boolean,
  locked: boolean,
  total: number,
): string | undefined {
  if (!mounted) return "Open the capture workspace to mark a clip.";
  if (!canWrite) return "Read-only — you cannot log clips in this project.";
  if (locked) return "Retry the unchanged clip before starting another.";
  if (!Number.isFinite(total) || total <= 0)
    return "Choose a known video duration.";
  return undefined;
}

export function videoTransportValues(
  data: TransportData,
  state: TransportState,
  actions: TransportActions,
): LiftedVideoTransportProps {
  const known = data.total > 0;
  // Without a length the bar stays empty (the design's pct divides by it).
  const design = liftedCode(
    data.compact,
    false,
    known ? data.total : Infinity,
  ) as unknown as DesignCode;
  // Tenths first: the design's fmt floors the minutes, then rounds the
  // seconds, so 59.97 s would read "0:60.0".
  const elapsed = design.fmt(Math.round(state.ph * 10) / 10);
  const length = known ? videoLength(data.total * 1_000) : "";
  const { inMs, outMs } = data.marks ?? {};
  const range = completeCaptureRange(
    data.marks ?? {},
    known ? Math.round(data.total * 1000) : undefined,
  );
  const validMark = (ms: number | undefined) =>
    known &&
    ms !== undefined &&
    Number.isSafeInteger(ms) &&
    ms >= 0 &&
    ms <= data.total * 1000;
  const markCss = (ms: number | undefined) =>
    "position:absolute;top:2px;width:2px;height:14px;background:#c49b50;left:calc(" +
    design.pct((ms ?? 0) / 1000) +
    "% - 1px)";
  const muted = state.muted || state.vol === 0;
  const canMark =
    known &&
    Number.isFinite(state.ph) &&
    state.ph >= 0 &&
    state.ph <= data.total;
  return {
    isVideo: true,
    playerStyle: design.playerStyle(undefined),
    togglePlay: () => actions.togglePlay(),
    hasPlayTag: Boolean(data.playTag),
    playTag: data.playTag ?? "",
    // Transcript captions come with the transcript column (13d).
    hasCaption: false,
    caption: "",
    scrubRef: actions.scrubRef,
    phMax: known ? Math.round(data.total) : undefined,
    phNow: Math.round(state.ph),
    phText: known ? `${elapsed} of ${length}` : elapsed,
    scrubDown: (event: PointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      event.currentTarget.setPointerCapture?.(event.pointerId);
      event.currentTarget.focus();
      actions.seek(actions.timeAt(event.clientX));
    },
    scrubMove: (event: PointerEvent<HTMLDivElement>) => {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId))
        actions.seek(actions.timeAt(event.clientX));
    },
    scrubUp: (event: PointerEvent<HTMLDivElement>) =>
      event.currentTarget.releasePointerCapture?.(event.pointerId),
    scrubKey: (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key === "k") {
        event.preventDefault();
        event.stopPropagation();
        return actions.togglePlay();
      }
      const target = scrubKeyTarget(event.key, state.ph, data.total);
      if (target === undefined) return;
      event.preventDefault();
      event.stopPropagation();
      actions.seek(target);
    },
    scrubPlayed: design.scrubPlayed(state),
    scrubRange: range
      ? "position:absolute;top:5px;height:8px;border-radius:2px;background:rgb(196 155 80 / 55%);left:" +
        design.pct(range.startMs / 1000) +
        "%;width:" +
        Math.max(
          0.4,
          design.pct(range.endMs / 1000) - design.pct(range.startMs / 1000),
        ) +
        "%"
      : "display:none",
    hasIn: validMark(inMs),
    scrubIn: markCss(inMs),
    hasOut: validMark(outMs),
    scrubOut: markCss(outMs),
    scrubKnob: design.scrubKnob(state),
    playGlyph: state.playing ? "❚❚" : "▶",
    playAria: state.playing ? "Pause" : "Play",
    elapsed,
    // The design's literal " / 14:22", now the video's own length. A
    // fragment keeps it bare text, as the design writes it.
    totalLabel: createElement(Fragment, null, known ? ` / ${length}` : ""),
    hasMomLink: data.moments > 0,
    momLink: `${data.moments === 1 ? "1 moment" : `${data.moments} moments`} ↓`,
    goMoments: () => actions.goMoments(),
    markIn: canMark && actions.mark ? () => actions.mark?.("in") : undefined,
    markInStyle: design.markStyle(inMs !== undefined),
    markOut: canMark && actions.mark ? () => actions.mark?.("out") : undefined,
    markOutStyle: design.markStyle(outMs !== undefined),
    toggleMute: () => actions.toggleMute(),
    muteAria: state.muted ? "Unmute" : "Mute",
    volLabel: muted ? "Muted" : "Vol",
    volNum: state.muted ? 0 : state.vol,
    setVol: (event: ChangeEvent<HTMLInputElement>) =>
      actions.setVolume(Number(event.target.value)),
    volStyle: design.volStyle(data.compact),
  };
}
