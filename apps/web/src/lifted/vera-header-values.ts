/**
 * The lifted VERA header's template values in Research (RS-DF-10, #253), made
 * from the signed-in session and the open project with the design's own code
 * (vera-header-code.generated.ts). The design builds the same values in its
 * render (TL1104 VERA shell r2, lines 702–737); every style string below is
 * the design's expression for Research mode, with the design's sample data
 * replaced by the app's.
 *
 * Authoring uses the design's disabled rollout gate until the shared owner
 * front door provides the admitted project's canonical mode address. Presence
 * keeps its width but is hidden in Research, as designed.
 */
import type { ComponentProps, MouseEvent } from "react";

import type { ProjectRole } from "@research-video/contracts";

import { liftedCode } from "./vera-header-code.generated.ts";
import type { LiftedVeraHeaderProps } from "./vera-header.generated.tsx";

type DesignCode = {
  seg(on: boolean, disabled: boolean): string;
  /** A side of the mode switch: Research is gold, Authoring blue (#848). */
  side(blue: boolean, on: boolean, disabled: boolean): string;
};
const design = liftedCode() as unknown as DesignCode;

export type ResearchTabKey = "sources" | "library";

export type VeraHeaderUi = {
  /** Which header popover is open. */
  open: "acct" | "settings" | "vs" | null;
  /** The Authoring switch's "Coming later" tooltip. */
  naTip: boolean;
  /** The gear's "Project settings" tooltip. */
  gearTip: boolean;
};

export type VeraHeaderInput = {
  projectName: string;
  role: ProjectRole;
  veraAdministrator?: boolean;
  /** The signed-in member; `handle` when the session names one. */
  account: { name: string; handle?: string | undefined };
  wide: boolean;
  tab: ResearchTabKey | undefined;
  /** Counts the app has loaded; a missing count shows blank. */
  counts: Partial<Record<ResearchTabKey, number>>;
  sync: "synced" | "failed";
  onGoHome?(): void;
  authoringHref?: string | undefined;
  authoringGated?: boolean | undefined;
  onTab(tab: ResearchTabKey): void;
  onSyncRetry(): void;
  ui?: VeraHeaderUi;
  onUi?(next: Partial<VeraHeaderUi>): void;
  /**
   * The header outside a project (design line 711, `hdrHome`): "Projects" and
   * New project in place of the project's title, switch, status and settings,
   * and no row 2. The design shows it on Home and to someone who is not a
   * member of the project they opened.
   */
  home?: { onNew(): void; canStartProjects?: boolean } | undefined;
  /** The gear opens Project settings (only once the app can fill it). */
  settings?: boolean | undefined;
  viewSettings?: boolean | undefined;
};

export type VeraHeaderValues = Omit<
  LiftedVeraHeaderProps,
  "settingsPanel" | "viewSettingsPanel" | "accountMenu"
> & { hdrProj: boolean; hdrHome: boolean; isRes: boolean; isAuth: boolean };

const ROLE: Record<ProjectRole, { name: string; key: "P" | "E" | "R" | "V" }> =
  {
    owner: { name: "Producer", key: "P" },
    administrator: { name: "Producer", key: "P" },
    editor: { name: "Editor", key: "E" },
    researcher: { name: "Researcher", key: "R" },
    viewer: { name: "Viewer", key: "V" },
  };

