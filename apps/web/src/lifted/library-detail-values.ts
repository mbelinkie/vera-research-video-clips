import { moveMenuFocus } from "../dialog-focus.ts";
/**
 * The lifted Library detail panel's template values (RS-DF-19c, #262), made
 * from a real Library item and its source with the design's own code
 * (library-detail-code.generated.ts). The design builds the same values in
 * its render (r14 lines 513–539 and 613–628); the labels follow its text.
 *
 * Live: Close (or Back to Library), Previous and Next, Open source, Copy, a
 * clip's Play and Pause over its saved range, and for the project's Owner and
 * Producers the ⋯ menu's Hide or Unhide and the hidden note's Unhide
 * (RS-DF-19d). Delete is available for quotes when a write action is supplied. The whole
 * ⋯ menu is unavailable for everyone else, and the quoted
 * person's Edit. Comments and desktop Export use separate slots.
 */
import type { KeyboardEvent } from "react";
import type { LibraryEntry, LibrarySource } from "@research-video/contracts";

import {
  libraryImportMark,
  type LibraryImportMark,
} from "../library-import-mark.ts";
import { pdfQuotePage } from "../source-route.ts";
import { shownLocation } from "../quote-location.ts";
import { sourceCitationParts } from "../source-citation.ts";
import { addedDay, sourceRowData } from "../source-row-data.ts";
import { clipDisplaySeconds } from "./clip-display-time.ts";
import {
  libraryKindName,
  libraryRowText,
  pageGroupsText,
} from "./library-row-values.ts";
import type { LiftedLibraryDetailProps } from "./library-detail.generated.tsx";
import { liftedCode } from "./library-detail-code.generated.ts";

type Kind = LibraryEntry["kind"];
const code = liftedCode() as unknown as {
  famOf(kind: Kind): string;
  tagStyle(family: string): string;
  BTN: string;
  BTN_OFF: string;
  GOLD: string;
  fmtL(seconds: number): string;
  VS(_?: unknown): string;
  VMtail(_?: unknown): string;
  textStyle(item: { k: Kind }): string;
  pvBox(item: { k: Kind }): string;
  pvBar(range: [number, number] | null, at: { t: number } | null): string;
  qpStyle(item: { who?: string | undefined }): string;
};

/** The lifted player's state (`none`: the item has no lifted player). */
export type DetailPlayback =
  | { state: "none" }
  | { state: "idle" }
  | { state: "playing"; ms: number }
  | { state: "paused"; ms: number }
  | { state: "done" }
  | { state: "unavailable"; reason: string };

export type LibraryDetailState = {
  item: LibraryEntry;
  /** The item's source, once loaded. */
  source?: LibrarySource | undefined;
  sourceTitle: string;
  /** Who logged it: "you", a member's name, or "" while members load. */
  loggedBy: string;
  mark?: LibraryImportMark | undefined;
  /** The item's place in the whole list, across its pages. */
  index: number;
  /** Unknown for a moment, until the whole list's order has been read. */
  count?: number | undefined;
  /** The items beside it can be opened; by default, as index and count say. */
  hasPrevious?: boolean;
  hasNext?: boolean;
  /** The design's docked split (Close ✕), else the full frame (← Back). */
  docked: boolean;
  /** A still's picture, once loaded. */
  picture?: string | undefined;
  playback: DetailPlayback;
  onClose(): void;
  onStep(direction: 1 | -1): void;
  onOpenSource(): void;
  onCopy(text: string): void;
  onCopyRefused?(message: string): void;
  onEditPerson?: (() => void) | undefined;
  onPlay(startMs: number, endMs: number): void;
  onPause(): void;
  /** The ⋯ menu; without it (or the right to hide) the menu is inert. */
  menu?: ItemMenuState | undefined;
};

export type ItemMenuState = {
  open: boolean;
  /** The project's Owner or a Producer ("administrator") may hide items. */
  canHide: boolean;
  onToggle(): void;
  /** Escape: close, and focus goes back to ⋯. */
  onClose(): void;
  onHide(hidden: boolean): void;
  onDelete?: (() => void) | undefined;
};

/** Detail controls that look as designed but are not wired yet. */
export function detailNotAvailable(
  canHide: boolean,
  canEditPerson = false,
  canDelete = false,
) {
  return [
    ...(canHide
      ? canDelete
        ? []
        : ['[data-f="mi-delete"]']
      : ['[data-f="item-menu"]']),
    ...(canEditPerson ? [] : ['[data-f="qp-edit"]']),
  ];
}

const HIDE_SUB = "From Library and Authoring pickers";
const UNHIDE_SUB = "Back in Library and Authoring pickers";

