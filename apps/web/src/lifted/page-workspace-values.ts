import type { ReactNode, Ref } from "react";
import type { LiftedPageWorkspaceProps } from "./page-workspace.generated.tsx";
import { liftedCode } from "./page-workspace-code.generated.ts";

const { SEG, TAG } = liftedCode();
type Rect = { x: number; y: number; width: number; height: number };
type Region = {
  id: string;
  kind: "text" | "box";
  shape: "lines" | "box";
  box: Rect;
  lineBoxes?: Rect[] | undefined;
};
export type DisplayPageRevision = {
  revision: number;
  capture: { width: number; height: number };
  groups: { id: string; name: string; regions: Region[] }[];
};

export function regionRects(region: Region): Rect[] {
  return region.shape === "lines" ? (region.lineBoxes ?? []) : [region.box];
}

type Data = {
  title: string;
  revision?: DisplayPageRevision | undefined;
  latestRevision?: number | undefined;
  picture?: ReactNode;
  captureMessage?: string | undefined;
  loading?: boolean | undefined;
  fit?: boolean | undefined;
  width?: number | undefined;
  selectedGroup?: string | undefined;
  openGroups?: readonly string[] | undefined;
  spotlight?: boolean | undefined;
  paneRef?: Ref<HTMLDivElement> | undefined;
  onBack?: () => void;
  onFit?: (fit: boolean) => void;
  onGroup?: (id: string) => void;
  onSpotlight?: () => void;
  onLatest?: () => void;
};

export function pageWorkspaceValues(data: Data): LiftedPageWorkspaceProps {
  const revision = data.revision;
  const groups = revision?.groups ?? [];
  const fit = data.fit ?? true;
  const hasPic = !!revision;
  const width = revision
    ? Math.min(revision.capture.width, data.width ?? revision.capture.width)
    : 0;
  const ratio = revision ? width / revision.capture.width : 1;
  const changed =
    !!revision &&
    data.latestRevision !== undefined &&
    data.latestRevision > revision.revision;
  const selected = groups.find((group) => group.id === data.selectedGroup);
  const spot = !!data.spotlight && !!selected?.regions.length;
  const cards: LiftedPageWorkspaceProps["cards"] = groups.map((group) => {
    const open = data.openGroups?.includes(group.id) ?? false;
    const summary =
      group.regions.length +
      (group.regions.length === 1 ? " region" : " regions");
    return {
      id: group.id,
      name: group.name,
      summary,
      caret: open ? "▴" : "▾",
      excerpt: group.regions.length
        ? "Saved highlight regions"
        : "No regions yet",
      toggle: () => data.onGroup?.(group.id),
      exp: open,
      aria: group.name + ", " + summary,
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
          (region.kind === "text" ? "Text region " : "Drawn box ") +
          (index + 1);
        return {
          id: region.id,
          tag: region.kind === "box" ? "Box" : "Text",
          tagStyle: TAG(region.kind),
          text,
          pick: undefined,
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
    picLine: revision
      ? "Page picture · revision " + revision.revision
      : "No page picture",
    fitPressed: fit,
    setFit: () => data.onFit?.(true),
    fitStyle: SEG(fit, false),
    fullPressed: !fit,
    setFull: () => data.onFit?.(false),
    fullStyle: SEG(!fit, false),
    zoomLabel: hasPic ? Math.round(ratio * 100) + "%" : "—",
    toolsOn: hasPic,
    wordsPressed: false,
    setWords: undefined,
    noOcr: false,
    wordsStyle: SEG(false, false),
    boxPressed: false,
    setBox: undefined,
    boxStyle: SEG(false, false),
    spotPressed: spot,
    toggleSpot: data.onSpotlight,
    spotOff: !selected?.regions.length,
    spotStyle: SEG(spot, !selected?.regions.length),
    toolHint: "Choose a group to see its outlines on the page.",
    prepOn: !!data.loading,
    prepPct: "",
    prepBar: "",
    prepStep: "Loading saved Page",
    preparationNote: "Reading the saved catalog revision.",
    noPic: !hasPic && !data.loading,
    captureMessage:
      data.captureMessage ??
      "No saved picture for this view. The article text and its quotes are unaffected. Highlights need a picture of the page.",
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
    sizerRef: undefined,
    pageAria: "Saved page picture",
    pageDown: undefined,
    pageKey: undefined,
    pageFocus: undefined,
    pageBlur: undefined,
    szW: width,
    szH: revision ? Math.round(revision.capture.height * ratio) : 0,
    cursor: "default",
    paneRef: data.paneRef,
    recapBanner: changed,
    recaptureLabel: "Changed since this revision was opened",
    recaptureMessage: changed
      ? "Revision " +
        revision.revision +
        " remains displayed. Saved revision " +
        data.latestRevision +
        " is available."
      : "",
    reviewLabel: "View latest saved revision",
    startReview: data.onLatest,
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
    idleOn: hasPic,
    idleHead: "Highlight groups",
    idleHeadStyle:
      "margin:0;font:600 10.5px/1.3 Inter,sans-serif;letter-spacing:.09em;text-transform:uppercase;color:#c3c8d0",
    idleHint: "Choose a group to see its outlines on the page.",
    addingOn: false,
    stopAdd: undefined,
    listOn: hasPic,
    listHead: "Highlight groups (" + groups.length + ")",
    toastOn: false,
    toastMsg: "",
    toastUndo: false,
    undo: undefined,
    emptyA: groups.length === 0,
    emptyText: "No highlight groups. This Page stays in the Library.",
    cards,
    canEdit: hasPic,
    addPageOn: false,
    addPage: undefined,
    savedOn: hasPic,
    saveStateText: revision
      ? "Page · all changes saved · revision " + revision.revision
      : "",
    saveStateStyle:
      "font:600 12px/1.35 Inter,sans-serif;outline:none;color:#9ed6b4",
    saveFailed: false,
    retrySave: undefined,
    usesOn: false,
    usesNote: "",
    saveNote:
      "Saved catalog revision. Editing controls are not connected in this draft.",
    viewOnly: false,
    railKey: undefined,
    bodyGrid:
      "flex:1 1 auto;min-height:0;display:grid;grid-template-columns:minmax(0,1fr) clamp(300px, 35vw, 380px)",
    picDisp: "flex",
    picture: data.picture,
  };
}
