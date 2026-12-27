/**
 * Arm L glue (RS-DF-03, #251): the lifted Sources row's template values, made
 * from real catalog data with the design's own code (sources-row-code.generated.ts).
 * The design builds the same values in its `srows` (r14 line 562).
 */
import type { MouseEvent, ReactNode } from "react";

import type { SourceRowData } from "../source-row-data.ts";
import { liftedCode } from "./sources-row-code.generated.ts";

export type LiftedThumb = {
  label: string;
  box: string;
  labelStyle: string;
  img: string;
  isImg: boolean;
  isFilm: boolean;
  isImgIcon: boolean;
  isQuote: boolean;
  isWave: boolean;
  isDoc: boolean;
  isBook: boolean;
};

export type SourceRowPictures = { img?: string; poster?: string };

type DesignCode = {
  thumb(
    family: string,
    label: string,
    pictures: SourceRowPictures,
  ): LiftedThumb;
  stStyle(tone: string): string;
  rowStyle(row: { fresh: boolean }): string;
};

const code = {
  wide: liftedCode(true) as unknown as DesignCode,
  narrow: liftedCode(false) as unknown as DesignCode,
};

export type LiftedSourceRowValues = {
  id: string;
  rowClick: (event: MouseEvent<HTMLElement>) => void;
  style: string;
  t: LiftedThumb;
  title: string;
  open: () => void;
  len: string;
  hideAct: () => void;
  hideAria: string;
  hideLabel: string;
  sub: ReactNode;
  hasWhy: boolean;
  why: string;
  hasMoments: boolean;
  momLabel: string;
  statusStyle: string;
  status: string;
  date: string;
  hasDate: boolean;
  logged: string;
};

export function liftedSourceRowValues(
  row: SourceRowData,
  options: {
    wide: boolean;
    fresh: boolean;
    hidden: boolean;
    onOpen: () => void;
    onToggleHidden: () => void;
    processingControls?: ReactNode;
    pictures?: SourceRowPictures;
  },
): LiftedSourceRowValues {
  const design = options.wide ? code.wide : code.narrow;
  const date = options.fresh ? "today" : row.date;
  return {
    id: row.id,
    // A click on the row opens it, unless it was on one of its buttons.
    rowClick: (event) => {
      if (
        !(event.target as HTMLElement).closest(
          "button, a, [data-source-processing]",
        )
      )
        options.onOpen();
    },
    // Real titles and bibliography metadata can contain unbroken tokens.
    // Let the text shrink the grid's min-content contribution, preserving the
    // lifted title clamp and the nonshrinking Hide action.
    style:
      design.rowStyle({ fresh: options.fresh }) + ";overflow-wrap:anywhere",
    t:
      row.kindLabel === "PDF" && options.pictures?.img
        ? design.thumb("img", row.kindLabel, options.pictures)
        : design.thumb(row.family, row.kindLabel, options.pictures ?? {}),
    title: row.title,
    open: options.onOpen,
    len: row.length,
    hideAct: options.onToggleHidden,
    hideAria: `${options.hidden ? "Show in Sources: " : "Hide source: "}${row.title}`,
    hideLabel: options.hidden ? "Show in Sources" : "Hide",
    sub: options.processingControls ?? row.listSub ?? row.sub,
    // Why-added notes and moments are not in the catalog yet.
    hasWhy: false,
    why: "",
    hasMoments: false,
    momLabel: "",
    statusStyle:
      design.stStyle(row.status.tone) +
      (row.kindLabel === "PDF" ? ";white-space:normal" : ""),
    status: row.status.text,
    date,
    hasDate: Boolean(date),
    logged: row.logged,
  };
}