/** The lifted ⋯ menu's values (r14 menuOpen … menuDelete). */
export function libraryItemMenuValues(state: LibraryDetailState) {
  const { item, menu } = state;
  const hidden = item.hidden === true;
  return {
    menuOpen: !!menu?.canHide && menu.open,
    menuAria: `Actions for this ${libraryKindName[item.kind].toLowerCase()}`,
    menuHideLabel: hidden ? "Unhide" : "Hide",
    // Research learns of a script use only when an item is deleted (#1058), so
    // never "Keeps its script use".
    menuHideSub: hidden ? UNHIDE_SUB : HIDE_SUB,
    menuHide: () => menu?.onHide(!hidden),
    menuDelete: () => {
      if (menu?.canHide && item.kind !== "page") menu.onDelete?.();
    },
    menuKey: (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        menu?.onClose();
      } else {
        moveMenuFocus(event.currentTarget, event);
      }
    },
  };
}

const dayAndYear = (time: string) =>
  `${addedDay(time)} ${new Date(time).getFullYear()}`;

const at = (ms: number) => {
  const seconds = clipDisplaySeconds(ms);
  // #370 requires total minutes for the first-hour carry, while actual
  // hour-plus timestamps retain the design's existing hour-aware display.
  if (ms < 3_600_000 && seconds === 3_600) return "60:00.0";
  return code.fmtL(seconds);
};

/** The design's clip time label (m:ss.d), shared with the audio card. */
export const clipTimeLabel = at;

export function liftedLibraryDetailValues(
  state: LibraryDetailState,
): Omit<
  LiftedLibraryDetailProps,
  | "importMark"
  | "itemMenu"
  | "pvFrame"
  | "qpEditor"
  | "platformActions"
  | "media"
  | "comments"
  | "pagePreview"
