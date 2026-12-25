import type { ReactNode, Ref } from "react";
import type { LiftedPageWorkspaceProps } from "./page-workspace.generated.tsx";
import { liftedCode } from "./page-workspace-code.generated.ts";
import {
  hasConflictingSavedHead,
  hasNewerSavedPage,
  reviewMatchesPage,
  validPageGroupName,
  validReviewBox,
  type DisplayPageEdit,
  type OwnPageReview,
  type DisplayPage,
  type DisplayPageRevision,
} from "../page-workspace-data.ts";

import { selectPageRecaptureState } from "../page-recapture-state.ts";
import {
  reviewDecisionState,
  type ReviewBox,
  type ReviewDecisions,
  type ReviewDraft,
} from "../page-review-decisions.ts";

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

export function pagePictureSubtitle(
  page: DisplayPage | null | undefined,
  state: PagePictureState | undefined,
): string {
  if (state === "loading") return "Loading saved page picture…";
  if (!page) return "No page picture";
  const revision = page.revision.revision;
  if (state !== "ready")
    return "Page picture unavailable · revision " + revision;
  const fallback = "Page picture · revision " + revision;
  const metadata = page.captureMetadata;
  if (!metadata || metadata.captureId !== page.revision.capture.captureId)
    return fallback;
  const when = new Date(metadata.confirmedAt);
  if (!Number.isFinite(when.getTime())) return fallback;
  const date = new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(when);
  const time = new Intl.DateTimeFormat("en-GB", {
    hour: "numeric",
    minute: "2-digit",
    hourCycle: "h12",
    timeZone: "UTC",
  }).format(when);
  // The retention receipt records confirmation, not acquisition kind or time.
  return "Page picture · Picture confirmed, " + date + ", " + time + " UTC";
}

export type PageReviewView = {
  own: OwnPageReview;
  entered: boolean;
  verified: boolean;
  replacementState: PagePictureState;
  busy: boolean;
  decisions: ReviewDecisions;
  draft?: ReviewDraft | undefined;
  onStart?: () => void;
  onRemove?: (regionId: string, nextRegionId: string | undefined) => void;
  onRedraw?: (regionId: string) => void;
  onConfirmDraft?: () => void;
  onCancelDraft?: () => void;
  onSave?: () => void;
  onDiscard?: () => void;
};

export type PageBoxDraft = {
  id: string;
  box: ReviewBox | undefined;
  groupId: string;
  newName: string;
  editing: boolean;
};

export function canConfirmPageBox(
  page: DisplayPage,
  draft: PageBoxDraft,
): boolean {
  if (!draft.box || !validReviewBox(draft.box, page.revision.capture))
    return false;
  const group = page.revision.groups.find((g) => g.id === draft.groupId);
  return draft.editing
    ? !!group?.regions.some((r) => r.id === draft.id && r.kind === "box")
    : draft.groupId === "__new"
      ? validPageGroupName(draft.newName.trim())
      : !!group;
}

export function pageBoxEdit(
  page: DisplayPage,
  draft: PageBoxDraft,
  newGroupId: () => string,
): DisplayPageEdit | undefined {
  if (!canConfirmPageBox(page, draft) || !draft.box) return undefined;
  if (draft.editing)
    return {
      kind: "set_region_geometry",
      groupId: draft.groupId,
      regionId: draft.id,
      box: draft.box,
    };
  const region = {
    id: draft.id,
    kind: "box",
    shape: "box",
    box: draft.box,
  } as const;
  return draft.groupId === "__new"
    ? {
        kind: "add_group",
        groupId: newGroupId(),
        name: draft.newName.trim(),
        region,
      }
    : { kind: "add_region", groupId: draft.groupId, region };
}

type Data = {
  review?: PageReviewView | undefined;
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
  editBusy?: boolean;
  rename?: { groupId: string; name: string } | undefined;
  onRename?: (groupId: string, name: string) => void;
  onRenameChange?: (name: string) => void;
  onRenameCancel?: () => void;
  onMoveNew?: (groupId: string, regionId: string) => void;
  onEdit?: (edit: DisplayPageEdit) => void;
  boxDraft?: PageBoxDraft | undefined;
  /** Set when the page's words can be selected. */
  onWords?: (() => void) | undefined;
  onBoxStart?: () => void;
  onBoxEdit?: (groupId: string, regionId: string) => void;
  onBoxDestination?: (groupId: string) => void;
  onBoxName?: (name: string) => void;
  onBoxConfirm?: () => void;
  onBoxCancel?: (() => void) | undefined;
};

