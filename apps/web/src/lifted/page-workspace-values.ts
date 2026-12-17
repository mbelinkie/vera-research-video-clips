import type { ReactNode, Ref } from "react";
import type { LiftedPageWorkspaceProps } from "./page-workspace.generated.tsx";
import { liftedCode } from "./page-workspace-code.generated.ts";
import {
  hasConflictingSavedHead,
  hasNewerSavedPage,
  type DisplayPage,
  type DisplayPageRevision,
} from "../page-workspace-data.ts";

const { SEG, TAG } = liftedCode();
type Region = DisplayPageRevision["groups"][number]["regions"][number];
type Rect = Region["box"];

export function regionRects(region: Region): Rect[] {
  return region.shape === "lines" ? (region.lineBoxes ?? []) : [region.box];
}

export function groupSummary(regions: readonly Region[]): string {
  const text = regions.filter((region) => region.kind === "text").length;
  const boxes = regions.length - text;
  const count =
    regions.length + (regions.length === 1 ? " region" : " regions");
  const kinds = [
    text ? text + " text" : "",
    boxes ? boxes + (boxes === 1 ? " box" : " boxes") : "",
  ].filter(Boolean);
  return count + (kinds.length ? " · " + kinds.join(", ") : "");
}

export function regionTag(region: Region): string {
  if (region.kind === "box") return "Box";
  if (region.shape === "box") return "Text · one box";
  const n = regionRects(region).length;
  return "Text · " + n + (n === 1 ? " line" : " lines");
}

// r5 fits the native raster inside the pane with 34px of inset, with a
// 15% floor. Unlike its fixed 1200px synthetic image, a real small raster
// is never upscaled in Fit. Both axes share the same scale.
export function rasterSize(
  capture: Pick<DisplayPageRevision["capture"], "width" | "height">,
  fit: boolean,
  paneWidth: number | undefined,
) {
  const scale =
    !fit || paneWidth === undefined
      ? 1
      : Math.min(1, Math.max(0.15, (paneWidth - 34) / capture.width));
  return {
    width: Math.round(capture.width * scale),
    height: Math.round(capture.height * scale),
    zoomLabel: Math.round(scale * 100) + "%",
  };
}

export type PagePictureState = "loading" | "ready" | "unavailable";

type Data = {
  title: string;
  page?: DisplayPage | null | undefined;
  latestPage?: DisplayPage | null | undefined;
  picture?: ReactNode;
  captureMessage?: string | undefined;
  pictureState?: PagePictureState | undefined;
  fit?: boolean | undefined;
  paneWidth?: number | undefined;
  compact?: boolean | undefined;
  canWrite?: boolean | undefined;
  selectedGroup?: string | undefined;
  openGroups?: readonly string[] | undefined;
  spotlight?: boolean | undefined;
  paneRef?: Ref<HTMLDivElement> | undefined;
  sizerRef?: Ref<HTMLDivElement> | undefined;
  onBack?: () => void;
  onFit?: (fit: boolean) => void;
  onGroup?: (id: string) => void;
  onRegion?: (groupId: string, regionId: string) => void;
  onSpotlight?: () => void;
  onLatest?: () => void;
};