> {
  const { item, source, playback, index, count } = state;
  const kindName = libraryKindName[item.kind];
  const timed =
    item.kind === "clip" || item.kind === "audio" ? item.content : undefined;
  const quote = item.kind === "quote" ? item.content : undefined;
  const location = shownLocation(quote?.location);
  const speaker = quote?.speaker ?? timed?.speaker;
  // A role can be recorded without a name.
  const who = [speaker, quote?.speakerTitle].filter(Boolean).join(", ");
  const textShown = libraryRowText(item);
  const row = source ? sourceRowData(source, state.sourceTitle, []) : undefined;
  // Without a publication or author, the design's "youtube.com" line.
  const link =
    source?.sourceIdentity?.canonicalUrl ?? source?.bibliography.url?.value;
  const host = link ? URL.parse(link)?.hostname.replace(/^www\./u, "") : "";

  const VS = code.VS();
  const VM = VS + code.VMtail();
  const fields: { k: string; v: string; vStyle: string }[] = [];
  if (timed)
    fields.push(
      { k: "In", v: at(timed.startMs), vStyle: VM },
      { k: "Out", v: at(timed.endMs), vStyle: VM },
      {
        k: "Duration",
        v: `${((timed.endMs - timed.startMs) / 1000).toFixed(1)} s`,
        vStyle: VM,
      },
    );
  const page = item.kind === "page" ? item : undefined;
  if (page)
    fields.push(
      {
        k: "Picture",
        // The receipt records when the picture was confirmed, not how it was taken.
        v: `Confirmed as the whole page, ${dayAndYear(page.content.confirmedAt)}. Regions are stored in this picture’s own coordinates.`,
        vStyle: VS,
      },
      {
        k: "Revision",
        v: `Revision ${page.content.revision} · saved ${dayAndYear(page.content.savedAt)}. Earlier revisions stay for existing uses.`,
        vStyle: VS,
      },
      { k: "Groups", v: pageGroupsText(page), vStyle: VS },
    );
  if (location) fields.push({ k: "Location", v: location, vStyle: VS });
  if (who && !quote) fields.push({ k: "Quoted person", v: who, vStyle: VS });
  if (item.kind === "still" && item.content.credit)
    fields.push({
      k: "Credit",
      v: `Photo: ${item.content.credit}`,
      vStyle: VS,
    });
  if (item.topics.length)
    fields.push({ k: "Topics", v: item.topics.join(", "), vStyle: VS });
  if (item.notes) fields.push({ k: "Note", v: item.notes, vStyle: VS });
  const logged = addedDay(item.createdAt);
  fields.push({
    k: "Logged by",
    v:
      (state.mark ?? libraryImportMark(item))?.loggedBy ??
      [
        state.loggedBy,
        logged && `${logged} ${new Date(item.createdAt).getFullYear()}`,
      ]
        .filter(Boolean)
        .join(" · "),
    vStyle: VS,
  });

  // The lifted player plays the saved range from In to Out (r14 pvPlay).
  const range: [number, number] | null = timed
    ? [timed.startMs / 1000, timed.endMs / 1000]
    : null;
  const lifted = playback.state !== "none" && !!timed;
  const unavailable = playback.state === "unavailable";
  const playing = playback.state === "playing";
  const heldMs =
    playback.state === "playing" || playback.state === "paused"
      ? playback.ms
      : undefined;
  const still = item.kind === "still" ? item.content : undefined;
  const credit = still
    ? still.credit?.trim() || source?.bibliography.credit?.value.trim()
    : undefined;
  const citationOverride = quote?.citationOverride;
  const sourceParts = source
    ? sourceCitationParts(source, { includeAllFields: true })
    : [];
  const sourceCitation = citationOverride?.trim()
    ? citationOverride
    : sourceParts.join(", ") || link;
  const citation = [
    sourceCitation,
    timed ? `${at(timed.startMs)} – ${at(timed.endMs)}` : location,
    credit && `Photo: ${credit}`,
  ]
    .filter(Boolean)
    .join(", ");
  const stillTitle = still?.title?.trim();
  const sameStillTitle =
    stillTitle && source?.bibliography.title?.value.trim() === stillTitle;
  const noPrev = !(state.hasPrevious ?? index > 0);
  const noNext = !(state.hasNext ?? (index >= 0 && index < (count ?? 0) - 1));

  return {
    detailAria: "Library item detail",
    docked: state.docked,
    fullDetail: !state.docked,
    closeDetail: () => state.onClose(),
    posLabel:
      index >= 0 ? `${index + 1} of ${count ?? "…"}` : "Not in this list",
    prev: () => state.onStep(-1),
    next: () => state.onStep(1),
    noPrev,
    noNext,
    prevStyle: noPrev ? code.BTN_OFF : code.BTN,
    nextStyle: noNext ? code.BTN_OFF : code.BTN,
    // Only the Owner and Producers can hide; for everyone else ⋯ is inert.
    toggleMenu: () => {
      if (state.menu?.canHide) state.menu.onToggle();
    },
    menuAttr: state.menu?.canHide && state.menu.open ? "true" : "false",
    menuAria: `Actions for this ${kindName.toLowerCase()}`,
    d: {
      // The catalog has no short item codes (the design's "RC-0131") yet:
      // the heading names the kind, short enough to keep the header's row.
      id: kindName,
      kindName,
      tagStyle: code.tagStyle(code.famOf(item.kind)),
      isHid: item.hidden === true,
      hidNote:
        "Hidden from the default Library view and from Authoring pickers.",
      unhide: () => state.menu?.onHide(false),
      hasUses: false,
      uses: [],
      hidden: false,
      hiddenNote: "",
      hasImg: item.kind === "still" && !!state.picture,
      img: state.picture ?? "",
      alt: item.kind === "still" ? textShown : "",
      imgPlaceholder: item.kind === "still" && !state.picture,
      hasPlayer: lifted,
      pvBox: code.pvBox({ k: item.kind }),
      pvFilm: lifted && item.kind === "clip",
      pvWave: lifted && item.kind === "audio",
      pvUnavail: lifted && unavailable,
      pvUnavailText: playback.state === "unavailable" ? playback.reason : "",
      pvIdle: lifted && !unavailable && !playing,
      pvPlaying: lifted && playing,
      pvPlayAria: timed
        ? `Play this ${kindName.toLowerCase()} from In ${at(timed.startMs)} to Out ${at(timed.endMs)}`
        : "",
      pvPlay: () => timed && state.onPlay(timed.startMs, timed.endMs),
      pvStop: () => state.onPause(),
      pvTime: timed
        ? `${at(heldMs ?? timed.startMs)} · Out ${at(timed.endMs)}`
        : "",
      pvBar: code.pvBar(
        range,
        heldMs === undefined ? null : { t: heldMs / 1000 },
      ),
      hasPvCaption: lifted && item.kind === "clip" && !unavailable,
      pvCaption:
        "No frame from this range yet, so the filmstrip fallback shows. Play still runs from In to Out.",
      pvStatus:
        playback.state === "done" && timed
          ? `Stopped at Out (${at(timed.endMs)}). Play starts again from In.`
          : playback.state === "paused"
            ? `Paused at ${at(playback.ms)}. Play starts again from In.`
            : "",
      textShown,
      textStyle: code.textStyle({ k: item.kind }),
      srcTitle: source ? state.sourceTitle : "",
      srcKind: row?.kindLabel ?? "",
      srcSub: row?.sub || host || "",
      // There is no frame from inside a clip's range to set beside a poster.
      hasSrcPoster: false,
      srcPoster: "",
      fields,
      isQuote: !!quote,
      qpReading: true,
      qpText: who || "None recorded",
      qpStyle: code.qpStyle({ who }),
      qpEditLabel: who ? "Edit" : "Add quoted person",
      qpEdit: () => {
        if (quote) state.onEditPerson?.();
      },
      // A clip opens at its saved In, as the design says. The other kinds open
      // at the source's start, so theirs never promises a time.
      openLabel:
        item.kind === "clip" &&
        (source?.kind === "youtube" ||
          (source?.kind === "local_video" && "localFile" in source.details))
          ? `Open source at ${at(item.content.startMs)}`
          : source?.kind === "pdf" && pdfQuotePage(item)
            ? `Open source at p. ${pdfQuotePage(item)}`
            : "Open source",
      openAria: page ? "Open source in Page picture" : undefined,
      openSrc: () => state.onOpenSource(),
      cantOpen: false,
      openStyle: code.GOLD,
      copyLabel:
        item.kind === "quote"
          ? "Copy quote + citation"
          : page
            ? "Copy citation"
            : "Copy excerpt + citation",
      copy: () => {
        if (
          !source ||
          source.id !== item.sourceId ||
          source.projectId !== item.projectId ||
          !textShown.trim() ||
          !sourceCitation?.trim() ||
          !citation.trim()
        ) {
          state.onCopyRefused?.(
            "Cannot copy without the current source and citation.",
          );
          return;
        }
        state.onCopy(
          page || sameStillTitle ? citation : `${textShown}\n${citation}`,
        );
      },
    },
  };
}

