/**
 * The lifted rail list's template values (RS-DF-13c, #256): a video's logged
 * clips above its saved moments, made from the project's real records with the
 * design's own code (video-rail-list-code.generated.ts). The design builds the
 * same values in Capture Frame r13's `renderVals` (lines 386–394, 437–450).
 */
import type { KeyboardEvent, RefObject } from "react";

import { clipDisplaySeconds } from "./clip-display-time.ts";
import type { LiftedVideoRailListProps } from "./video-rail-list.generated.tsx";
import { liftedCode } from "./video-rail-list-code.generated.ts";

type DesignCode = {
  fmt(seconds: number): string;
  fmtShort(seconds: number): string;
  cardStyle(values: {
    s: { listFlash: string };
    l: { id: string };
    isPl: boolean;
  }): string;
  textStyle(values: { video: boolean; longT: boolean; ex: boolean }): string;
  swatch(clip: { mine: boolean }): string;
  noteStyle(moment: { note: string | null }): string;
  rowStyle(active: boolean): string;
};

const design = liftedCode() as unknown as DesignCode;

/** A logged clip on this video (a Library clip item). */
export type RailClip = {
  id: string;
  startMs: number;
  endMs: number;
  /** The transcript words the clip covers, if it has speech. */
  text?: string | undefined;
  notes: string;
  createdBy: string;
  createdAt: string;
};

/** A moment saved on this video from the Chrome extension. */
export type RailMoment = {
  id: string;
  timecodeMs: number;
  note: string | null;
  topics?: string[] | undefined;
  authorId: string;
  authorName: string;
  createdAt: string;
};

export type RailData = {
  /** Undefined until they have loaded. */
  clips: readonly RailClip[] | undefined;
  /** Why the clips could not be read, if they could not. */
  clipsError?: string | undefined;
  moments: readonly RailMoment[];
  /** The signed-in member, whom the design calls "You". */
  userId?: string | undefined;
  /** A member's name, or "" while it is unknown. */
  memberName(id: string): string;
  /** The clip playing its range, if any. */
  playingId?: string | undefined;
  /** The moment that started the current unsaved draft, not a persisted link. */
  activeMomentId?: string | undefined;
  /** Open the clip just logged from this source, once there is one. */
  viewLogged?: (() => void) | undefined;
  /** Long clips opened with Show all. */
  expanded: Readonly<Record<string, boolean>>;
};

export type RailActions = {
  /** Play a clip's range; `tag` names it on the player ("Your clip"). */
  playClip(clip: RailClip, tag: string): void;
  stopClip(): void;
  /** Cue the player to a moment, paused. */
  cue(timecodeMs: number): void;
  start?(moment: RailMoment): void;
  toggle(clipId: string): void;
  listRef: RefObject<HTMLDivElement | null>;
};

// Reuse the formatter across every card and player update.
const localDate = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
});

/** "17 Nov", as the design dates its records (local time). */
export function shortDate(iso: string) {
  return localDate.format(new Date(iso));
}

/** "1:43": a moment's time, as the design writes it. */
export function momentTime(timecodeMs: number) {
  return design.fmtShort(timecodeMs / 1_000);
}

const fmtClip = (ms: number) => design.fmt(clipDisplaySeconds(ms));

/** "1:14.6 – 1:20.7": a clip's In and Out, as the design writes them. */
export function clipRange(clip: Pick<RailClip, "startMs" | "endMs">) {
  return `${fmtClip(clip.startMs)} – ${fmtClip(clip.endMs)}`;
}

const newestFirst = (a: RailClip, b: RailClip) =>
  a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0;

export function videoRailListValues(
  data: RailData,
  actions: RailActions,
): LiftedVideoRailListProps {
  const clips = (data.clips ?? []).slice().sort(newestFirst);
  const moments = data.moments
    .slice()
    .sort((a, b) => a.timecodeMs - b.timecodeMs);
  const n = moments.length;
  return {
    // No count until the clips have loaded: "(0)" would say there are none.
    listHead: data.clips ? `Logged clips (${clips.length})` : "Logged clips",
    // New clip itself says that a clip was logged, so this does not repeat it:
    // it says only why the clips are missing.
    status: data.clipsError
      ? "Couldn\u2019t load the logged clips. Reopen the source to try again."
      : "",
    hasLast: !!data.viewLogged,
    viewLibLabel: "View in Library",
    viewInLib: () => data.viewLogged?.(),
    // As the design: the note gives way to a status or View in Library.
    orderNote: data.clipsError || data.viewLogged ? "" : "Newest first",
    logged: clips.map((clip) => {
      const mine = clip.createdBy === data.userId;
      const by = mine ? "You" : data.memberName(clip.createdBy);
      const date = shortDate(clip.createdAt);
      const speech = clip.text?.trim();
      const desc = clip.notes.trim();
      const shown = speech
        ? `“${speech}”`
        : `No speech${desc ? ` · ${desc}` : ""}`;
      const playing = data.playingId === clip.id;
      const open = () => {
        if (playing) actions.stopClip();
        else
          actions.playClip(
            clip,
            mine ? "Your clip" : by ? `${by}’s clip` : "Logged clip",
          );
      };
      const long = shown.length > 200;
      const expanded = Boolean(data.expanded[clip.id]);
      return {
        id: clip.id,
        text: shown,
        meta: [by, date].filter(Boolean).join(" · "),
        hasRange: true,
        range: clipRange(clip),
        playGlyph: playing ? "■" : "▶",
        aria: `Clip ${fmtClip(clip.startMs)} to ${fmtClip(clip.endMs)}, ${by ? `logged by ${by}, ` : ""}${date}: ${shown.slice(0, 90)}. Enter plays it.`,
        open,
        key: (event: KeyboardEvent<HTMLDivElement>) => {
          if (event.target !== event.currentTarget) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            open();
          }
        },
        cardStyle: design.cardStyle({
          s: { listFlash: "" },
          l: clip,
          isPl: playing,
        }),
        long,
        expanded: expanded ? "true" : "false",
        toggleLabel: expanded ? "Show less" : "Show all",
        toggle: () => actions.toggle(clip.id),
        textStyle: design.textStyle({ video: true, longT: long, ex: expanded }),
        swatch: design.swatch({ mine }),
      };
    }),
    hasMoments: n > 0,
    noMoments: n === 0,
    momHead: `Moments (${n})`,
    momSub:
      "Saved from the Chrome extension. Not in Library. Choosing one cues the player there, paused.",
    moments: moments.map((moment) => {
      const time = momentTime(moment.timecodeMs);
      const by = moment.authorId === data.userId ? "You" : moment.authorName;
      return {
        id: moment.id,
        time,
        note: moment.note || "No note",
        meta: [by, shortDate(moment.createdAt), ...(moment.topics ?? [])].join(
          " · ",
        ),
        noteStyle: design.noteStyle(moment),
        rowStyle: design.rowStyle(data.activeMomentId === moment.id),
        cueAria: `Cue the player to ${time}${moment.note ? `, ${moment.note}` : ", no note"}. Stays paused`,
        cue: () => actions.cue(moment.timecodeMs),
        startAria: `Start a clip at ${time}. Sets In; then set Out and press C`,
        start: () => actions.start?.(moment),
        // The app does not link a moment to the clip made from it yet.
        hasClip: false,
        clipLabel: "",
        openClip: () => undefined,
      };
    }),
    isArticle: false,
    pics: [],
    listRef: actions.listRef,
  };
}
