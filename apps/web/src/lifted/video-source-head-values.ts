/**
 * The lifted video source head's template values (RS-DF-13, #256), made from
 * the real source with the design's own style code
 * (video-source-head-code.generated.ts). The design builds the same values in
 * Capture Frame r13's `renderVals` (lines 370–383).
 */
import type { ChangeEvent, KeyboardEvent } from "react";

import type { LiftedVideoSourceHeadProps } from "./video-source-head.generated.tsx";
import { liftedCode } from "./video-source-head-code.generated.ts";

type DesignCode = {
  whyWrap(compact: boolean): string;
  whyChipStyle(state: { commentOpen: boolean }): string;
  whyCountStyle(state: { whyOver: boolean; whyDraft: string }): string;
};

const design = liftedCode() as unknown as DesignCode;

/** The note limit the design (and the catalog's reason schema) allows. */
export const WHY_LIMIT = 200;

export type VideoSourceHeadState = {
  /** The Why this? popover is open. */
  open: boolean;
  /** The popover shows the editor rather than the note. */
  editing: boolean;
  draft: string;
  /** The last change was cut at the limit. */
  over: boolean;
};

export const closedHead: VideoSourceHeadState = {
  open: false,
  editing: false,
  draft: "",
  over: false,
};

export type VideoSourceHeadData = {
  title: string;
  /** The kind line, when the source is not a video ("Web page"). */
  kindLine?: string | undefined;
  durationMs?: number | undefined;
  reason?:
    | { text: string; updatedByName: string; updatedAt: string }
    | null
    | undefined;
  compact: boolean;
};

/** "14:22", or "2:41:07" from an hour on, as the design writes lengths. */
export function videoLength(durationMs: number) {
  const total = Math.round(durationMs / 1_000);
  const hours = Math.floor(total / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours
    ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
    : `${minutes}:${seconds}`;
}

/** "17 Nov", the design's short day. */
function shortDay(iso: string) {
  const date = new Date(iso);
  return `${date.getDate()} ${date.toLocaleString("en-GB", { month: "short" })}`;
}

export function videoSourceHeadValues(
  data: VideoSourceHeadData,
  state: VideoSourceHeadState,
  update: (next: VideoSourceHeadState) => void,
  onBack: () => void,
): LiftedVideoSourceHeadProps {
  const reason = data.reason ?? null;
  const has = Boolean(reason?.text);
  const why = reason
    ? {
        who: reason.updatedByName,
        full: reason.text,
        attr: `Last edited by ${reason.updatedByName} · ${shortDay(reason.updatedAt)}`,
      }
    : { who: "", full: "", attr: "" };
  const close = () => update({ ...state, editing: false, open: has });
  return {
    backLabel: "Sources",
    onBack,
    title: data.title,
    kindLine:
      data.kindLine ??
      (data.durationMs === undefined
        ? "YouTube"
        : `YouTube · ${videoLength(data.durationMs)}`),
    whyLabel: has ? "Why added" : "+ Why this?",
    hasWhy: has,
    why,
    toggleWhy: () =>
      update({
        open: !state.open,
        editing: false,
        draft: has ? why.full : "",
        over: false,
      }),
    whyOpenAttr: state.open ? "true" : "false",
    whyAria: has
      ? `Why added, by ${why.who}: ${why.full}. ${why.attr}`
      : "Add a Why this? note for this source",
    whyChipStyle: design.whyChipStyle({ commentOpen: state.open }),
    whyOpen: state.open,
    whyReading: state.open && has && !state.editing,
    whyEditing: state.open && (!has || state.editing),
    // Editing the note needs a web write path for it (Not available yet).
    startWhyEdit: () => undefined,
    whyDraft: state.draft,
    setWhyDraft: (event: ChangeEvent<HTMLTextAreaElement>) => {
      const value = event.target.value;
      update({
        ...state,
        draft: value.slice(0, WHY_LIMIT),
        over: value.length > WHY_LIMIT,
      });
    },
    whyKey: (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close();
    },
    whyCount: state.over
      ? "200-character limit. The extra text wasn’t added."
      : `${state.draft.length} / ${WHY_LIMIT}`,
    whyCountStyle: design.whyCountStyle({
      whyOver: state.over,
      whyDraft: state.draft,
    }),
    // Saving needs the same write path (Not available yet).
    saveWhy: () => undefined,
    cancelWhy: close,
    whyWrap: design.whyWrap(data.compact),
  };
}
