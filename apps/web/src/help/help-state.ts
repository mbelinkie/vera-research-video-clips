/**
 * Whether Help is open, on which page, and which screen it is beside (#840).
 * One store for the whole window: the ? button, the panel, the empty screens
 * and the screens themselves are far apart in the page.
 */
import { useLayoutEffect, useSyncExternalStore, type RefObject } from "react";

import type { HelpArea, HelpScreen, HelpText } from "./help-text.ts";

declare const __VERA_HELP__: HelpText | null;

/** The approved help, or null: then nothing of Help is on any screen. */
export const helpText: HelpText | null =
  typeof __VERA_HELP__ === "undefined" ? null : __VERA_HELP__;

export type HelpFocus = "search" | "page" | "none";
export type HelpState = Readonly<{
  open: boolean;
  /** The page being read, or undefined for the list. */
  page: string | undefined;
  feature: string | undefined;
  /** The screen the page was opened on. */
  openedOn: HelpScreen | undefined;
  query: string;
  area: HelpArea;
  screen: HelpScreen;
  panelParent: HTMLElement | undefined;
  buttonAnchor: HTMLElement | undefined;
  /** What takes the keyboard next; the number makes each request new. */
  focus: Readonly<{ on: HelpFocus; turn: number }>;
  /** How much of the window the panel has taken, 0 while it is closed. */
  width: number;
}>;

const closed = {
  open: false,
  page: undefined,
  feature: undefined,
  openedOn: undefined,
  query: "",
  area: "research",
} as const;
let state: HelpState = {
  ...closed,
  screen: "sources",
  panelParent: undefined,
  buttonAnchor: undefined,
  focus: { on: "none", turn: 0 },
  width: 0,
};
const listeners = new Set<() => void>();
const set = (next: Partial<HelpState>) => {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
};
const focus = (on: HelpFocus) => ({ on, turn: state.focus.turn + 1 });
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export const useHelp = () =>
  useSyncExternalStore(
    subscribe,
    () => state,
    () => state,
  );
export const useHelpWidth = () =>
  useSyncExternalStore(
    subscribe,
    () => state.width,
    () => 0,
  );

/** Whether this person can open Authoring. Nobody can from Research yet. */
export const canOpenAuthoring: boolean = false;

export const help = {
  now: () => state,
  open: () => set({ ...closed, open: true, focus: focus("search") }),
  dismiss: () => set(closed),
  /** Close, and put the keyboard back on the ? button. */
  close() {
    set(closed);
    document.querySelector<HTMLElement>("[data-help-btn]")?.focus();
  },
  read: (page: string, feature?: string) =>
    set({
      open: true,
      page,
      feature,
      query: "",
      openedOn: state.screen,
      focus: focus("page"),
    }),
  list: (area: HelpArea = state.area) =>
    set({
      page: undefined,
      feature: undefined,
      query: "",
      area,
      focus: focus("search"),
    }),
  search: (query: string) => set({ query }),
  clearSearch: () => set({ query: "", focus: focus("search") }),
  setWidth(width: number) {
    if (width !== state.width) set({ width });
  },
};

const places: (Pick<HelpState, "screen" | "panelParent" | "buttonAnchor"> & {
  rank: number;
})[] = [];
const place = () => {
  const top = places.reduce<(typeof places)[number] | undefined>(
    (best, next) => (!best || next.rank >= best.rank ? next : best),
    undefined,
  );
  const screen = top?.screen ?? "sources";
  const panelParent = top?.panelParent;
  const buttonAnchor = top?.buttonAnchor;
  if (
    screen !== state.screen ||
    panelParent !== state.panelParent ||
    buttonAnchor !== state.buttonAnchor
  ) {
    set({ screen, panelParent, buttonAnchor });
  }
};

/**
 * Tells Help which screen this is. Where two apply, the higher rank wins:
 * 0 the header's tab, 1 a source, 2 an empty screen, 3 something open on top.
 */
export function useHelpScreen(
  screen: HelpScreen | undefined,
  rank: number,
  surface?: {
    ref: RefObject<HTMLElement | null>;
    after: string;
    containPanel?: boolean;
  },
) {
  const { ref, after, containPanel } = surface ?? {};
  useLayoutEffect(() => {
    if (!helpText || !screen) return;
    const dialog = ref?.current ?? undefined;
    const buttonAnchor =
      (after && dialog?.querySelector<HTMLElement>(after)) || undefined;
    const entry = {
      screen,
      rank,
      buttonAnchor,
      panelParent: containPanel ? dialog : undefined,
    };
    places.push(entry);
    place();
    return () => {
      places.splice(places.indexOf(entry), 1);
      place();
    };
  }, [screen, rank, ref, after, containPanel]);
}