/** The design's `ini`: the first letters of the name's words, at most two. */
export function initials(name: string) {
  return name
    .split(/[\s-]+/)
    .filter(Boolean)
    .map((word) => word[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
}

const prevent = (event?: { preventDefault?: () => void }) =>
  event?.preventDefault?.();

export function headerControlReason(
  control: "authoring" | "view" | "gear" | "home",
  mounted: boolean,
  /** The account's rollout gate (#306), with the approved design's words. */
  authoringGated = false,
): string | undefined {
  if (control === "authoring" && authoringGated) return "Not available yet";
  if (control === "authoring") return mounted ? undefined : "Coming later";
  if (control === "view")
    return mounted
      ? undefined
      : "View settings are unavailable in this context.";
  if (mounted) return undefined;
  return control === "gear"
    ? "Project settings are unavailable in this context."
    : "Project Home is unavailable in this context.";
}

export function veraHeaderValues(input: VeraHeaderInput): VeraHeaderValues {
  const { wide } = input;
  const authoringEnabled = Boolean(
    input.authoringHref && !input.home && !input.authoringGated,
  );
  const ui = input.ui ?? { open: null, naTip: false, gearTip: false };
  const setUi = input.onUi ?? (() => {});
  const role = ROLE[input.role];
  const roleName = input.veraAdministrator ? "Administrator" : role.name;
  // In Research only a Viewer is read only (design line 610, isAuth false).
  const ro = role.key === "V";
  const syncF = input.sync === "failed";
  const who = input.account.handle
    ? [input.account.name, `@${input.account.handle}`]
    : [input.account.name];
  type AnchorClick = NonNullable<ComponentProps<"a">["onClick"]>;
  return {
    hdrHome: Boolean(input.home),
    canStartProjects: input.home?.canStartProjects !== false,
    hdrProj: !input.home,
    isRes: !input.home,
    isAuth: false,
    goHome: (event) => {
      prevent(event);
      input.onGoHome?.();
    },
    openNew: input.home ? () => input.home?.onNew() : undefined,
    navStyle:
      "flex:0 0 auto;display:flex;flex-wrap:wrap;align-items:center;row-gap:6px;column-gap:8px;padding:" +
      (wide ? "8px 14px" : "7px 10px") +
      ";background:#161920;border-bottom:1px solid #262b33;position:relative;z-index:70",
    l1Style:
      "flex:0 0 100%;display:flex;align-items:center;gap:" +
      (wide ? "12px" : "8px") +
      ";min-height:42px;min-width:0",
    projName: input.projectName,
    wide,
    swR: {
      href: "#research",
      cur: "page",
      style: design.side(false, true, false) + ";border-radius:5px 0 0 5px",
      go: prevent as AnchorClick,
    },
    swA: {
      href: authoringEnabled ? input.authoringHref : "#authoring",
      cur: "false",
      dis: authoringEnabled ? "false" : "true",
      desc: authoringEnabled ? undefined : "na-tip",
      style:
        design.side(true, false, !authoringEnabled) +
        ";border-radius:0 5px 5px 0",
      go: authoringEnabled ? undefined : (prevent as AnchorClick),
      tipIn: authoringEnabled ? undefined : () => setUi({ naTip: true }),
      tipOut: authoringEnabled ? undefined : () => setUi({ naTip: false }),
    },
    // The generated tooltip has fixed legacy copy. The handwritten header renders the replacement.
    naTip: false,
    chip: roleName + (ro ? " · read only" : ""),
    chipAria: "Your role: " + roleName + (ro ? ", read only" : ""),
    chipPad: role.key === "R" ? " · read only" : "",
    statusStyle:
      "display:flex;align-items:center;gap:" +
      (wide ? "12px" : "8px") +
      ";flex:0 0 auto;height:26px;padding-left:" +
      (wide ? "12px" : "10px") +
      ";border-left:1px solid #2f353e",
    syncDot:
      "width:7px;height:7px;border-radius:999px;background:" +
      (syncF ? "#e07a7a" : "#6fbf8a"),
    syncStyle: syncF
      ? "font:600 12px/1 Inter,sans-serif;color:#f6d4d4;white-space:nowrap"
      : "font:500 12px/1 Inter,sans-serif;color:#bfe3c9;white-space:nowrap",
    syncLabel: syncF ? "Sync failed" : "Synced",
    syncFailed: syncF,
    syncRetry: () => input.onSyncRetry(),
    // Presence keeps its width but is hidden in Research, so it names no one.
    presStyle:
      "display:inline-flex;visibility:hidden;align-items:center;gap:6px;flex:0 0 auto;color:#e6dcf5;font:500 12px/1 Inter,sans-serif;white-space:nowrap",
    presHidden: "true",
    presIni: "",
    presLabel: "",
    presAria: "",
    gearTip: ui.gearTip && ui.open === null,
    gearTipIn: () => setUi({ gearTip: true }),
    gearTipOut: () => setUi({ gearTip: false }),
    gearTipKey: (event) => {
      if (event.key === "Escape" && ui.gearTip) {
        event.stopPropagation();
        setUi({ gearTip: false });
      }
    },
    gearExp: ui.open === "settings" ? "true" : "false",
    gearToggle: input.settings
      ? () =>
          setUi({
            open: ui.open === "settings" ? null : "settings",
            naTip: false,
            gearTip: false,
          })
      : undefined,
    vsExp: ui.open === "vs" ? "true" : "false",
    vsToggle: input.viewSettings
      ? () =>
          setUi({
            open: ui.open === "vs" ? null : "vs",
            gearTip: false,
            naTip: false,
          })
      : undefined,
    acctExp: ui.open === "acct" ? "true" : "false",
    acctToggle: () => setUi({ open: ui.open === "acct" ? null : "acct" }),
    acctAria: "Account: " + who.join(", "),
    acctTitle: who.join(" · "),
    ini: initials(input.account.name),
    who: input.account.name,
    resTabs: (
      [
        ["sources", "Sources"],
        ["library", "Library"],
      ] as const
    ).map(([k, label]) => ({
      k,
      label,
      n: input.counts[k] === undefined ? "" : String(input.counts[k]),
      href: "#" + k,
      cur: input.tab === k ? "page" : "false",
      style: design.seg(input.tab === k, false),
      go: (event: MouseEvent<HTMLAnchorElement>) => {
        event.preventDefault();
        input.onTab(k);
      },
    })),
    canEdit: !ro,
    buildLabel: ro ? "Build results" : "Build",
  };
}