/** The Export sheet has no transport or prototype sample data. */
export type LibraryDetailExportValuesState = {
  open: boolean;
  pickingPreset: boolean;
  range: readonly [number, number] | null;
  destination: string;
  presetKey: string;
  presets: readonly { key: string; label: string }[];
  unavailable: string;
  busy: boolean;
  canStart: boolean;
  status: string;
  onToggle(): void;
  onDestinationPicker?: (() => void) | undefined;
  onPresetPicker(): void;
  onPreset(key: string): void;
  onStart(): void;
  onCancel(): void;
};

export function libraryDetailExportValues(
  state: LibraryDetailExportValuesState,
) {
  const enabled = state.open && !state.unavailable && !state.busy;
  const destinationEnabled = enabled && !!state.onDestinationPicker;
  const preset =
    state.presets.find((option) => option.key === state.presetKey)?.label ??
    "Unavailable";
  return {
    d: {
      isDesk: true,
      exChevron: state.open ? "▾" : "▸",
      exSummary: state.open
        ? ""
        : state.unavailable || [preset, state.destination].join(" · "),
      exToggle: state.onToggle,
      exOpenAttr: state.open ? "true" : "false",
      exportOpen: state.open,
      exportRange: state.range
        ? `${at(state.range[0])} – ${at(state.range[1])} · ${((state.range[1] - state.range[0]) / 1000).toFixed(1)} s`
        : "Unavailable",
      exDest: state.destination,
      exDestDisabled: !destinationEnabled,
      exPickDest: () => {
        if (destinationEnabled) state.onDestinationPicker?.();
      },
      exDestPicking: false,
      exDests: [],
      exPreset: preset,
      exPresetDisabled: !enabled,
      exPickPreset: () => {
        if (enabled) state.onPresetPicker();
      },
      exPresetAttr: state.pickingPreset && enabled ? "true" : "false",
      exPresetPicking: state.pickingPreset && enabled,
      exPresets: state.presets.map((option) => {
        const selected = option.key === state.presetKey;
        return {
          label: option.label,
          sub: "",
          on: selected ? "true" : "false",
          style:
            "display:grid;gap:2px;text-align:left;padding:6px 9px;border:1px solid " +
            (selected ? "#c49b50" : "#2f3540") +
            ";border-radius:6px;background:" +
            (selected ? "#1b1e17" : "#0c0e12") +
            ";color:#e7e4dd;font:600 12px/1.3 Inter,sans-serif;cursor:pointer",
          pick: () => {
            if (enabled && state.pickingPreset) state.onPreset(option.key);
          },
        };
      }),
      exStartDisabled: !enabled || !state.canStart,
      exportStart: () => {
        if (enabled && state.canStart) state.onStart();
      },
      exportCancel: () => {
        if (state.open) state.onCancel();
      },
      hasMediaStatus: !!state.status,
      mediaStatus: state.status,
    },
  } satisfies Pick<
    import("./library-detail-export.generated.tsx").LiftedLibraryDetailExportProps,
    "d"
  >;
}