export function pageWorkspaceValues(data: Data): LiftedPageWorkspaceProps {
  const revision = data.page?.revision;
  const groups = revision?.groups ?? [];
  const fit = data.fit ?? true;
  const canWrite = data.canWrite ?? true;
  const candidate = data.review;
  const own =
    canWrite &&
    candidate &&
    data.page &&
    reviewMatchesPage(candidate.own, data.page)
      ? candidate.own
      : undefined;
  const recap = selectPageRecaptureState(
    data.page,
    data.latestPage,
    own
      ? {
          projectId: own.projectId,
          sourceId: own.sourceId,
          pageId: own.pageId,
          baseRevision: own.review.baseHead.revision,
          baseRevisionHash: own.review.baseHead.revisionHash,
        }
      : undefined,
  );
  const pending = recap === "review-recapture" && !!own;
  const reviewing = pending && !!candidate?.entered;
  const state = reviewing ? candidate!.replacementState : data.pictureState;
  const loading = state === "loading";
  const hasPic = !!revision && state === "ready";
  const capture = reviewing ? own!.review.capture : revision?.capture;
  const size = capture
    ? rasterSize(capture, fit, data.paneWidth)
    : { width: 0, height: 0, zoomLabel: "—" };
  const changed = recap === "view-latest-saved-revision";
  const earlier = groups.flatMap((g) => g.regions);
  const decisionState = reviewing
    ? reviewDecisionState(own!, earlier, candidate!.decisions)
    : undefined;
  const draft =
    reviewing &&
    own!.review.regions.some((r) => r.regionId === candidate?.draft?.regionId)
      ? candidate?.draft
      : undefined;
  const actionable = reviewing && !!candidate?.verified && !candidate.busy;
  const canDecide = actionable && hasPic;
  const canSave =
    canDecide &&
    !!decisionState?.complete &&
    !candidate?.draft &&
    !!candidate?.onSave;
  const canConfirm =
    canDecide &&
    !!draft?.box &&
    validReviewBox(draft.box, own!.review.capture) &&
    !!candidate?.onConfirmDraft;
  const actionStyle = (on: boolean, enabled: boolean) =>
    "height:28px;padding:0 9px;border:1px solid " +
    (on ? "#c49b50" : "#353b45") +
    ";border-radius:5px;background:" +
    (on ? "#332a19" : "#1c2028") +
    ";color:" +
    (enabled ? "#e7e4dd" : "#9aa1ab") +
    ";cursor:" +
    (enabled ? "pointer" : "not-allowed");
  const rvItems: LiftedPageWorkspaceProps["rvItems"] = reviewing
    ? groups.flatMap((g) =>
        g.regions.map((region, index) => {
          const row = decisionState!.progress.rows.find(
            (r) => r.regionId === region.id,
          )!;
          const outcome = own!.review.regions.find(
            (r) => r.regionId === region.id,
          )!;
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
            group: g.name,
            outcome:
              outcome.outcome === "ambiguous"
                ? "Ambiguous on the new picture"
                : "Not found on the new picture",
            outColor: "#e0c58e",
            acts: [
              {
                label: "Redraw as box",
                k: "redraw",
                on: row.decision === "redraw",
                style: actionStyle(
                  row.decision === "redraw",
                  canDecide && !!candidate?.onRedraw,
                ),
                go:
                  canDecide && candidate?.onRedraw
                    ? () => candidate.onRedraw!(region.id)
                    : undefined,
              },
              {
                label: "Remove",
                k: "remove",
                on: row.decision === "remove",
                style: actionStyle(
                  row.decision === "remove",
                  canDecide && !!candidate?.onRemove,
                ),
                go:
                  canDecide && candidate?.onRemove
                    ? () => {
                        const next = new Map(candidate.decisions).set(
                          region.id,
                          { regionId: region.id, decision: "remove" },
                        );
                        candidate.onRemove!(
                          region.id,
                          reviewDecisionState(own!, earlier, next, region.id)
                            .nextRegionId,
                        );
                      }
                    : undefined,
              },
            ],
            decided:
              row.decision === "redraw"
                ? "Redrawn"
                : row.decision === "remove"
                  ? "Removed"
                  : "",
          };
        }),
      )
    : [];
  const conflict =
    !!data.page &&
    !!data.latestPage &&
    hasConflictingSavedHead(data.page, data.latestPage);
  const canEditGroups =
    canWrite &&
    hasPic &&
    !reviewing &&
    !changed &&
    !conflict &&
    !data.editBusy &&
    !!data.onEdit;
  const savedDraft = canWrite && !reviewing ? data.boxDraft : undefined;
  const canConfirmBox =
    !!data.page &&
    !!savedDraft &&
    canEditGroups &&
    canConfirmPageBox(data.page, savedDraft) &&
    !!data.onBoxConfirm;
  const addRegionIdle = canWrite && hasPic && !reviewing;
  const matchingEmpty = addRegionIdle && groups.length === 0 && !conflict;
  const selected = groups.find((group) => group.id === data.selectedGroup);
  const canSpot =
    !reviewing && !savedDraft && hasPic && !!selected?.regions.length;
  const spot = !!data.spotlight && canSpot;
  const cards: LiftedPageWorkspaceProps["cards"] = groups.map((group) => {
    const open = data.openGroups?.includes(group.id) ?? false;
    const summary = groupSummary(group.regions);
    const renaming = canEditGroups && data.rename?.groupId === group.id;
    const renameVal = renaming ? data.rename!.name : "";
    const renameValid =
      validPageGroupName(renameVal.trim()) && renameVal.trim() !== group.name;
    const renameSave = () => {
      if (renaming && renameValid)
        data.onEdit?.({
          kind: "rename_group",
          groupId: group.id,
          name: renameVal.trim(),
        });
    };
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
      renaming,
      renameVal,
      renameSet: renaming
        ? (event) => data.onRenameChange?.(event.target.value)
        : undefined,
      renameKey: renaming
        ? (event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              renameSave();
            }
            if (event.key === "Escape") {
              event.preventDefault();
              data.onRenameCancel?.();
            }
          }
        : undefined,
      renameErrOn: renaming && !validPageGroupName(renameVal.trim()),
      renameErr: "Enter a name (1–200 characters).",
      renameSave: renaming ? renameSave : undefined,
      renameOff: !renameValid,
      renameSaveStyle:
        "height:26px;padding:0 9px;border:1px solid #c49b50;border-radius:5px;background:#c49b50;color:#14171c;font:600 11.5px/1 Inter,sans-serif;cursor:pointer",
      renameCancel: renaming ? data.onRenameCancel : undefined,
      none: !group.regions.length,
      renameOpen: canEditGroups
        ? () => data.onRename?.(group.id, group.name)
        : undefined,
      renameAria: "Rename group " + group.name,
      removeGroup: canEditGroups
        ? () => data.onEdit?.({ kind: "remove_group", groupId: group.id })
        : undefined,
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
          pick:
            hasPic && !reviewing
              ? () => data.onRegion?.(group.id, region.id)
              : undefined,
          pickAria: "Show on the page: " + text,
          edit:
            canEditGroups && region.kind === "box" && data.onBoxEdit
              ? () => data.onBoxEdit?.(group.id, region.id)
              : undefined,
          editAria: "Edit region: " + text,
          moveOpts: groups
            .filter((g) => g.id !== group.id)
            .map((g) => ({ id: g.id, label: g.name })),
          move: canEditGroups
            ? (event) => {
                const toGroupId = event.target.value;
                if (toGroupId === "__new")
                  data.onMoveNew?.(group.id, region.id);
                else if (
                  toGroupId !== group.id &&
                  groups.some((g) => g.id === toGroupId)
                )
                  data.onEdit?.({
                    kind: "move_region",
                    groupId: group.id,
                    regionId: region.id,
                    toGroupId,
                  });
              }
            : () => {},
          moveAria: "Move region to another group: " + text,
          remove: canEditGroups
            ? () =>
                data.onEdit?.({
                  kind: "remove_region",
                  groupId: group.id,
                  regionId: region.id,
                })
            : undefined,
          removeAria: "Remove region: " + text,
          rowStyle:
            "display:grid;gap:5px;min-width:0;padding:6px;border-radius:6px;border:1px solid transparent;background:transparent",
        };
      }),
    };
  });
  return {
    backLabel: "Sources",
    onBack: data.onBack,
    title: data.title,
    picLine: reviewing
      ? loading
        ? "Loading replacement picture…"
        : hasPic
          ? "Replacement picture · under review"
          : "Replacement picture unavailable"
      : pagePictureSubtitle(data.page, data.pictureState),
    fitPressed: fit,
    setFit: () => data.onFit?.(true),
    fitStyle: SEG(fit, false),
    fullPressed: !fit,
    setFull: () => data.onFit?.(false),
    fullStyle: SEG(!fit, false),
    zoomLabel: hasPic ? size.zoomLabel : "—",
    toolsOn: canWrite && !reviewing,
    wordsPressed: false,
    setWords: data.onWords,
    noOcr: false,
    wordsStyle: SEG(false, !data.onWords),
    boxPressed: canWrite && !reviewing,
    setBox: canEditGroups ? data.onBoxStart : undefined,
    boxStyle: SEG(canWrite && !reviewing, !canEditGroups),
    spotPressed: spot,
    toggleSpot: reviewing ? undefined : data.onSpotlight,
    spotOff: !canSpot,
    spotStyle: SEG(spot, !canSpot),
    toolHint: reviewing
      ? draft
        ? "Draw a box on the new picture, then confirm it."
        : loading
          ? "Loading the replacement picture; earlier geometry remains saved."
          : hasPic
            ? "Decide each earlier region on the replacement picture."
            : "Replacement picture unavailable; earlier geometry remains saved."
      : spot
        ? "Spotlight preview of " +
          selected?.name +
          ": what the video will show. Click elsewhere or press Escape to return to outlines."
        : hasPic
          ? canWrite
            ? "Draw a box on the page picture, or choose Draw box to enter pixel coordinates. Choose a group to see its outlines."
            : "Viewing only. Choose a group to see its outlines on the page."
          : "Highlights need a picture of the page.",
    prepOn: loading,
    prepPct: "",
    prepBar: "",
    prepStep: reviewing ? "Loading replacement picture" : "Loading saved Page",
    preparationNote: reviewing
      ? "Reading the exact recapture review raster."
      : "Reading the saved catalog revision.",
    noPic: !hasPic && !loading,
    captureMessage:
      data.captureMessage ??
      (reviewing
        ? "The replacement picture could not be displayed. The saved revision is unchanged."
        : revision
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
    pageAria: reviewing ? "Replacement page picture" : "Saved page picture",
    pageDown: undefined,
    pageKey:
      canEditGroups && data.onBoxStart
        ? (event) => {
            if (event.key === "Enter" && event.target === event.currentTarget) {
              event.preventDefault();
              data.onBoxStart?.();
            }
          }
        : undefined,
    pageFocus: undefined,
    pageBlur: undefined,
    szW: size.width,
    szH: size.height,
    cursor: canEditGroups && !spot ? "crosshair" : "default",
    paneRef: data.paneRef,
    recapBanner: changed || (pending && !reviewing),
    recaptureLabel: changed
      ? "Changed since this revision was opened"
      : pending
        ? "Recapture ready for review"
        : "Changed since this revision was opened",
    recaptureMessage: changed
      ? "Revision " +
        data.page!.head.revision +
        " remains displayed. Saved revision " +
        data.latestPage!.head.revision +
        " is available."
      : pending
        ? "Revision " +
          data.page!.head.revision +
          " stays saved until you use the replacement as a revision."
        : "",
    reviewLabel: changed
      ? "View latest saved revision"
      : pending
        ? "Review recapture"
        : "View latest saved revision",
    startReview: changed
      ? data.onLatest
      : pending && !reviewing && candidate?.verified && !candidate.busy
        ? candidate.onStart
        : undefined,
    reviewing,
    rvDone: decisionState?.progress.completed ?? 0,
    rvTotal: decisionState?.progress.total ?? 0,
    rvItems,
    useRevLabel: reviewing ? "Use as revision " + (revision!.revision + 1) : "",
    useRev: canSave ? candidate?.onSave : undefined,
    useRevOff: !canSave,
    useRevStyle: reviewing ? actionStyle(false, canSave) : "",
    keepRevLabel: reviewing ? "Discard recapture" : "",
    keepRev: actionable ? candidate?.onDiscard : undefined,
    hasDraft: !!draft || !!savedDraft,
    draftHead: draft
      ? "Redraw on new picture"
      : savedDraft
        ? savedDraft.editing
          ? "Edit drawn box"
          : "Drawn box"
        : "",
    draftMeta: draft?.box
      ? draft.box.width + " × " + draft.box.height + " px"
      : savedDraft?.box
        ? savedDraft.box.width + " × " + savedDraft.box.height + " px"
        : "",
    draftExcerpt: draft ? "Draw a replacement box, then confirm." : "",
    shapeOn: false,
    shapeLinesP: false,
    shapeLines: undefined,
    shapeLinesS: "",
    shapeBoxP: false,
    shapeBox: undefined,
    shapeBoxS: "",
    shapeHint: "",
    showDest: !!savedDraft && !savedDraft.editing,
    destOpts:
      savedDraft && !savedDraft.editing
        ? [
            ...groups.map((g) => ({
              id: g.id,
              on: g.id === savedDraft.groupId,
              pick: canEditGroups
                ? () => data.onBoxDestination?.(g.id)
                : undefined,
              label: g.name,
              sub: groupSummary(g.regions),
            })),
            {
              id: "__new",
              on: savedDraft.groupId === "__new",
              pick: canEditGroups
                ? () => data.onBoxDestination?.("__new")
                : undefined,
              label: "New group",
              sub: "",
            },
          ]
        : [],
    destNew:
      !!savedDraft && !savedDraft.editing && savedDraft.groupId === "__new",
    newName: savedDraft?.newName ?? "",
    setNewName:
      canEditGroups && savedDraft
        ? (event) => data.onBoxName?.(event.target.value)
        : undefined,
    nameKey: canConfirmBox
      ? (event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            data.onBoxConfirm?.();
          }
        }
      : undefined,
    destHintOn:
      !!savedDraft &&
      savedDraft.groupId === "__new" &&
      !validPageGroupName(savedDraft.newName.trim()),
    destHint: "Enter a name (1–200 characters).",
    confirmLabel: draft
      ? "Confirm redraw"
      : savedDraft?.editing
        ? "Save box"
        : "Confirm box",
    confirmDraft: canConfirm
      ? candidate?.onConfirmDraft
      : canConfirmBox
        ? data.onBoxConfirm
        : undefined,
    confirmOff: !(canConfirm || canConfirmBox),
    confirmStyle:
      draft || savedDraft
        ? actionStyle(false, canConfirm || canConfirmBox)
        : "",
    cancelBtn:
      actionable && draft
        ? candidate?.onCancelDraft
        : savedDraft
          ? data.onBoxCancel
          : undefined,
    idleOn: !!revision && !reviewing && !savedDraft,
    idleHead: addRegionIdle ? "Add a region" : "Highlight groups",
    idleHeadStyle:
      "margin:0;font:600 10.5px/1.3 Inter,sans-serif;letter-spacing:.09em;text-transform:uppercase;color:#c3c8d0",
    idleHint: addRegionIdle
      ? "Draw a box on the page picture, then choose a group and confirm. The page stays fully visible."
      : "Choose a group to see its outlines on the page.",
    addingOn: false,
    stopAdd: undefined,
    listOn: !!revision && !reviewing,
    listHead: "Highlight groups (" + groups.length + ")",
    toastOn: false,
    toastMsg: "",
    toastUndo: false,
    undo: undefined,
    emptyA: groups.length === 0,
    emptyText: "No highlight groups. This Page stays in the Library.",
    cards,
    canEdit: canWrite && hasPic && !reviewing,
    addPageOn: matchingEmpty,
    addPage: undefined,
    savedOn: !!revision && canWrite && !matchingEmpty && !reviewing,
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