export function pageWorkspaceValues(data: Data): LiftedPageWorkspaceProps {
  const revision = data.page?.revision;
  const groups = revision?.groups ?? [];
  const fit = data.fit ?? true;
  const canWrite = data.canWrite ?? true;
  const loading = data.pictureState === "loading";
  const hasPic = !!revision && data.pictureState === "ready";
  const size = revision
    ? rasterSize(revision.capture, fit, data.paneWidth)
    : { width: 0, height: 0, zoomLabel: "—" };
  const changed =
    !!data.page &&
    !!data.latestPage &&
    hasNewerSavedPage(data.page, data.latestPage);
  const conflict =
    !!data.page &&
    !!data.latestPage &&
    hasConflictingSavedHead(data.page, data.latestPage);
  const selected = groups.find((group) => group.id === data.selectedGroup);
  const canSpot = hasPic && !!selected?.regions.length;
  const spot = !!data.spotlight && canSpot;
  const cards: LiftedPageWorkspaceProps["cards"] = groups.map((group) => {
    const open = data.openGroups?.includes(group.id) ?? false;
    const summary = groupSummary(group.regions);
    return {
      id: group.id,
      name: group.name,
      summary,
      caret: open ? "▴" : "▾",
      excerpt: group.regions.some((region) => region.kind === "text")
        ? "Saved text regions"
        : group.regions.length
          ? "Drawn boxes only"
          : "No regions yet",
      toggle: () => data.onGroup?.(group.id),
      exp: open,
      aria:
        group.name +
        ", " +
        summary +
        (open ? ". Collapse." : ". Expand to see its regions."),
      open,
      renaming: false,
      renameVal: "",
      renameSet: undefined,
      renameKey: undefined,
      renameErrOn: false,
      renameErr: "",
      renameSave: undefined,
      renameOff: true,
      renameSaveStyle: "",
      renameCancel: undefined,
      none: !group.regions.length,
      renameOpen: undefined,
      renameAria: "Rename group " + group.name,
      removeGroup: undefined,
      rmAria: "Remove group " + group.name,
      cardStyle:
        "display:grid;border:1px solid " +
        (selected?.id === group.id ? "#c49b50" : "#262b33") +
        ";border-radius:8px;background:#14171c;min-width:0",
      regions: group.regions.map((region, index) => {
        const text =
          region.kind === "text"
            ? "Text region " + (index + 1)
            : "Drawn box · " +
              region.box.width +
              " × " +
              region.box.height +
              " px";
        return {
          id: region.id,
          tag: regionTag(region),
          tagStyle: TAG(region.kind),
          text,
          pick: hasPic ? () => data.onRegion?.(group.id, region.id) : undefined,
          pickAria: "Show on the page: " + text,
          edit: undefined,
          editAria: "Edit region: " + text,
          moveOpts: groups
            .filter((g) => g.id !== group.id)
            .map((g) => ({ id: g.id, label: g.name })),
          move: () => {},
          moveAria: "Move region to another group: " + text,
          remove: () => {},
          removeAria: "Remove region: " + text,
          rowStyle:
            "display:grid;gap:5px;min-width:0;padding:6px;border-radius:6px;border:1px solid transparent;background:transparent",
        };
      }),
    };
  });
  return {
    backLabel: "Text",
    onBack: data.onBack,
    title: data.title,
    picLine: loading
      ? "Loading saved page picture…"
      : revision
        ? (hasPic ? "Page picture" : "Page picture unavailable") +
          " · revision " +
          revision.revision
        : "No page picture",
    fitPressed: fit,
    setFit: () => data.onFit?.(true),
    fitStyle: SEG(fit, false),
    fullPressed: !fit,
    setFull: () => data.onFit?.(false),
    fullStyle: SEG(!fit, false),
    zoomLabel: hasPic ? size.zoomLabel : "—",
    toolsOn: canWrite,
    wordsPressed: true,
    setWords: undefined,
    noOcr: false,
    wordsStyle: SEG(true, false),
    boxPressed: false,
    setBox: undefined,
    boxStyle: SEG(false, false),
    spotPressed: spot,
    toggleSpot: data.onSpotlight,
    spotOff: !canSpot,
    spotStyle: SEG(spot, !canSpot),
    toolHint: spot
      ? "Spotlight preview of " +
        selected?.name +
        ": what the video will show. Click elsewhere or press Escape to return to outlines."
      : hasPic
        ? canWrite
          ? "Drag across words, or use arrows and Shift+arrows in Text view to select a quote. On the page picture, choose a group to see its outlines."
          : "Viewing only. Choose a group to see its outlines on the page."
        : "Highlights need a picture of the page.",
    prepOn: loading,
    prepPct: "",
    prepBar: "",
    prepStep: "Loading saved Page",
    preparationNote: "Reading the saved catalog revision.",
    noPic: !hasPic && !loading,
    captureMessage:
      data.captureMessage ??
      (revision
        ? "The saved picture could not be displayed. Its revision and groups are unchanged."
        : "No saved picture for this view. The article text and its quotes are unaffected. Highlights need a picture of the page."),
    canSupply: false,
    supplyClosed: true,
    openSupply: undefined,
    supplyOpen: false,
    supplyPicked: false,
    pickSupply: undefined,
    useSupply: undefined,
    supplyNone: true,
    supplyUseStyle: "",
    closeSupply: undefined,
    webNoSupply: false,
    hasPic,
    sizerRef: data.sizerRef,
    pageAria: "Saved page picture",
    pageDown: undefined,
    pageKey: undefined,
    pageFocus: undefined,
    pageBlur: undefined,
    szW: size.width,
    szH: size.height,
    cursor: "default",
    paneRef: data.paneRef,
    recapBanner: changed,
    recaptureLabel: "Changed since this revision was opened",
    recaptureMessage: changed
      ? "Revision " +
        data.page!.head.revision +
        " remains displayed. Saved revision " +
        data.latestPage!.head.revision +
        " is available."
      : "",
    reviewLabel: "View latest saved revision",
    startReview: changed ? data.onLatest : undefined,
    reviewing: false,
    rvDone: 0,
    rvTotal: 0,
    rvItems: [],
    useRevLabel: "",
    useRev: undefined,
    useRevOff: true,
    useRevStyle: "",
    keepRevLabel: "",
    keepRev: undefined,
    hasDraft: false,
    draftHead: "",
    draftMeta: "",
    draftExcerpt: "",
    shapeOn: false,
    shapeLinesP: false,
    shapeLines: undefined,
    shapeLinesS: "",
    shapeBoxP: false,
    shapeBox: undefined,
    shapeBoxS: "",
    shapeHint: "",
    showDest: false,
    destOpts: [],
    destNew: false,
    newName: "",
    setNewName: undefined,
    nameKey: undefined,
    destHintOn: false,
    destHint: "",
    confirmLabel: "",
    confirmDraft: undefined,
    confirmOff: true,
    confirmStyle: "",
    cancelBtn: undefined,
    idleOn: !!revision,
    idleHead: "Highlight groups",
    idleHeadStyle:
      "margin:0;font:600 10.5px/1.3 Inter,sans-serif;letter-spacing:.09em;text-transform:uppercase;color:#c3c8d0",
    idleHint: "Choose a group to see its outlines on the page.",
    addingOn: false,
    stopAdd: undefined,
    listOn: !!revision,
    listHead: "Highlight groups (" + groups.length + ")",
    toastOn: false,
    toastMsg: "",
    toastUndo: false,
    undo: undefined,
    emptyA: groups.length === 0,
    emptyText: "No highlight groups. This Page stays in the Library.",
    cards,
    canEdit: canWrite && hasPic,
    addPageOn: false,
    addPage: undefined,
    savedOn: !!revision && canWrite,
    saveStateText: revision
      ? "Page · all changes saved · revision " + revision.revision
      : "",
    saveStateStyle:
      "font:600 12px/1.35 Inter,sans-serif;outline:none;color:#9ed6b4",
    saveFailed: false,
    retrySave: undefined,
    usesOn: false,
    usesNote: "",
    saveNote: conflict
      ? "Conflicting saved revision identity. The displayed revision is unchanged."
      : "Saved catalog revision.",
    viewOnly: !canWrite,
    railKey: undefined,
    bodyGrid:
      "flex:1 1 auto;min-height:0;min-width:0;display:grid;grid-template-columns:minmax(0,1fr) min(380px,45%);grid-template-rows:minmax(0,1fr)",
    picDisp: "flex",
    picture: data.picture,
  };
}
