import { describeOff, offReason } from "./off-reason.ts";
import {
  ProjectDraftContext,
  SOURCE_ADD_OPEN_DRAFT,
  useExpiryField,
} from "./project-expiry-drafts.tsx";
import {
  readNotificationClip,
  type ClipNotificationTarget,
} from "./notification-navigation.ts";
import {
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
} from "react";
import type { QuoteItem } from "./typed-quote-model.ts";
import {
  locateLibraryNavigation,
  libraryTargetProject,
  matchesLibraryQuote,
  matchesLocatedQuoteDetail,
  type LibraryNavigationTarget,
  type LibraryTargetItem,
} from "./library-quote-navigation.ts";
import {
  importProvenance,
  libraryImportMark,
  type LibraryImportMark,
} from "./library-import-mark.ts";
import { useLibraryImportOrigin } from "./library-import-origin-read.ts";
import { LibraryImportMarkView } from "./library-import-mark-view.tsx";
import type { LibraryAddress } from "./project-address.ts";
import { libraryPlace } from "./library-place.ts";
import { verifyMemberRoster } from "./video-rail-records.ts";
import {
  researchError,
  useResearchRead,
  type ResearchReadState,
} from "./research-refresh.ts";
import { useLibrarySourceReads } from "./library-source-refresh.ts";
export { researchError, useResearchRead } from "./research-refresh.ts";
import {
  LocalOriginalStatus,
  LocalVideoPlayer,
  originalHelp,
  localFilePath,
  registeredFile,
  useLocalOriginal,
} from "./local-file-player.tsx";
import {
  ClipExportStatusSchema,
  ClipTagNameSchema,
  ProjectMemberSummarySchema,
  AudioAssetManifestSchema,
  StillAssetManifestSchema,
  type LibraryEntry,
  type LibrarySort,
  type LibrarySource,
  LibrarySourceSchema,
  type SourceKind,
  type SourceKeywordHitsPage,
  type SourceKeywordHitsQuery,
  type TranscriptionBatchItem,
  type ProjectMemberSummary,
  type VeraAdministrator,
} from "@research-video/contracts";
import { LibraryClipTimes } from "./approximate-times.tsx";
import {
  YouTubePlayer,
  type YouTubePlayerHandle,
  type YouTubePlayerStatus,
} from "./youtube-player.tsx";
import { emptyScreen, HelpEmpty } from "./help/help-empty.tsx";
import { useHelpScreen } from "./help/help-state.ts";
import { useWorkMedia } from "./help/work-width.ts";
import { useCompact } from "./video-source-head.tsx";
import { LiftedStillDetail } from "./lifted/still-detail.generated.tsx";
import {
  stillDetailValues,
  stillPictureForPath,
} from "./lifted/still-detail-values.ts";
import { DesktopLibraryDetailExport } from "./library-detail-export.tsx";
import { WebLibraryDetailExport } from "./library-web-export-panel.tsx";
import {
  readLibraryClipSourceTarget,
  readLocalClipTarget,
  readAudioSelectionTarget,
} from "./library-clip-metadata.ts";
import {
  pdfQuotePage,
  staleKeywordNotice,
  type SourceOpenTarget,
} from "./source-route.ts";
import { LibraryClipMetadataEditor } from "./library-clip-metadata-editor.tsx";
import { LiftedLibraryDetail } from "./lifted/library-detail.generated.tsx";
import {
  detailNotAvailable,
  libraryItemMenuValues,
  liftedLibraryDetailValues,
  type DetailPlayback,
} from "./lifted/library-detail-values.ts";
import { LiftedLibraryItemMenu } from "./lifted/library-item-menu.generated.tsx";
import { LiftedSourceRow } from "./lifted/sources-row.generated.tsx";
import { liftedSourceRowValues } from "./lifted/sources-row-values.ts";
import { LiftedLibraryRow } from "./lifted/library-row.generated.tsx";
import {
  liftedLibraryRowValues,
  pageGroupsText,
} from "./lifted/library-row-values.ts";
import { LiftedLibraryPageThumb } from "./lifted/library-page-thumb.generated.tsx";
import { LiftedLibraryPagePreview } from "./lifted/library-page-preview.generated.tsx";
import { useLibraryThumbnailVisibility } from "./library-thumbnail-visibility.ts";
import { LiftedLibraryArrivals } from "./lifted/library-arrivals.generated.tsx";
import {
  acknowledgeArrivals,
  arrivalPage,
  arrivalText,
  observeArrivals,
  scrollAnchorCandidates,
  scrollAnchorDelta,
  selectedSnapshotItem,
  type ScrollRow,
  type ArrivalState,
} from "./research-arrivals.ts";
import { LiftedLibraryView } from "./lifted/library-view.generated.tsx";
import {
  liftedLibraryViewValues,
  notAvailableControls,
  libraryUnavailableReason,
  type LibraryFilters,
} from "./lifted/library-view-values.ts";
import { KeywordSourcesList } from "./source-keyword-list.tsx";
import { KeywordSourceRow } from "./source-keyword-row.tsx";
import {
  SourceKeywordControls,
  SourceKeywordHeadings,
  SourceKeywordCell,
} from "./source-keyword-controls.tsx";
import {
  newestSources,
  nextSourceSort,
  sourceKeywordCountLine,
  toggleSourceKeyword,
  type SourceKeywordSort,
} from "./source-keyword-values.ts";
import { LiftedSourceHideStatus } from "./lifted/source-hide-status.generated.tsx";
import { liftedSourceHideStatusValues } from "./lifted/source-hide-status-values.ts";
import {
  canChangeHidden,
  canEditLibraryQuote,
} from "./source-action-guards.ts";
import {
  hideNote,
  kindQuery,
  ADD_NEEDS_ROLE,
  liftedSourcesListValues,
  matchesKind,
} from "./lifted/sources-list-values.ts";
import { sourceCreatorName, sourceRowData } from "./source-row-data.ts";
import {
  VeraAdministratorContext,
  resolveMemberName,
} from "./video-rail-records.ts";
import {
  readSourceProcessing,
  processingStatus,
} from "./source-row-processing.ts";
import {
  readSourceRowMedia,
  sourceRowMediaTarget,
  sourceRowYouTubePoster,
  type SourceRowMediaTarget,
  type SourceRowMedia,
} from "./source-row-pictures.ts";
import { SourceRowProcessingControls } from "./source-row-processing-controls.tsx";
import {
  catalogDetailReader,
  readItemSnapshot,
  markLibrarySeen,
  readSourceSnapshot,
  catalogPageWithRecoveryReader,
  keywordPageReader,
  readSourceCounts,
  type CountedSource,
  projectPath,
  setItemHidden,
  deleteLibraryItem,
  keptItemReason,
  setSourceHidden,
  readResearch,
  researchPageSize,
  type ResearchRequest,
} from "./research-library-data.ts";
import {
  ResearchImportDialog,
  initialImportFilters,
  type ImportFilters,
} from "./research-import-dialog.tsx";
import {
  importedLibraryReader,
  importedTargetIds,
  importSessionInterrupted,
  ImportReceiptToast,
} from "./research-import-library.tsx";
import { readPendingImport } from "./research-import-data.ts";
import type {
  DialogImportReceipt,
  DialogImportRequest,
} from "@research-video/contracts";
import { VeraLoading } from "./vera-logo.tsx";

const LibraryPdfPicture = lazy(() =>
  import("./pdf-page-picture.tsx").then(({ LibraryPdfPicture }) => ({
    default: LibraryPdfPicture,
  })),
);
const AudioPlayer = lazy(() =>
  import("./audio-player.tsx").then(({ AudioPlayer }) => ({
    default: AudioPlayer,
  })),
);

export const sourceKinds: Record<SourceKind, string> = {
  youtube: "YouTube",
  web_page: "Web page",
  image: "Image",
  audio: "Audio",
  local_video: "File",
  provider_video: "Video",
  offline: "Offline",
  pdf: "PDF",
};

export function sourceTitle(source: LibrarySource) {
  return (
    source.bibliography.title?.value ??
    source.bibliography.url?.value ??
    source.sourceIdentity?.canonicalUrl ??
    sourceKinds[source.kind]
  );
}

export function useResearchMutation() {
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  return controller;
}

type Filters = {
  kind: string;
  topic: string;
  query: string;
  logger: string;
  exportStatus: string;
  updatedSince?: string | null | undefined;
  page: number;
  sort: LibrarySort;
};
const emptyLibraryPage: LibraryEntry[] = [];
const emptyFilters: Filters = {
  kind: "",
  topic: "",
  query: "",
  logger: "",
  exportStatus: "",
  page: 0,
  sort: "new",
};

type QuotePersonEditor = (
  item: QuoteItem,
  source: LibrarySource,
  close: () => void,
) => ReactNode;

type CatalogProps = {
  request: ResearchRequest;
  projectId: string;
  onOpenSource(id: string, target?: SourceOpenTarget): void;
  onOpenSourceReceipt?(source: LibrarySource): void;
  /** Opens a saved Page on its picture, in its source (#808). */
  onOpenPage?(sourceId: string): void;
};

export function ResearchCatalog({
  request,
  projectId,
  tab,
  active,
  visible = true,
  refresh,
  onOpenSource,
  onOpenSourceReceipt,
  onOpenPage,
  renderAddDialog,
  textSizeControl,
  localAudio,
  canWrite = false,
  viewer = false,
  canHide = false,
  onOpenSources,
  userId,
  personalMarkers = true,
  libraryTarget,
  onLibraryTargetHandled,
  onOpenLibraryAddress,
  notificationTarget,
  onNotificationHandled,
  renderQuotePersonEditor,
  desktopExportAuthorization,
  webClipExports = false,
  keywordSources,
  onClearKeywordSources,
  onEditKeywords,
  projectName,
  onLibraryImported,
}: CatalogProps & {
  tab: "sources" | "library";
  projectName?: string | undefined;
  onLibraryImported?: (() => void) | undefined;
  /** Where an empty Library sends people. */
  onOpenSources?: (() => void) | undefined;
  webClipExports?: boolean;
  keywordSources?: { id: string; label: string } | undefined;
  onClearKeywordSources?: (() => void) | undefined;
  onEditKeywords?: (() => void) | undefined;
  desktopExportAuthorization?: string | undefined;
  libraryTarget?: LibraryNavigationTarget | undefined;
  onLibraryTargetHandled?: () => void;
  onOpenLibraryAddress?:
    | ((address: import("./project-address.ts").LibraryAddress) => void)
    | undefined;
  notificationTarget?: ClipNotificationTarget | undefined;
  onNotificationHandled?: (() => void) | undefined;
  renderQuotePersonEditor?: QuotePersonEditor | undefined;
  /** The signed-in member, whom Library rows call "you". */
  userId?: string | undefined;
  personalMarkers?: boolean;
  canWrite?: boolean;
  /** The member's role is Viewer, not merely unconfirmed yet. */
  viewer?: boolean;
  /** Hiding is the Owner's or a Producer's call (stored as "administrator"). */
  canHide?: boolean;
  active: boolean;
  visible?: boolean;
  /** The project's Text size menu, for this screen's own toolbar. */
  textSizeControl?: ReactNode;
  refresh: number;
  /** Render the scoped Add dialog only while it is open. */
  renderAddDialog?: (close: (restoreFocus?: boolean) => void) => ReactNode;
  localAudio?: { sourceId: string; file: File } | undefined;
}) {
  const [filters, setFilters] = useExpiryField(
    `catalog:${tab}:filters`,
    emptyFilters,
  );
  const [query, setQuery] = useExpiryField(`catalog:${tab}:query`, "");
  const [retry, setRetry] = useState(0);
  const [selectedItemId, setSelectedItemId] = useExpiryField(
    `catalog:${tab}:selected`,
    "",
  );
  const [focusId, setFocusId] = useState("");
  const [peekId, setPeekId] = useExpiryField(`catalog:${tab}:peek`, "");
  const selectedId = useRef("");
  // The row-focus ref below only follows selections present on the list page.
  // Hide acknowledgements must also see exact off-page notification details.
  const liveSelectedItemId = useRef(selectedItemId);
  useLayoutEffect(() => {
    liveSelectedItemId.current = selectedItemId;
  }, [selectedItemId]);
  const sources = tab === "sources";
  const keywordScope = useMemo(
    () => ({}),
    [request, projectId, userId, canHide, canWrite, viewer, sources],
  );
  const [keywordSelection, setKeywordSelection] = useState<{
    scope: object;
    ids: string[];
    sort: SourceKeywordSort;
  }>();
  const selection =
    keywordSelection?.scope === keywordScope ? keywordSelection : undefined;
  const keywordIds = selection?.ids ?? [];
  const keywordId = keywordIds[0];
  const keywordSort = selection?.sort ?? newestSources;
  const keywordFilterRef = useRef<HTMLButtonElement>(null);
  const [showHidden, setShowHidden] = useState(false);
  const previousKeyword = useRef<
    | {
        scope: object;
        intent: typeof keywordSources;
      }
    | undefined
  >(undefined);
  const focusKeywordClear = useRef(false);
  useLayoutEffect(() => {
    if (
      !sources ||
      (previousKeyword.current?.scope === keywordScope &&
        previousKeyword.current.intent === keywordSources)
    )
      return;
    const scopeChanged = previousKeyword.current?.scope !== keywordScope;
    previousKeyword.current = { scope: keywordScope, intent: keywordSources };
    if (scopeChanged) setShowHidden(false);
    if (!keywordSources) return;
    setKeywordSelection({
      scope: keywordScope,
      ids: [keywordSources.id],
      sort: { sort: "hits", direction: "desc" },
    });
    setShowHidden(false);
    setQuery("");
    setFilters(emptyFilters);
    focusKeywordClear.current = true;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keywordScope, keywordSources, sources]);
  useLayoutEffect(() => {
    if (
      focusKeywordClear.current &&
      keywordId &&
      active &&
      visible &&
      keywordFilterRef.current
    ) {
      keywordFilterRef.current.focus();
      focusKeywordClear.current = false;
    }
  }, [keywordId, active, visible]);
  function selectKeywords(ids: string[], sort: SourceKeywordSort) {
    setKeywordSelection({ scope: keywordScope, ids, sort });
    setFilters((current) => ({ ...current, page: 0 }));
    setFocusTarget("");
    onClearKeywordSources?.();
  }
  function clearKeywords() {
    selectKeywords([], newestSources);
    setShowHidden(false);
    // Clear removes itself; return focus to the first available chip or search.
    setFocusTarget('.source-keyword-chip, [data-f="skind"]');
  }
  const arrivalScope = useMemo(
    () => ({}),
    [request, projectId, userId, sources],
  );
  const visitScope = useMemo(() => ({}), [arrivalScope, active, visible]);
  // Dialog filters live only for this Library visit, never in the draft cache.
  const [importSession, setImportSession] = useState<{
    scope: object;
    filters: ImportFilters;
    open: boolean;
    request: ResearchRequest;
    projectId: string;
    actorId: string;
    pending?: DialogImportRequest;
  }>();
  const importDrafts = useContext(ProjectDraftContext);
  const currentImport =
    importSession?.scope === visitScope ? importSession : undefined;
  const [importedView, setImportedView] = useState<{
    scope: object;
    ids: string[];
    receipt: DialogImportReceipt;
  }>();
  const imported =
    importedView?.scope === visitScope ? importedView : undefined;
  const [importToast, setImportToast] = useState<typeof importedView>();
  const currentToast =
    importToast?.scope === visitScope ? importToast : undefined;
  const dismissImportToast = useCallback(() => setImportToast(undefined), []);
  const currentImportScope = useRef(visitScope);
  currentImportScope.current = visitScope;
  const importFocus = useRef<HTMLElement | null>(null);
  const focusImported = useRef<object | undefined>(undefined);
  function clearImported() {
    setImportedView(undefined);
    focusImported.current = undefined;
  }
  const [visit, setVisit] = useState<{
    scope: object;
    receipt?: Awaited<ReturnType<typeof markLibrarySeen>>;
    error?: string;
  }>();
  const currentVisit = visit?.scope === visitScope ? visit : undefined;
  const pendingNew = useRef<object | undefined>(undefined);
  const previousSeenAt = currentVisit?.receipt?.previousSeenAt;
  // A scope change must never reuse the preceding member/project's cutoff.
  useLayoutEffect(() => {
    setFilters((current) =>
      current.updatedSince === undefined
        ? current
        : { ...current, updatedSince: undefined, page: 0 },
    );
  }, [visitScope]);
  useEffect(() => {
    if (!personalMarkers || sources || !active || !visible) return;
    let canceled = false;
    // StrictMode's throwaway effect must not advance the marker twice.
    const start = window.setTimeout(() => {
      void markLibrarySeen(request, projectId).then(
        (receipt) => {
          if (!canceled) {
            setVisit({ scope: visitScope, receipt });
            if (pendingNew.current === visitScope) {
              pendingNew.current = undefined;
              filterLibrary({ updatedSince: receipt.previousSeenAt });
            }
            setItemNote((note) =>
              note === "Loading Library visit…" ? "" : note,
            );
          }
        },
        (error) => {
          if (!canceled) {
            pendingNew.current = undefined;
            setVisit({
              scope: visitScope,
              error: researchError(error, "Unable to read Library visit."),
            });
            setItemNote((note) =>
              note === "Loading Library visit…"
                ? "Unable to read Library visit. Reopen Library to try again."
                : note,
            );
          }
        },
      );
    }, 0);
    return () => {
      canceled = true;
      window.clearTimeout(start);
    };
  }, [
    visitScope,
    sources,
    active,
    visible,
    request,
    projectId,
    personalMarkers,
  ]);
  const updatedSince = currentVisit?.receipt ? filters.updatedSince : undefined;
  const emptyNew = !sources && updatedSince === null;
  const cutoff =
    updatedSince === null ? currentVisit?.receipt?.seenAt : updatedSince;
  const [observed, setObserved] = useState<{
    scope: object;
    state: ArrivalState;
  }>();
  const [showArrival, setShowArrival] = useState<{
    scope: object;
    id: string;
    ids: ReadonlySet<string>;
  }>();
  const selectionScope = useRef(arrivalScope);
  useLayoutEffect(() => {
    if (selectionScope.current === arrivalScope) return;
    selectionScope.current = arrivalScope;
    setSelectedItemId("");
    selectedId.current = "";
    setFocusId("");
    setPeekId("");
    setFocusRow("");
    setShowArrival(undefined);
  }, [arrivalScope]);
  // The design's note under the list (after Hide, Show in Sources or a
  // failure) and the source its Undo shows again.
  const [note, setNote] = useState("");
  const [undoSource, setUndoSource] = useState<LibrarySource>();
  // Library's Show hidden view, and the note after Hide or Unhide with the
  // item Hide's Undo shows again (r14 libHidden, libNote, libUndo).
  const [libHidden, setLibHidden] = useState(false);
  const [itemNote, setItemNote] = useState("");
  const [undoItem, setUndoItem] = useState<{
    id: string;
    projectId: string;
    hideId: string;
  }>();
  // After Undo, focus goes to the item's row once the list holds it again.
  const [focusRow, setFocusRow] = useState("");
  const [undoFocus, setUndoFocus] = useState<{ id: string; scope: object }>();
  const [addOpen, setAddOpen] = useExpiryField(
    sources ? SOURCE_ADD_OPEN_DRAFT : "catalog:library:add-open",
    false,
    canWrite && active && visible,
  );
  const [focusTarget, setFocusTarget] = useState("");
  const visibilityWrite = useRef<AbortController | null>(null);
  const itemDeletion = useRef<AbortController | null>(null);
  const [deletingItem, setDeletingItem] = useState(false);
  useLayoutEffect(() => {
    setDeletingItem(false);
    return () => {
      itemDeletion.current?.abort();
      itemDeletion.current = null;
    };
  }, [projectId, request, userId, canWrite, active, visible, sources]);
  // A permission, request or view change invalidates any pending acknowledgement.
  useLayoutEffect(() => {
    setNote("");
    setUndoSource(undefined);
    setFocusTarget("");
    return () => {
      visibilityWrite.current?.abort();
      visibilityWrite.current = null;
    };
  }, [projectId, request, userId, canHide, active, visible, sources]);
  useEffect(() => {
    if (!active || !visible) setAddOpen(false);
  }, [active, visible, projectId, request]);
  function closeAdd(restoreFocus = true) {
    setAddOpen(false);
    if (restoreFocus) setFocusTarget('[data-f="addsrc"]');
  }
  const viewRef = useRef<HTMLDivElement>(null);
  const sourcesFrameRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [libraryList, setLibraryList] = useState<HTMLDivElement | null>(null);
  const libraryListRef = useCallback((node: HTMLDivElement | null) => {
    listRef.current = node;
    setLibraryList(node);
  }, []);
  const wide = useWide();
  const compact = useCompact();

  // Both shells have controls before and tools after the project.
  // Measure the actual start of the Sources frame, rather than giving the
  // whole shell a fixed height (which would squeeze those other controls).
  // In Library the bounded frame is the list itself, less the paging under it.
  const measureFrame = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => {
    const frame = sources ? sourcesFrameRef.current : libraryList;
    if (!visible || !frame?.closest(".shell")) return;
    const name = sources ? "--research-sources-top" : "--research-library-top";
    const update = () => {
      // A full-width detail hides the list; keep its height for the way back.
      if (!frame.getClientRects().length) return;
      // Beside a detail the list is sticky, so measure the body around it.
      const start = sources ? frame : frame.parentElement!;
      const paging = sources ? null : start.nextElementSibling;
      const top = `${start.getBoundingClientRect().top + window.scrollY + (paging?.getBoundingClientRect().height ?? 0)}px`;
      if (frame.style.getPropertyValue(name) !== top)
        frame.style.setProperty(name, top);
    };
    update();
    measureFrame.current = update;
    let pending = 0;
    const schedule = () => {
      if (pending) return;
      pending = window.requestAnimationFrame(() => {
        pending = 0;
        update();
      });
    };
    const observer = new ResizeObserver(schedule);
    // Watch the controls above the frame and their containers, not the rows.
    // This also catches header wrapping, banners and text-size changes.
    for (
      let element: Element | null = frame;
      element;
      element = element.parentElement
    ) {
      for (
        let sibling = element.previousElementSibling;
        sibling;
        sibling = sibling.previousElementSibling
      )
        observer.observe(sibling);
      if (element.parentElement) observer.observe(element.parentElement);
      if (element.classList.contains("shell")) break;
    }
    window.addEventListener("resize", schedule);
    return () => {
      observer.disconnect();
      measureFrame.current = undefined;
      window.removeEventListener("resize", schedule);
      window.cancelAnimationFrame(pending);
      frame.style.removeProperty(name);
    };
  }, [sources, visible, libraryList, keywordId]);

  useEffect(() => {
    const timeout = window.setTimeout(
      () =>
        setFilters((current) =>
          current.query === query.trim()
            ? current
            : { ...current, query: query.trim(), page: 0 },
        ),
      220,
    );
    return () => window.clearTimeout(timeout);
  }, [query]);

  // Whole-project totals are independent of filters and page size.
  const loadCounts = useCallback(
    (signal: AbortSignal) => readSourceCounts(request, projectId, signal),
    [projectId, request],
  );
  const countsRead = useResearchRead(
    loadCounts,
    active && sources,
    refresh + retry,
    true,
  );
  const counts = countsRead.data;
  const hiddenCount = counts?.hidden ?? 0;
  // Show hidden lists hidden sources only while there are some (the design's showH).
  const listingHidden =
    sources && showHidden && (counts === undefined || hiddenCount > 0);
  const sk = sources ? filters.kind || "any" : "";

  const params = new URLSearchParams({
    limit: String(researchPageSize),
    offset: String(filters.page * researchPageSize),
  });
  params.set("sort", sources ? "recent" : filters.sort);
  params.set(
    "hidden",
    (sources ? listingHidden : libHidden) ? "only" : "exclude",
  );
  const { kind, subtype } = sources
    ? kindQuery(sk)
    : { kind: filters.kind, subtype: undefined };
  if (kind) params.set("kind", kind);

  if (subtype) params.set("subtype", subtype);
  if (filters.topic) params.set("topic", filters.topic);
  if (filters.query) params.set("q", filters.query);
  if (filters.logger) params.set("logger", filters.logger);
  if (!sources && filters.exportStatus)
    params.set("exportStatus", filters.exportStatus);
  if (!sources && cutoff) params.set("updatedSince", cutoff);
  const filterKey = params.toString();
  // The same list on any of its pages.
  params.delete("offset");
  const listKey = params.toString();

  // A newer desktop notification supersedes an in-flight quote locator.
  // Never let the two scoped intents race to publish different details.
  const clipNotification =
    active && visible && !sources && notificationTarget?.projectId === projectId
      ? notificationTarget
      : undefined;
  const target =
    active &&
    visible &&
    !sources &&
    !clipNotification &&
    libraryTarget?.request === request &&
    libraryTargetProject(libraryTarget) === projectId
      ? libraryTarget
      : undefined;
  const exactImport = !target && !clipNotification ? imported : undefined;
  const loadImported = useMemo(
    () => importedLibraryReader(request, projectId, exactImport?.ids ?? []),
    [request, projectId, exactImport],
  );
  const importedRead = useResearchRead(
    loadImported,
    !!exactImport && active && visible,
    refresh + retry,
    true,
  );
  const loadTarget = useCallback(
    async (signal: AbortSignal) => {
      if (!target) throw new Error("No Library item selected.");
      // StrictMode mounts and immediately disposes a throwaway reader.
      // Let that cancellation settle before dispatching the one-shot locator.
      await Promise.resolve();
      signal.throwIfAborted();
      return locateLibraryNavigation(target, signal);
    },
    [target],
  );
  const targetRead = useResearchRead(loadTarget, !!target);
  const foundTarget = targetRead.data;
  // Do not request or display the previous/default page while locating a quote.
  const targetPageReady =
    !target ||
    (!!foundTarget &&
      !filters.kind &&
      !filters.topic &&
      !filters.query &&
      !query.trim() &&
      !filters.logger &&
      !filters.exportStatus &&
      filters.updatedSince === undefined &&
      filters.sort === "new" &&
      libHidden === foundTarget.hidden &&
      filters.page === foundTarget.page);
  const recoverEmptyLibrary =
    !sources &&
    active &&
    visible &&
    !target &&
    !clipNotification &&
    !emptyNew &&
    !exactImport;
  // Undo may restore an item beyond the page to which recovery retreated.
  // Its focus intent belongs to this view, not to a later search or project.
  const undoScope = useMemo(
    () => ({}),
    [visitScope, listKey, query, target, clipNotification, canWrite],
  );
  // A locator retiring must not invalidate the ordinary page revision cache.
  // Rotate just the recovery scope, so an exceptional snapshot cannot outlive
  // an intervening exact navigation intent.
  const recoveryScope = useMemo(
    () => (recoverEmptyLibrary ? {} : undefined),
    [recoverEmptyLibrary, filterKey, arrivalScope, active, visible],
  );
  const currentRecoveryScope = useRef(recoveryScope);
  useLayoutEffect(() => {
    currentRecoveryScope.current = recoveryScope;
  }, [recoveryScope]);
  const load = useMemo(
    () =>
      catalogPageWithRecoveryReader(
        request,
        projectId,
        filterKey,
        sources,
        () => currentRecoveryScope.current,
        filters.page,
      ),
    [
      filterKey,
      projectId,
      request,
      sources,
      active,
      visible,
      userId,
      filters.page,
    ],
  );
  const libraryRead = useResearchRead(
    load,
    active && !sources && targetPageReady && !exactImport,
    refresh + retry,
    true,
  );
  const keywordQueryKey = JSON.stringify({
    limit: researchPageSize,
    offset: filters.page * researchPageSize,
    hidden: listingHidden ? "only" : "exclude",
    selectedKeywordIds: keywordIds,
    ...keywordSort,
    ...(sources && kind ? { kind: kind as SourceKind } : {}),
    ...(subtype ? { subtype } : {}),
    ...(filters.topic ? { topic: filters.topic } : {}),
    ...(filters.query ? { q: filters.query } : {}),
  } satisfies SourceKeywordHitsQuery);
  const loadKeywordPage = useMemo(
    () =>
      keywordPageReader(
        request,
        projectId,
        JSON.parse(keywordQueryKey) as SourceKeywordHitsQuery,
      ),
    [request, projectId, keywordQueryKey, keywordScope],
  );
  const keywordRead = useResearchRead(
    loadKeywordPage,
    active && visible && sources,
    refresh + retry,
    true,
    "sources",
  );
  // Never display previous records after a scope or query change, or a refusal.
  // The reader drops them itself then, and keeps them through a lost connection.
  // Keep only global totals during a same-scope query transition so chips retain focus.
  const keywordPage =
    keywordRead.refused || countsRead.refused ? undefined : keywordRead.data;
  const keywordError = keywordPage ? undefined : keywordRead.error;
  const hitRequest = useRef<AbortController | undefined>(undefined);
  const hitScope = useMemo(
    () => ({}),
    [
      keywordScope,
      keywordQueryKey,
      keywordPage?.revision,
      active,
      visible,
      refresh,
      retry,
    ],
  );
  const latestHitScope = useRef(hitScope);
  latestHitScope.current = hitScope;
  const [hitNotice, setHitNotice] = useState<{ scope: object; text: string }>();
  useEffect(() => () => hitRequest.current?.abort(), [hitScope]);
  async function openFirstHit(
    source: LibrarySource,
    hits: SourceKeywordHitsPage["rows"][number]["hits"],
  ) {
    if (
      !keywordPage ||
      hits.state !== "complete" ||
      !hits.total ||
      !active ||
      !visible
    )
      return;
    hitRequest.current?.abort();
    const controller = new AbortController();
    hitRequest.current = controller;
    setHitNotice(undefined);
    const scope = hitScope;
    try {
      const { readFirstKeywordTarget } =
        await import("./keyword-target-read.ts");
      const target = await readFirstKeywordTarget(
        request,
        projectId,
        {
          sourceId: source.id,
          identity: hits.identity,
          query: keywordPage.query,
          keywordSetVersion: keywordPage.keywordSetVersion,
        },
        controller.signal,
      );
      if (controller.signal.aborted || latestHitScope.current !== scope) return;
      if (target) onOpenSource(source.id, target);
      else setHitNotice({ scope, text: staleKeywordNotice });
    } catch {
      if (!controller.signal.aborted && latestHitScope.current === scope)
        setHitNotice({ scope, text: staleKeywordNotice });
    }
  }
  // A ref, not state: remembering the totals must not draw the list again.
  const lastKeywordPage = useRef<
    | {
        scope: object;
        page: Pick<
          SourceKeywordHitsPage,
          "totals" | "visiblePendingSourceCount" | "visibleErrorSourceCount"
        >;
      }
    | undefined
  >(undefined);
  useLayoutEffect(() => {
    if (keywordPage)
      lastKeywordPage.current = {
        scope: keywordScope,
        page: {
          totals: keywordPage.totals,
          visiblePendingSourceCount: keywordPage.visiblePendingSourceCount,
          visibleErrorSourceCount: keywordPage.visibleErrorSourceCount,
        },
      };
    else if (keywordError) lastKeywordPage.current = undefined;
  }, [keywordPage, keywordError, keywordScope]);
  const keywordControlsPage =
    keywordError || countsRead.refused
      ? undefined
      : (keywordPage ??
        (lastKeywordPage.current?.scope === keywordScope
          ? lastKeywordPage.current.page
          : undefined));
  useEffect(() => {
    if (!keywordPage || !keywordIds.length) return;
    const enabled = new Set(keywordPage.totals.map((total) => total.keywordId));
    const remaining = keywordIds.filter((id) => enabled.has(id));
    if (remaining.length !== keywordIds.length)
      selectKeywords(remaining, remaining.length ? keywordSort : newestSources);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keywordPage, keywordSelection]);
  useEffect(() => {
    if (!keywordPage || !filters.page || keywordPage.rows.length) return;
    const page = Math.max(
      0,
      Math.ceil(keywordPage.matchedSourceCount / researchPageSize) - 1,
    );
    setFilters((current) => ({ ...current, page }));
  }, [keywordPage, filters.page, setFilters]);
  const sourcePageData = useMemo(
    () => keywordPage?.rows.map(({ source }) => source),
    [keywordPage],
  );
  const pageResult = libraryRead.data;
  const pageData = sources
    ? sourcePageData
    : exactImport
      ? importedRead.data
      : pageResult?.rows;
  const error = sources
    ? keywordRead.error
    : exactImport
      ? importedRead.error
      : libraryRead.error;
  const refused = sources
    ? keywordRead.refused
    : exactImport
      ? importedRead.refused
      : libraryRead.refused;
  // Even if new writes arrive during a first visit, its New view stays empty.
  // Still perform the scoped server read so an access refusal is not concealed.
  const data =
    emptyNew && pageData && !exactImport ? emptyLibraryPage : pageData;

  // Kind offers PDF once this view is known to hold one. The first page
  // usually tells; a longer or filtered list needs one small read.
  const pdfHidden = params.get("hidden")!;
  const pdfView = `${projectId}:${pdfHidden}`;
  const [pdfViews, setPdfViews] = useState<readonly string[]>([]);
  const pdfListed =
    sources &&
    !!data?.some((row) => "bibliography" in row && row.kind === "pdf");
  const listsAll =
    !kind &&
    !keywordId &&
    !filters.topic &&
    !filters.query &&
    !filters.page &&
    (data?.length ?? 0) < researchPageSize;
  const loadPdf = useCallback(
    (signal: AbortSignal) =>
      readResearch(
        request,
        `${projectPath(projectId)}/sources?limit=1&kind=pdf&hidden=${pdfHidden}`,
        LibrarySourceSchema.array(),
        { signal },
      ),
    [pdfHidden, projectId, request],
  );
  const pdfRead = useResearchRead(
    loadPdf,
    active &&
      sources &&
      !!data &&
      !pdfListed &&
      !listsAll &&
      !pdfViews.includes(pdfView),
    refresh,
  ).data;
  const pdfFound = pdfListed || !!pdfRead?.length;
  useEffect(() => {
    if (pdfFound)
      setPdfViews((views) =>
        views.includes(pdfView) ? views : [...views, pdfView],
      );
  }, [pdfFound, pdfView]);

  const loadTopics = useCallback(
    (signal: AbortSignal) =>
      readResearch(
        request,
        `${projectPath(projectId)}/clip-tags`,
        ClipTagNameSchema.array(),
        { signal },
      ),
    [projectId, request],
  );
  const loadMembers = useCallback(
    async (signal: AbortSignal) =>
      verifyMemberRoster(
        await readResearch(
          request,
          `${projectPath(projectId)}/members`,
          ProjectMemberSummarySchema.array(),
          { signal },
        ),
        projectId,
      ),
    [projectId, request],
  );
  const topics =
    useResearchRead(loadTopics, active, refresh + retry, true).data ?? [];
  const memberList = useResearchRead(loadMembers, active, refresh, true).data;
  const members = memberList ?? [];
  const administrator = useContext(VeraAdministratorContext);
  // The Library count line (r14 shownLabel): every item, and the items the
  // filters match. A first page shorter than a page is its own count.
  const itemFilter: Record<string, string> = {};
  for (const [key, value] of [
    ["kind", filters.kind],
    ["topic", filters.topic],
    ["q", filters.query],
    ["logger", filters.logger],
    ["exportStatus", filters.exportStatus],
    ["updatedSince", cutoff],
  ] as const)
    if (value) itemFilter[key] = value;
  const filtered =
    !!exactImport || emptyNew || !!Object.keys(itemFilter).length;
  const itemFilterKey = new URLSearchParams({
    ...itemFilter,
    ...(filters.sort === "new" ? {} : { sort: filters.sort }),
    hidden: libHidden ? "only" : "exclude",
  }).toString();
  const pageCount =
    !sources &&
    data &&
    (exactImport || (!filters.page && data.length < researchPageSize))
      ? data.length
      : undefined;
  // Reuse the complete Library identity read for both visible/hidden totals.
  // Never compare a filtered/paginated display page with the preceding page.
  const loadSnapshot = useCallback(
    (signal: AbortSignal) => readItemSnapshot(request, projectId, signal),
    [projectId, request],
  );
  const snapshotRead = useResearchRead(
    loadSnapshot,
    active && !sources,
    refresh + retry,
    true,
  );
  const snapshot = snapshotRead.data;
  const loadSourceSnapshot = useCallback(
    (signal: AbortSignal) => readSourceSnapshot(request, projectId, signal),
    [projectId, request],
  );
  const sourceSnapshotRead = useResearchRead(
    loadSourceSnapshot,
    active && sources && !!userId,
    refresh + retry,
    true,
  );
  const sourceSnapshot = sourceSnapshotRead.data;
  const loadMatched = useCallback(
    async (signal: AbortSignal) =>
      (
        await readItemSnapshot(
          request,
          projectId,
          signal,
          new URLSearchParams(itemFilterKey),
        )
      ).map((item) => item.id),
    [itemFilterKey, projectId, request],
  );
  // In Show hidden, the list holds hidden items: its own count is "matched".
  const narrowed = filtered || libHidden;
  const matchedRead = useResearchRead(
    loadMatched,
    active &&
      !sources &&
      (narrowed || filters.sort !== "new") &&
      !exactImport &&
      !emptyNew &&
      pageCount === undefined,
    refresh + retry,
    true,
  ).data;
  const hiddenItems = snapshot?.filter((item) => item.hidden).length;
  const itemTotal =
    snapshot?.filter((item) => !item.hidden).length ??
    (!narrowed ? pageCount : undefined);
  const itemMatched = exactImport
    ? data?.length
    : emptyNew && data
      ? 0
      : narrowed
        ? (pageCount ?? matchedRead?.length)
        : itemTotal;
  // Every item this list holds, in its order, whichever page is loaded.
  const itemOrder = useMemo(
    () =>
      sources
        ? undefined
        : data && (emptyNew || pageCount !== undefined)
          ? data.map((item) => item.id)
          : narrowed || filters.sort !== "new"
            ? matchedRead
            : snapshot?.filter((item) => !item.hidden).map((item) => item.id),
    [
      sources,
      data,
      emptyNew,
      pageCount,
      narrowed,
      filters.sort,
      matchedRead,
      snapshot,
    ],
  );

  useEffect(() => {
    if (!active) return;
    if (refused) {
      setObserved(undefined);
      return;
    }
    const records = sources
      ? sourceSnapshot?.map((row) => ({
          id: row.id,
          actor: row.addedBy,
          createdAt: row.addedAt,
          hidden: row.hidden,
        }))
      : snapshot?.map((row) => ({
          id: row.id,
          actor: row.createdBy,
          createdAt: row.createdAt,
          hidden: row.hidden,
        }));
    if (!records) {
      if (sources ? sourceSnapshotRead.refused : snapshotRead.refused)
        setObserved(undefined);
      return;
    }
    setObserved((previous) => ({
      scope: arrivalScope,
      state: observeArrivals(
        previous?.scope === arrivalScope ? previous.state : undefined,
        records,
        userId,
      ),
    }));
  }, [
    active,
    refused,
    arrivalScope,
    snapshot,
    sourceSnapshot,
    sourceSnapshotRead.refused,
    snapshotRead.refused,
    sources,
    userId,
  ]);
  const currentArrivals =
    observed?.scope === arrivalScope &&
    !refused &&
    !(sources ? sourceSnapshotRead.refused : snapshotRead.refused)
      ? observed.state
      : undefined;
  const arrivalIds = currentArrivals?.fresh;
  const arrivals = [...(currentArrivals?.pending.values() ?? [])];

  useEffect(() => {
    if (
      !target &&
      selectedItemId &&
      data?.some((row) => row.id === selectedItemId) &&
      selectedId.current !== selectedItemId
    ) {
      selectedId.current = selectedItemId;
      // Docked beside the list, focus stays on the row; filling the frame,
      // the detail's title takes it (r14 open).
      if (compact)
        viewRef.current
          ?.querySelector<HTMLElement>('section [data-f="title"]')
          ?.focus();
    }
  }, [compact, data, selectedItemId, target]);

  function update<K extends keyof Filters>(key: K, value: Filters[K]) {
    clearImported();
    onLibraryTargetHandled?.();
    onNotificationHandled?.();
    setTargetError("");
    setShowArrival(undefined);
    setFilters((current) => ({ ...current, page: 0, [key]: value }));
    // A pending focus move (after Undo) never outlives a new view.
    setUndoFocus(undefined);
    setFocusTarget("");
    setSelectedItemId("");
  }
  // The Library toolbar's filters (r14 applyLib): a new view starts at page 1.
  function filterLibrary(
    patch: Partial<LibraryFilters & { sort: LibrarySort }>,
    focusSearch = false,
  ) {
    clearImported();
    onLibraryTargetHandled?.();
    onNotificationHandled?.();
    setTargetError("");
    setShowArrival(undefined);
    setFilters((current) => ({ ...current, ...patch, page: 0 }));
    setSelectedItemId("");
    selectedId.current = "";
    // A chip or Show all goes away when pressed: focus moves to Search.
    setFocusTarget(focusSearch ? '[data-f="search"]' : "");
  }
  const unavailableReason = (control: Element) =>
    libraryUnavailableReason(
      control.matches('[data-f="act-mine"]')
        ? "mine"
        : control.matches('[data-f="mi-delete"]')
          ? "delete"
          : control.matches('[data-f="qp-edit"]')
            ? "edit"
            : "menu",
      canWrite,
    );
  const notWired = [
    ...notAvailableControls({ userId }),
    ...detailNotAvailable(canWrite, true, true),
    '[data-f="qp-edit"][aria-disabled="true"]',
    '[data-f="mi-delete"][aria-disabled="true"]',
  ].join(", ");
  useLayoutEffect(() => {
    const root = viewRef.current;
    if (!root || sources) return;
    const unavailable = [
      ...notAvailableControls({ userId }),
      ...detailNotAvailable(canWrite, true, true),
    ];
    for (const element of root.querySelectorAll<HTMLElement>(
      "[data-library-unavailable]",
    )) {
      if (!unavailable.length || !element.matches(unavailable.join(", "))) {
        element.removeAttribute("aria-disabled");
        element.removeAttribute("aria-description");
        delete element.dataset.libraryUnavailable;
      }
    }
    if (!unavailable.length) return;
    for (const element of root.querySelectorAll<HTMLElement>(
      unavailable.join(", "),
    )) {
      element.setAttribute("aria-disabled", "true");
      element.dataset.libraryUnavailable = "true";
      element.setAttribute("aria-description", unavailableReason(element));
    }
  });
  const [tip, setTip] = useState<{
    style: { left: number; top: number } | { right: number; top: number };
    reason: string;
  }>();
  // Deferred and refused controls explain their respective reasons.
  const pointTo = (event: SyntheticEvent) => {
    const control = (event.target as Element).closest?.(notWired);
    const frame = viewRef.current?.getBoundingClientRect();
    if (!control || !frame) return setTip(undefined);
    const box = control.getBoundingClientRect();
    const top = box.bottom - frame.top + 6;
    setTip({
      // Open away from the nearer side, or the window's edge cuts it off.
      style:
        box.left + box.right > frame.left + frame.right
          ? { right: frame.right - box.right, top }
          : { left: box.left - frame.left, top },
      reason: unavailableReason(control),
    });
  };

  // The lifted button has no disabled slot. Mark it here and explain the
  // Viewer restriction on hover and focus.
  useLayoutEffect(() => {
    const button = viewRef.current?.querySelector('[data-f="addsrc"]');
    if (!canWrite) button?.setAttribute("aria-disabled", "true");
    else button?.removeAttribute("aria-disabled");
    if (viewer) button?.setAttribute("aria-description", ADD_NEEDS_ROLE);
    else button?.removeAttribute("aria-description");
  }, [canWrite, viewer, sources]);
  const [addHover, setAddHover] = useState<{ right: number; top: number }>();
  const [addFocus, setAddFocus] = useState<{ right: number; top: number }>();
  const addTip = addHover ?? addFocus;
  const pointToAdd = (event: SyntheticEvent) => {
    const button =
      viewer && (event.target as Element).closest?.('[data-f="addsrc"]');
    const frame = viewRef.current?.getBoundingClientRect();
    if (!button || !frame) return undefined;
    const box = button.getBoundingClientRect();
    return { right: frame.right - box.right, top: box.bottom - frame.top + 6 };
  };

  const sourceRows = sources
    ? (data as CountedSource[] | undefined)?.filter((source) =>
        matchesKind(source, sk),
      )
    : undefined;
  const processingIds = JSON.stringify(
    (sourceRows ?? [])
      .filter(
        (source) =>
          source.kind === "youtube" || source.kind === "provider_video",
      )
      .map((source) => source.id),
  );
  const [processingRefresh, setProcessingRefresh] = useState(0);
  const loadProcessing = useCallback(
    (signal: AbortSignal) =>
      readSourceProcessing(
        request,
        projectId,
        JSON.parse(processingIds) as string[],
        signal,
      ),
    [request, projectId, processingIds, userId],
  );
  const processing = useResearchRead(
    loadProcessing,
    active && visible && sources && processingIds !== "[]",
    refresh + processingRefresh,
    true,
  );
  // After Hide, Undo takes focus; after Show in Sources, Show hidden does
  // while sources stay hidden, otherwise "+ Add source" (as the design does).
  useEffect(() => {
    if (!focusTarget) return;
    const target = viewRef.current?.querySelector<HTMLElement>(focusTarget);
    if (!target) return;
    target.focus();
    setFocusTarget("");
  }, [focusTarget, note, data]);

  // Next and Previous are off while a page loads, which drops focus. Give it
  // back to the one pressed, or to the other at the first or last page.
  const paged = useRef<"next" | "previous" | undefined>(undefined);
  function turnPage(way: "next" | "previous") {
    paged.current = way;
    update("page", filters.page + (way === "next" ? 1 : -1));
  }
  useEffect(() => {
    const way = paged.current;
    if (!way || !data) return;
    paged.current = undefined;
    if (document.activeElement !== document.body) return;
    const buttons = viewRef.current?.querySelectorAll<HTMLButtonElement>(
      ".research-pagination button",
    );
    const [previous, next] = buttons ?? [];
    const pressed = way === "next" ? next : previous;
    (pressed?.disabled ? (way === "next" ? previous : next) : pressed)?.focus();
  }, [data]);

  async function toggleHidden(source: LibrarySource, undo = false) {
    if (
      !canChangeHidden(
        { projectId, canHide, active: active && sources, visible },
        source,
        !!visibilityWrite.current,
      )
    )
      return;
    const controller = new AbortController();
    visibilityWrite.current = controller;
    const hide = !source.hidden;
    try {
      const saved = await setSourceHidden(
        request,
        source,
        hide,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      const title = sourceTitle(source);
      setNote(undo ? "" : hideNote(title, hide));
      setUndoSource(hide ? saved : undefined);
      if (undo) setShowHidden(false);
      setFocusTarget(
        undo
          ? `[data-srow="${source.id}"] [data-f="stitle"]`
          : hide
            ? '[data-f="undohide"]'
            : hiddenCount > 1
              ? '[data-f="showhidden"]'
              : '[data-f="addsrc"]',
      );
      setRetry((value) => value + 1);
    } catch (caught) {
      if (controller.signal.aborted) return;
      if (!undo) setUndoSource(undefined);
      setRetry((value) => value + 1);
      setNote(
        researchError(
          caught,
          hide ? "Could not hide the source." : "Could not show the source.",
        ),
      );
    } finally {
      if (visibilityWrite.current === controller)
        visibilityWrite.current = null;
    }
  }
  // Hide or Unhide an item for the whole project (r14 hideItem). Hiding in
  // the default view closes its detail and Undo takes focus if it is still
  // selected when acknowledged; unhiding in Show hidden closes it too.
  // Show hidden ends with the last hidden item.
  function hideFailed(caught: unknown, hide: boolean) {
    setUndoItem(undefined);
    const verb = hide ? "hide" : "unhide";
    setItemNote(researchError(caught, `Could not ${verb} the item.`));
  }
  async function hideItem(item: LibraryEntry, hide: boolean) {
    if (
      !canWrite ||
      !active ||
      !visible ||
      sources ||
      item.projectId !== projectId
    )
      return;
    const kindName = item.kind[0]?.toUpperCase() + item.kind.slice(1);
    let hideId: string | null;
    try {
      ({ hideId } = await setItemHidden(request, item, hide));
    } catch (caught) {
      return hideFailed(caught, hide);
    }
    setItemNote(
      hide
        ? `${kindName} hidden from Library and Authoring pickers.`
        : `${kindName} is back in Library.`,
    );
    const receipt =
      hide && hideId ? { id: item.id, projectId, hideId } : undefined;
    setUndoItem(receipt);
    const closes = hide !== libHidden;
    const stillSelected = liveSelectedItemId.current === item.id;
    if (closes && stillSelected) {
      onNotificationHandled?.();
      selectedId.current = "";
      setSelectedItemId("");
    }
    if (!hide && libHidden && (hiddenItems ?? 0) <= 1) setLibHidden(false);
    if (stillSelected) {
      setFocusTarget(
        receipt
          ? '[data-f="lib-undo"]'
          : closes
            ? '[data-f="search"]'
            : '[data-f="item-menu"]',
      );
    }
    setRetry((value) => value + 1);
  }
  async function deleteItem(item: LibraryEntry) {
    if (
      !canWrite ||
      !active ||
      !visible ||
      sources ||
      item.kind === "page" ||
      item.projectId !== projectId ||
      selectedItemId !== item.id ||
      itemDeletion.current
    )
      return;
    const noun = item.kind === "audio" ? "audio item" : item.kind;
    if (
      !window.confirm(
        `Delete this ${noun}? This removes only the logged Library item. Its source and other items are unchanged. This can’t be undone.`,
      )
    )
      return;
    const controller = new AbortController();
    itemDeletion.current = controller;
    setDeletingItem(true);
    setItemNote("");
    setUndoItem(undefined);
    try {
      await deleteLibraryItem(request, item, controller.signal);
      if (controller.signal.aborted) return;
      if (selectedId.current === item.id) {
        selectedId.current = "";
        setSelectedItemId("");
        setFocusTarget('[data-f="search"]');
      }
      if (item.hidden && libHidden && hiddenItems === 1) setLibHidden(false);
      setItemNote(
        `${noun[0]?.toUpperCase()}${noun.slice(1)} deleted from Library.`,
      );
      setRetry((value) => value + 1);
    } catch (caught) {
      if (!controller.signal.aborted) {
        const kept = keptItemReason(caught, noun);
        setItemNote(
          kept ?? researchError(caught, `Could not delete the ${noun}.`),
        );
        setRetry((value) => value + 1);
        if (
          kept &&
          !item.hidden &&
          window.confirm(
            `${kept} Hide it from Library and Authoring pickers instead?`,
          )
        )
          await hideItem(item, true);
      }
    } finally {
      if (itemDeletion.current === controller) {
        itemDeletion.current = null;
        setDeletingItem(false);
      }
    }
  }
  async function undoHide() {
    const item = undoItem;
    if (
      !item ||
      !canWrite ||
      !active ||
      !visible ||
      sources ||
      item.projectId !== projectId
    )
      return;
    try {
      await setItemHidden(request, item, false, item.hideId);
    } catch (caught) {
      return hideFailed(caught, false);
    }
    setItemNote("");
    setUndoItem(undefined);
    setLibHidden(false);
    if (recoverEmptyLibrary) setUndoFocus({ id: item.id, scope: undoScope });
    else {
      // A notification target owns the page, so recovery never moved it and
      // the restored row is still on the page shown.
      setFocusId(item.id);
      setFocusRow(item.id);
    }
    setRetry((value) => value + 1);
  }
  function showHiddenItems(on: boolean, fromChip = false) {
    clearImported();
    onLibraryTargetHandled?.();
    onNotificationHandled?.();
    setTargetError("");
    setShowArrival(undefined);
    setLibHidden(on);
    setFilters((current) => ({ ...current, page: 0 }));
    selectedId.current = "";
    setSelectedItemId("");
    setItemNote("");
    setUndoItem(undefined);
    setFocusTarget(fromChip ? '[data-f="search"]' : "");
  }
  // Next and Previous past the end of a page. The open item and its page stay
  // until the neighbouring page has arrived, so nothing flashes or moves.
  const [step, setStep] = useState<{
    scope: object;
    list: string;
    from: string;
    to: string;
    way: 1 | -1;
    rows: LibraryEntry[];
    offset: number;
    /** The page lacked the item: both reads were asked again. */
    asked?: boolean;
  }>();
  // Anything else that moves the list or the selection ends it.
  const stepping =
    step?.scope === arrivalScope &&
    step.list === listKey &&
    step.from === selectedItemId &&
    !refused
      ? step
      : undefined;
  useEffect(() => {
    if (step && !stepping) setStep(undefined);
  }, [step, stepping]);
  // An ordinary page can disappear while it is open. Only this scoped
  // reader's verified hint may move it; exact navigation owns its own page.
  const recoveryPage = pageResult?.recoveryPage;
  const recoveringPage =
    recoverEmptyLibrary &&
    pageResult?.recoveryScope === recoveryScope &&
    !error &&
    !refused &&
    !snapshotRead.refused &&
    !stepping &&
    !showArrival &&
    query.trim() === filters.query &&
    recoveryPage !== undefined &&
    recoveryPage < filters.page;
  useLayoutEffect(() => {
    if (!recoveringPage || recoveryPage === undefined) return;
    // Do not run the user-facing filter action: it clears selection and
    // pending focus, including Hide's Undo. A newer filter update wins.
    setFilters((current) =>
      current === filters ? { ...current, page: recoveryPage } : current,
    );
  }, [recoveringPage, recoveryPage, filters]);
  const pageRows = sources ? undefined : (data as LibraryEntry[] | undefined);
  const pendingUndo =
    undoFocus?.scope === undoScope && recoverEmptyLibrary && !libHidden
      ? undoFocus
      : undefined;
  const restoredRow = pageRows?.find((row) => row.id === pendingUndo?.id);
  const loadUndoPage = useCallback(
    async (signal: AbortSignal) => {
      const matchQuery = new URLSearchParams(listKey);
      matchQuery.delete("limit");
      const matching = await readItemSnapshot(
        request,
        projectId,
        signal,
        matchQuery,
      );
      const at = matching.findIndex((row) => row.id === pendingUndo?.id);
      return at < 0 ? null : Math.floor(at / researchPageSize);
    },
    [request, projectId, listKey, pendingUndo],
  );
  const undoPage = useResearchRead(
    loadUndoPage,
    !!pendingUndo && !restoredRow,
    0,
    true,
  );
  useLayoutEffect(() => {
    if (!undoFocus) return;
    if (
      !pendingUndo ||
      refused ||
      snapshotRead.refused ||
      undoPage.error ||
      undoPage.data === null
    ) {
      setUndoFocus(undefined);
      setFocusRow("");
      return;
    }
    if (restoredRow) {
      setFocusId(restoredRow.id);
      setFocusRow(restoredRow.id);
      setUndoFocus(undefined);
    } else if (undoPage.data !== undefined && undoPage.data !== filters.page) {
      // Locate the restored identity in the current matching order, rather
      // than assuming it still belongs to the page on which it was hidden.
      const page = undoPage.data;
      setFilters((current) =>
        current === filters ? { ...current, page } : current,
      );
    }
  }, [
    undoFocus,
    pendingUndo,
    restoredRow,
    undoPage.data,
    undoPage.error,
    filters,
    refused,
    snapshotRead.refused,
  ]);
  const itemRows = pageRows ?? (exactImport ? undefined : stepping?.rows);
  useLayoutEffect(() => {
    if (clipNotification) {
      clearImported();
      setImportSession(undefined);
    }
  }, [clipNotification]);
  useLayoutEffect(() => {
    if (
      !exactImport ||
      !itemRows ||
      refused ||
      snapshotRead.refused ||
      focusImported.current !== exactImport.scope
    )
      return;
    const first = itemRows[0];
    focusImported.current = undefined;
    if (first) {
      setFocusId(first.id);
      setFocusRow(first.id);
    } else {
      setFocusTarget('[data-f="import-projects"]');
    }
  }, [exactImport, itemRows, refused, snapshotRead.refused]);
  const itemOffset =
    !pageRows && stepping ? stepping.offset : filters.page * researchPageSize;
  const [targetError, setTargetError] = useState("");
  // A new intent owns selection and focus until its exact page and detail
  // have both been verified. No previous selection can flash on entry.
  useLayoutEffect(() => {
    if (!target) return;
    clearImported();
    setImportSession(undefined);
    selectedId.current = "";
    pendingNew.current = undefined;
    setSelectedItemId("");
    setFocusId("");
    setFocusRow("");
    setPeekId("");
    setShowArrival(undefined);
    setTargetError("");
  }, [target]);
  const targetRow =
    foundTarget && targetPageReady
      ? itemRows?.find(
          (row): row is LibraryTargetItem =>
            matchesLibraryQuote(foundTarget.item, row) &&
            (row.hidden === true) === foundTarget.hidden,
        )
      : undefined;
  useLayoutEffect(() => {
    if (!target) return;
    const fail = (message: string) => {
      setTargetError(message);
      setSelectedItemId("");
      onLibraryTargetHandled?.();
    };
    if (targetRead.error || refused || snapshotRead.refused) {
      fail(targetRead.error ?? "Library access is unavailable.");
      return;
    }
    if (foundTarget === null) {
      // Deleted originals intentionally fall back to the ordinary Library.
      setSelectedItemId("");
      setTargetError("");
      onLibraryTargetHandled?.();
      return;
    }
    if (!foundTarget) return;
    // The locator authorizes the exact detail identity. Start its read
    // alongside the destination page, but do not publish selection until
    // both independent responses have been checked below.
    setSelectedItemId(foundTarget.item.id);
    if (!targetPageReady) {
      setQuery("");
      setLibHidden(foundTarget.hidden);
      setFilters({ ...emptyFilters, page: foundTarget.page });
      return;
    }
    if (error) {
      fail(error);
      return;
    }
    if (!itemRows) return;
    if (!targetRow) {
      fail(
        "address" in target
          ? ""
          : `This ${target.item.kind} moved or is no longer in this Library view. Try again from the source.`,
      );
      return;
    }
  }, [
    target,
    foundTarget,
    targetRead.error,
    refused,
    snapshotRead.refused,
    targetPageReady,
    itemRows,
    targetRow,
    error,
    onLibraryTargetHandled,
  ]);
  const loadNotification = useCallback(
    (signal: AbortSignal) => {
      if (!clipNotification)
        throw new Error("No Library notification selected.");
      return readNotificationClip(request, projectId, clipNotification, signal);
    },
    [request, projectId, clipNotification],
  );
  const notificationRead = useResearchRead(
    loadNotification,
    !!clipNotification,
    refresh + retry,
    true,
  );
  useLayoutEffect(() => {
    if (!clipNotification) return;
    // Close the prior detail and retire a superseded quote locator immediately.
    onLibraryTargetHandled?.();
    selectedId.current = "";
    setSelectedItemId("");
    setTargetError("");
  }, [clipNotification, onLibraryTargetHandled]);
  useLayoutEffect(() => {
    if (
      !clipNotification ||
      !notificationRead.data ||
      notificationRead.error ||
      refused ||
      snapshotRead.refused
    )
      return;
    if (selectedItemId === notificationRead.data.item.id) return;
    setSelectedItemId(notificationRead.data.item.id);
    setFocusId(notificationRead.data.item.id);
    if (!compact) setFocusRow(notificationRead.data.item.id);
  }, [
    clipNotification,
    notificationRead.data,
    notificationRead.error,
    refused,
    snapshotRead.refused,
    compact,
    selectedItemId,
  ]);
  const loadSelected = useMemo(
    () => catalogDetailReader(request, projectId, selectedItemId),
    [request, projectId, selectedItemId, active, arrivalScope],
  );
  const lastSelected = useRef<{
    load: typeof loadSelected;
    item: LibraryEntry;
  }>(undefined);
  const selectedRead = useResearchRead(
    loadSelected,
    active &&
      !sources &&
      !!selectedItemId &&
      (!target ||
        (targetPageReady && foundTarget?.item.id === selectedItemId)) &&
      selectionScope.current === arrivalScope,
    refresh + retry,
    true,
  );
  useLayoutEffect(() => {
    if (!target || !foundTarget || selectedItemId !== foundTarget.item.id)
      return;
    const detail = selectedRead.data;
    if (
      selectedRead.error ||
      (detail &&
        (!matchesLibraryQuote(foundTarget.item, detail) ||
          (detail.hidden === true) !== foundTarget.hidden))
    ) {
      setTargetError(
        selectedRead.error ??
          `This ${"item" in target ? target.item.kind : "item"} moved or changed. Try again from the source.`,
      );
      setSelectedItemId("");
      onLibraryTargetHandled?.();
      return;
    }
    if (!detail || !targetRow || refused || snapshotRead.refused || error)
      return;
    // A parallel detail response may predate a newer destination row.
    // Never retire the intent using a body older than that verified row.
    if (!matchesLocatedQuoteDetail(targetRow, detail)) {
      setTargetError(
        `This ${"item" in target ? target.item.kind : "item"} moved or changed. Try again from the source.`,
      );
      setSelectedItemId("");
      onLibraryTargetHandled?.();
      return;
    }
    if (
      snapshot &&
      !snapshot.some(
        (row) => row.id === detail.id && row.hidden === foundTarget.hidden,
      )
    ) {
      setTargetError(
        `This ${"item" in target ? target.item.kind : "item"} moved or is no longer in this Library view. Try again from the source.`,
      );
      setSelectedItemId("");
      onLibraryTargetHandled?.();
      return;
    }
    setTargetError("");
    setFocusId(detail.id);
    if (!compact) setFocusRow(detail.id);
    onLibraryTargetHandled?.();
  }, [
    target,
    foundTarget,
    selectedItemId,
    selectedRead.data,
    selectedRead.error,
    targetRow,
    refused,
    snapshotRead.refused,
    snapshot,
    error,
    compact,
    onLibraryTargetHandled,
  ]);
  const selectedCandidate =
    target ||
    (clipNotification &&
      (!notificationRead.data ||
        notificationRead.error ||
        selectedItemId !== notificationRead.data.item.id)) ||
    selectionScope.current !== arrivalScope ||
    snapshotRead.refused ||
    refused ||
    selectedRead.refused
      ? undefined
      : selectedSnapshotItem(
          itemRows,
          snapshot,
          selectedItemId,
          selectedRead.data ??
            (clipNotification &&
            notificationRead.data?.item.id === selectedItemId
              ? notificationRead.data.item
              : undefined),
          lastSelected.current?.load === loadSelected
            ? lastSelected.current.item
            : undefined,
        );

  const selectedItem =
    clipNotification &&
    (selectedCandidate?.kind !== "clip" ||
      selectedCandidate.sourceId !== notificationRead.data?.item.sourceId ||
      selectedCandidate.projectId !== projectId)
      ? undefined
      : selectedCandidate;

  const importScope = useMemo(
    () => ({}),
    [visitScope, canWrite, canHide, viewer],
  );
  const importOrigin = useLibraryImportOrigin(
    request,
    projectId,
    selectedItem,
    importScope,
    active && visible && !sources,
    refresh + retry,
  );
  const selectedMark =
    selectedItem &&
    libraryImportMark(selectedItem, importerName(selectedItem), importOrigin);

  useHelpScreen(
    !sources && active && visible && selectedItem ? "library-item" : undefined,
    1,
  );

  const librarySources = useLibrarySourceReads(
    request,
    projectId,
    visitScope,
    active &&
      visible &&
      !sources &&
      !target &&
      !refused &&
      !snapshotRead.refused,
    itemRows,
    selectedItem,
    refresh + retry,
  );

  const selectedPlace = libraryPlace(
    selectedItem?.id ?? "",
    itemRows,
    itemOffset,
    itemOrder,
  );

  useLayoutEffect(() => {
    lastSelected.current = selectedItem
      ? { load: loadSelected, item: selectedItem }
      : undefined;
  }, [loadSelected, selectedItem]);

  useEffect(() => {
    if (
      selectedRead.refused ||
      snapshotRead.refused ||
      refused ||
      (clipNotification && notificationRead.error)
    ) {
      if (clipNotification) {
        setTargetError("The notification target is no longer available.");
        onNotificationHandled?.();
      }
      selectedId.current = "";
      setSelectedItemId("");
      setShowArrival(undefined);
    }
  }, [
    selectedRead.refused,
    snapshotRead.refused,
    refused,
    clipNotification,
    notificationRead.error,
    onNotificationHandled,
  ]);
  const thumbnailVisible = useLibraryThumbnailVisibility(
    libraryList,
    !sources && active && visible && !(compact && selectedItem),
  );
  // Paging comes and goes as a page loads. Give the list its new height at
  // once, before anything below scrolls a row into view.
  const libraryPaged =
    !exactImport && !!(filters.page || data?.length === researchPageSize);
  useLayoutEffect(() => measureFrame.current?.(), [libraryPaged]);
  // The visible list has its own scrolling context in the design, but the
  // hosted page may also scroll. Keep a stable row at its previous viewport
  // offset on passive updates, including when the arrivals strip wraps.
  useCatalogScrollAnchor(
    listRef,
    sources ? keywordQueryKey : filterKey,
    active && visible,
    compact && !!selectedItem,
    !!showArrival || !!exactImport,
    arrivalScope,
    data,
    arrivals.length,
    !!selectedItem,
  );
  function showNewItems() {
    clearImported();
    onNotificationHandled?.();
    const target = arrivals[0];
    if (
      !target ||
      !snapshot ||
      !snapshot.some((row) => row.id === target.id && !row.hidden)
    )
      return;
    setStep(undefined);
    setUndoFocus(undefined);
    if (compact) {
      selectedId.current = "";
      setSelectedItemId("");
    }
    setFocusId(target.id);
    setShowArrival({
      scope: arrivalScope,
      id: target.id,
      ids: new Set(arrivals.map((row) => row.id)),
    });
    setFocusTarget("");
    if (!itemRows?.some((item) => item.id === target.id)) {
      // Arrival snapshots keep the default newest-first order, independent of sort.
      const page = arrivalPage(snapshot, target.id, researchPageSize);
      if (page === undefined) return;
      setQuery("");
      setLibHidden(false);
      setFilters({ ...emptyFilters, page });
    }
  }
  useLayoutEffect(() => {
    if (
      !showArrival ||
      showArrival.scope !== arrivalScope ||
      !itemRows ||
      refused ||
      snapshotRead.refused
    )
      return;
    const id = showArrival.id;
    const row = [
      ...(listRef.current?.querySelectorAll<HTMLElement>("[data-row]") ?? []),
    ].find((element) => element.dataset.row === id);
    if (!row) {
      if (!snapshot) return;
      const page = arrivalPage(snapshot, id, researchPageSize);
      if (page === undefined) {
        setShowArrival(undefined);
      } else if (
        filtered ||
        libHidden ||
        filters.sort !== "new" ||
        filters.page !== page
      ) {
        setQuery("");
        setLibHidden(false);
        setFilters({ ...emptyFilters, page });
      }
      return;
    }
    row.focus({ preventScroll: true });
    row.scrollIntoView({ block: "start", inline: "nearest" });
    const shown = itemRows
      .filter((item) => showArrival.ids.has(item.id))
      .map((item) => item.id);
    setObserved((previous) =>
      previous?.scope === arrivalScope
        ? { ...previous, state: acknowledgeArrivals(previous.state, shown) }
        : previous,
    );
    setShowArrival(undefined);
  }, [
    showArrival,
    arrivalScope,
    itemRows,
    snapshot,
    filtered,
    libHidden,
    filters.page,
    filters.sort,
    refused,
    snapshotRead.refused,
  ]);
  const rowTabStop = itemRows?.some((item) => item.id === focusId)
    ? focusId
    : itemRows?.[0]?.id;
  useEffect(() => {
    if (!focusRow || !itemRows?.some((item) => item.id === focusRow)) return;
    const row = [
      ...(listRef.current?.querySelectorAll<HTMLElement>("[data-row]") ?? []),
    ].find((element) => element.dataset.row === focusRow);
    row?.focus();
    row?.scrollIntoView({ block: "nearest", inline: "nearest" });
    setFocusRow("");
  }, [focusRow, itemRows]);

  // Previous and Next keep focus where it is (r14). The detail is a new one for
  // each item, so its own button takes focus back; at an end, the other does.
  const steppedFrom = useRef<"prev" | "next" | undefined>(undefined);
  const turnedPage = useRef(false);
  function openStep(id: string) {
    const focused = document.activeElement;
    steppedFrom.current =
      viewRef.current?.contains(focused) &&
      focused?.matches('[data-f="prev"], [data-f="next"]')
        ? ((focused as HTMLElement).dataset.f as "prev" | "next")
        : undefined;
    setStep(undefined);
    selectedId.current = id;
    setFocusId(id);
    setSelectedItemId(id);
  }
  useLayoutEffect(() => {
    const pressed = steppedFrom.current;
    steppedFrom.current = undefined;
    if (pressed) {
      const button = (name: string) =>
        viewRef.current?.querySelector<HTMLButtonElement>(
          `section [data-f="${name}"]`,
        );
      const same = button(pressed);
      const target = same?.disabled
        ? button(pressed === "next" ? "prev" : "next")
        : same;
      target?.focus({ preventScroll: true });
    }
    if (!turnedPage.current) return;
    turnedPage.current = false;
    if (!compact)
      listRef.current
        ?.querySelector(`[data-row="${selectedItemId}"]`)
        ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [selectedItemId, compact]);
  function stepItem(way: 1 | -1) {
    onNotificationHandled?.();
    // A second press while a page loads goes one further.
    const place = libraryPlace(
      stepping?.to ?? selectedItemId,
      itemRows,
      itemOffset,
      itemOrder,
    );
    const to = way > 0 ? place.next : place.previous;
    if (!to) return;
    if (pageRows?.some((row) => row.id === to)) return openStep(to);
    turnTo(to, way);
  }
  function turnTo(to: string, way: 1 | -1, asked = false) {
    const at = itemOrder?.indexOf(to) ?? -1;
    if (at < 0) return;
    setStep({
      scope: arrivalScope,
      list: listKey,
      from: selectedItemId,
      to,
      way,
      rows: itemRows ?? [],
      offset: itemOffset,
      asked,
    });
    setFilters((current) => ({
      ...current,
      page: Math.floor(at / researchPageSize),
    }));
  }
  useLayoutEffect(() => {
    if (!stepping || !pageRows) return;
    if (pageRows.some((row) => row.id === stepping.to)) {
      turnedPage.current = true;
      openStep(stepping.to);
      return;
    }
    // The list changed since its order was read. Ask for both again, then
    // follow the item to its new page or, if it has gone, take the next one.
    if (!stepping.asked) {
      setStep({ ...stepping, asked: true });
      setRetry((value) => value + 1);
      return;
    }
    if (!itemOrder) return;
    const at = itemOrder.indexOf(stepping.to);
    if (at >= 0) {
      const page = Math.floor(at / researchPageSize);
      if (page !== filters.page) turnTo(stepping.to, stepping.way, true);
      return;
    }
    const from = itemOrder.indexOf(stepping.from);
    const to = from < 0 ? undefined : itemOrder[from + stepping.way];
    if (to) turnTo(to, stepping.way, true);
    else setStep(undefined);
  }, [stepping, pageRows, itemOrder, filters.page]);

  // The design's list keys (r14 listKey): arrows, Home and End move, Enter opens.
  function moveInList(event: KeyboardEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement;
    const keys = ["ArrowDown", "ArrowUp", "Home", "End", "Enter"];
    if (!keys.includes(event.key) || target.getAttribute("role") !== "option")
      return;
    event.preventDefault();
    if (event.key === "Enter") return target.click();
    const options = [
      ...event.currentTarget.querySelectorAll<HTMLElement>('[role="option"]'),
    ];
    const last = options.length - 1;
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? last
          : Math.max(
              0,
              Math.min(
                last,
                options.indexOf(target) + (event.key === "ArrowDown" ? 1 : -1),
              ),
            );
    const id = itemRows?.[next]?.id;
    if (id) setFocusId(id);
    // With the detail docked, the open item follows the focused row (r14).
    if (id && selectedItemId && !compact) {
      onNotificationHandled?.();
      selectedId.current = id;
      setSelectedItemId(id);
    }
    options[next]?.focus();
  }
  // Closing the detail returns focus to its row (r14 closeDetail).
  function closeDetail() {
    onNotificationHandled?.();
    selectedId.current = "";
    setSelectedItemId("");
    setFocusTarget('[role="option"][tabindex="0"]');
  }
  function memberName(id: string) {
    if (id === userId) return "you";
    // Until the member list has loaded (or when it cannot), this names nobody.
    return resolveMemberName(memberList, id, administrator);
  }

  function importerName(item: LibraryEntry) {
    const p = importProvenance(item);
    if (!p) return "";
    return (
      p.importerDisplayName ??
      memberList?.find(({ user }) => user.id === p.importedBy)?.user
        .displayName ??
      ""
    );
  }

  // Nothing has been added at all, which is not the same as nothing matching.
  // Help's words for it, once they are approved, replace the list (#840).
  const nothingYet = sources
    ? counts?.visible === 0 &&
      counts.hidden === 0 &&
      sourceRows?.length === 0 &&
      !listingHidden &&
      !keywordId &&
      sk === "any" &&
      !query &&
      !filters.query &&
      !filters.topic
    : !recoveringPage &&
      snapshot?.length === 0 &&
      data?.length === 0 &&
      !narrowed &&
      !query &&
      !arrivals.length &&
      !targetError;
  const canOpenImport =
    !sources &&
    active &&
    visible &&
    !!userId &&
    !refused &&
    !snapshotRead.refused;
  useLayoutEffect(() => {
    if (
      sources ||
      !active ||
      !visible ||
      (importSession &&
        (importSession.projectId !== projectId ||
          importSession.actorId !== userId))
    ) {
      setImportSession(undefined);
    }
  }, [sources, active, visible, importSession, projectId, userId]);
  useLayoutEffect(() => {
    if (refused || snapshotRead.refused) {
      setImportSession(undefined);
      setImportToast(undefined);
      clearImported();
    }
  }, [refused, snapshotRead.refused]);
  // An import that was waiting for its answer when the connection dropped
  // reopens where it was, once this person is let back in here.
  useLayoutEffect(() => {
    if (!canOpenImport || !userId || importSession) return;
    const held = readPendingImport(importDrafts, userId, projectId);
    if (!held) return;
    setImportSession({
      scope: visitScope,
      open: true,
      request,
      projectId,
      actorId: userId,
      filters: held.filters,
      pending: held.body,
    });
  }, [
    canOpenImport,
    importDrafts,
    importSession,
    projectId,
    request,
    userId,
    visitScope,
  ]);
  const openImport = (event: MouseEvent<HTMLButtonElement>, seed?: string) => {
    if (!canOpenImport || !userId) return;
    importFocus.current = event.currentTarget;
    setImportSession({
      scope: visitScope,
      open: true,
      request,
      projectId,
      actorId: userId,
      filters:
        seed === undefined
          ? (currentImport?.filters ?? initialImportFilters)
          : {
              ...(currentImport?.filters ?? initialImportFilters),
              q: seed.trim(),
            },
    });
  };
  function closeImport() {
    if (currentImportScope.current !== visitScope) return;
    setImportSession((current) =>
      current?.scope === visitScope ? { ...current, open: false } : current,
    );
    setRetry((value) => value + 1);
    onLibraryImported?.();
    if (importFocus.current?.isConnected) importFocus.current.focus();
    else setFocusTarget('[data-f="import-projects"]');
  }
  function acceptImport(receipt: DialogImportReceipt) {
    if (currentImportScope.current !== visitScope || !userId || !canOpenImport)
      return;
    const ids = importedTargetIds(receipt, projectId, userId);
    if (!ids) return;
    onLibraryTargetHandled?.();
    onNotificationHandled?.();
    setImportSession((current) =>
      current?.scope === visitScope ? { ...current, open: false } : current,
    );
    pendingNew.current = undefined;
    setQuery("");
    setFilters(emptyFilters);
    setLibHidden(false);
    setShowArrival(undefined);
    setStep(undefined);
    setUndoFocus(undefined);
    setUndoItem(undefined);
    setItemNote("");
    setTargetError("");
    setFocusTarget("");
    setSelectedItemId("");
    selectedId.current = "";
    setPeekId("");
    setFocusRow("");
    focusImported.current = visitScope;
    const result = { scope: visitScope, ids, receipt };
    setImportedView(result);
    setImportToast(result);
    setRetry((value) => value + 1);
    onLibraryImported?.();
  }
  const importEntry = (seed?: string) =>
    canOpenImport && (
      <button
        type="button"
        data-f={seed === undefined ? "import-projects" : "import-search"}
        className="ri-library-entry"
        aria-haspopup="dialog"
        data-imp-entry={seed === undefined ? "1" : undefined}
        data-imp-entry-carry={seed !== undefined ? "1" : undefined}
        style={{
          display: "inline-flex",
          alignItems: "center",
          minHeight: 28,
          padding: "0 10px",
          border: "1px solid #2f3540",
          borderRadius: 6,
          background: "#1c2028",
          color: "#e7e4dd",
          font: "600 12px/1 Inter, sans-serif",
          cursor: "pointer",
          ...(seed === undefined
            ? { marginLeft: "auto", whiteSpace: "nowrap" }
            : { maxWidth: "100%", overflowWrap: "anywhere" }),
        }}
        onClick={(event) => openImport(event, seed)}
      >
        {seed?.trim()
          ? `Search other projects for “${seed.trim()}”`
          : "Import from other projects…"}
      </button>
    );
  const emptyWords =
    nothingYet && !error
      ? emptyScreen(sources ? "sources-empty" : "library-empty")
      : undefined;

  return (
    <section
      className="research-catalog"
      hidden={!visible}
      aria-label={sources ? "Research sources" : "Research library"}
    >
      {sources && !emptyWords && (
        <div className="research-toolbar research-sources-toolbar">
          <label className="research-search">
            Search
            <input
              type="search"
              aria-label={sources ? "Search sources" : "Search library"}
              value={query}
              maxLength={500}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          <label>
            Topic
            <select
              value={filters.topic}
              onChange={(event) => update("topic", event.target.value)}
            >
              <option value="">All Topics</option>
              {topics.map((topic) => (
                <option key={topic}>{topic}</option>
              ))}
            </select>
          </label>
          {textSizeControl}
        </div>
      )}
      {sources && (
        <div className="research-sources-frame" ref={sourcesFrameRef}>
          <div
            ref={viewRef}
            className={`research-sources-view${canHide ? "" : " research-sources-view--no-hide"}`}
            onPointerOver={(event) => setAddHover(pointToAdd(event))}
            onPointerLeave={() => setAddHover(undefined)}
            onFocus={(event) => setAddFocus(pointToAdd(event))}
            onBlur={() => setAddFocus(undefined)}
          >
            {emptyWords ? (
              <div>
                <SourceKeywordControls
                  page={keywordControlsPage}
                  error={keywordError}
                  selected={keywordIds}
                  canEdit={canHide && !!onEditKeywords}
                  onEdit={onEditKeywords}
                  onToggle={(id) =>
                    selectKeywords(toggleSourceKeyword(keywordIds, id), {
                      sort: "hits",
                      direction: "desc",
                    })
                  }
                  onClear={clearKeywords}
                  onRetry={() => setRetry((value) => value + 1)}
                  clearRef={keywordFilterRef}
                />
                <HelpEmpty
                  words={emptyWords}
                  count="0 sources"
                  field="addsrc"
                  onAction={canWrite ? () => setAddOpen(true) : undefined}
                />
              </div>
            ) : (
              <KeywordSourcesList
                {...liftedSourcesListValues({
                  sk,
                  hasPdf: sk === "PDF" || pdfViews.includes(pdfView),
                  shown: keywordPage?.matchedSourceCount ?? 0,
                  visible:
                    keywordPage?.visibleSourceCount ?? counts?.visible ?? 0,
                  hidden: hiddenCount,
                  filtered:
                    !!keywordId ||
                    sk !== "any" ||
                    !!filters.query ||
                    !!filters.topic,
                  showHidden: listingHidden,
                  note,
                  canUndo: canHide && !!undoSource,
                  wide,
                  onKind: (value) =>
                    update("kind", value === "any" ? "" : value),
                  onToggleHidden: () => {
                    setShowHidden(!listingHidden);
                    setFilters((current) => ({ ...current, page: 0 }));
                    setFocusTarget("");
                    setNote("");
                    setUndoSource(undefined);
                  },
                  onAdd: () => {
                    if (canWrite) setAddOpen(true);
                  },
                  onUndo: () => {
                    if (undoSource) void toggleHidden(undoSource, true);
                  },
                })}
                keywords={
                  <SourceKeywordControls
                    page={keywordControlsPage}
                    error={keywordError}
                    selected={keywordIds}
                    canEdit={canHide && !!onEditKeywords}
                    onEdit={onEditKeywords}
                    onToggle={(id) => {
                      const ids = toggleSourceKeyword(keywordIds, id);
                      selectKeywords(
                        ids,
                        ids.length
                          ? { sort: "hits", direction: "desc" }
                          : newestSources,
                      );
                    }}
                    onClear={clearKeywords}
                    onRetry={() => setRetry((value) => value + 1)}
                    clearRef={keywordFilterRef}
                  />
                }
                headings={
                  <SourceKeywordHeadings
                    sort={keywordSort}
                    onSort={(sort) =>
                      selectKeywords(
                        keywordIds,
                        nextSourceSort(keywordSort, sort),
                      )
                    }
                  />
                }
                {...(keywordPage && keywordId
                  ? {
                      sShownLabel: sourceKeywordCountLine(
                        keywordPage,
                        hiddenCount,
                      ),
                    }
                  : {})}
                {...(!keywordPage && counts
                  ? {
                      sShownLabel: keywordRead.error
                        ? "Source counts unavailable"
                        : "Loading sources…",
                    }
                  : {})}
                {...(!counts
                  ? {
                      sShownLabel: countsRead.error
                        ? "Source counts unavailable"
                        : "Loading source counts…",
                      hasHidden: false,
                    }
                  : {})}
                hideStatus={
                  <>
                    {!!(
                      filters.page ||
                      (keywordPage?.matchedSourceCount ?? 0) > researchPageSize
                    ) && (
                      <div
                        className="research-pagination"
                        aria-label="Result pages"
                      >
                        <button
                          type="button"
                          disabled={!filters.page}
                          aria-description={offReason([
                            !filters.page,
                            "Already on the first page.",
                          ])}
                          onClick={() => turnPage("previous")}
                        >
                          Previous
                        </button>
                        <span>Page {filters.page + 1}</span>
                        <button
                          type="button"
                          disabled={
                            (keywordPage?.matchedSourceCount ?? 0) <=
                              (filters.page + 1) * researchPageSize ||
                            filters.page >= 3333
                          }
                          aria-description={offReason([
                            (keywordPage?.matchedSourceCount ?? 0) <=
                              (filters.page + 1) * researchPageSize ||
                              filters.page >= 3333,
                            "Already on the last page.",
                          ])}
                          onClick={() => turnPage("next")}
                        >
                          Next
                        </button>
                      </div>
                    )}
                    <LiftedSourceHideStatus
                      {...liftedSourceHideStatusValues({
                        note,
                        canUndo: canHide && !!undoSource,
                        onUndo: () => {
                          if (undoSource) void toggleHidden(undoSource, true);
                        },
                      })}
                    />
                  </>
                }
                sListRef={listRef}
                sourceRows={
                  !sourceRows && (error || countsRead.error) ? (
                    <div role="listitem" className="research-sources-message">
                      <p role="alert">
                        {error ?? countsRead.error}{" "}
                        <button
                          type="button"
                          onClick={() => setRetry((value) => value + 1)}
                        >
                          Try again
                        </button>
                      </p>
                    </div>
                  ) : !sourceRows ? (
                    <div role="listitem" className="research-sources-message">
                      <VeraLoading>Loading sources…</VeraLoading>
                    </div>
                  ) : sourceRows.length === 0 ? (
                    <div role="listitem" className="research-sources-message">
                      <p>No sources match this view.</p>
                    </div>
                  ) : (
                    <>
                      {hitNotice?.scope === hitScope && (
                        <p role="status">{hitNotice.text}</p>
                      )}
                      {sourceRows.map((source) => {
                        const hits = keywordPage?.rows.find(
                          (row) => row.source.id === source.id,
                        )?.hits;
                        const evidence = processing.error
                          ? undefined
                          : processing.data;
                        return (
                          <VisibleSourceRow
                            key={source.id}
                            source={source}
                            keywordCell={
                              hits && keywordPage ? (
                                <SourceKeywordCell
                                  hits={hits}
                                  totals={keywordPage.totals}
                                  onOpen={() => void openFirstHit(source, hits)}
                                />
                              ) : undefined
                            }
                            projectId={projectId}
                            request={request}
                            userId={userId}
                            memberList={memberList}
                            administrator={administrator}
                            enabled={active && visible && !error && !refused}
                            refresh={refresh + retry}
                            transcriptReady={
                              evidence?.transcriptReadyIds.has(source.id) ===
                              true
                            }
                            item={evidence?.items.get(source.id)}
                            wide={wide}
                            fresh={arrivalIds?.has(source.id) ?? false}
                            canWrite={canWrite && active && visible}
                            onOpen={() => {
                              hitRequest.current?.abort();
                              if (!error && !refused && onOpenSourceReceipt)
                                onOpenSourceReceipt(source);
                              else onOpenSource(source.id);
                            }}
                            onToggleHidden={() => {
                              hitRequest.current?.abort();
                              void toggleHidden(source);
                            }}
                            onProcessingRefresh={() =>
                              setProcessingRefresh((value) => value + 1)
                            }
                          />
                        );
                      })}
                    </>
                  )
                }
              />
            )}
            {active && visible && addOpen && renderAddDialog?.(closeAdd)}
            {viewer && addTip && (
              <span role="tooltip" className="not-available-tip" style={addTip}>
                {ADD_NEEDS_ROLE}
              </span>
            )}
          </div>
        </div>
      )}
      {!sources && (
        <div
          ref={viewRef}
          className={`research-library-view${canWrite ? "" : " research-library-view--no-hide"}`}
          onPointerOver={pointTo}
          onPointerLeave={() => setTip(undefined)}
          onFocus={pointTo}
          onBlur={() => setTip(undefined)}
        >
          {emptyWords ? (
            <>
              <HelpEmpty words={emptyWords} onAction={onOpenSources} />
              {importEntry()}
            </>
          ) : (
            <LiftedLibraryView
              {...liftedLibraryViewValues({
                filters: { ...filters, updatedSince },
                previousSeenAt,
                onNewUnavailable: () => {
                  if (!personalMarkers) {
                    setItemNote(
                      "New since last visit is available only to project members.",
                    );
                    return;
                  }
                  if (!currentVisit?.error) pendingNew.current = visitScope;
                  setItemNote(
                    currentVisit?.error
                      ? "Unable to read Library visit. Reopen Library to try again."
                      : "Loading Library visit…",
                  );
                },
                searchText: query,
                sort: filters.sort,
                onSort: (sort) => {
                  if (sort !== filters.sort) filterLibrary({ sort });
                },
                userId,
                loggerName: (id) => memberName(id) || "a member",
                total: itemTotal,
                matched: itemMatched,
                importedCount: exactImport?.ids.length,
                onClearImported: () => {
                  clearImported();
                  setSelectedItemId("");
                  setFocusTarget('[data-f="search"]');
                },
                hiddenCount: hiddenItems,
                showHidden: libHidden,
                onShowHidden: showHiddenItems,
                note: itemNote,
                onUndo:
                  canWrite && undoItem ? () => void undoHide() : undefined,
                onSearch: (text) => {
                  onLibraryTargetHandled?.();
                  onNotificationHandled?.();
                  setTargetError("");
                  setShowArrival(undefined);
                  clearImported();
                  setQuery(text.slice(0, 500));
                },
                onFilter: filterLibrary,
                onClearSearch: () => {
                  setQuery("");
                  filterLibrary({ query: "" }, true);
                },
                onReset: () => {
                  pendingNew.current = undefined;
                  setQuery("");
                  setLibHidden(false);
                  filterLibrary(
                    {
                      kind: "",
                      topic: "",
                      query: "",
                      logger: "",
                      exportStatus: "",
                      updatedSince: undefined,
                    },
                    true,
                  );
                },
              })}
              arrivals={
                <LiftedLibraryArrivals
                  hasLive={!!arrivals.length && !!memberList}
                  liveText={arrivalText(arrivals, memberName)}
                  liveShow={showNewItems}
                />
              }
              importEntry={importEntry()}
              libraryBody={
                <div className="research-library-main">
                  {/* Topic and Logger have no control in r14: today's filters
                    stay here, under the design's toolbar. */}
                  <div className="research-toolbar research-library-more">
                    <label>
                      Topic
                      <select
                        value={filters.topic}
                        onChange={(event) =>
                          update("topic", event.target.value)
                        }
                      >
                        <option value="">All Topics</option>
                        {topics.map((topic) => (
                          <option key={topic}>{topic}</option>
                        ))}
                      </select>
                    </label>
                    <label>
                      Export status
                      <select
                        value={filters.exportStatus}
                        onChange={(event) =>
                          update("exportStatus", event.target.value)
                        }
                      >
                        <option value="">All statuses</option>
                        {ClipExportStatusSchema.options.map((status) => (
                          <option key={status} value={status}>
                            {status.replaceAll("_", " ")}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      Logger
                      <select
                        value={filters.logger}
                        onChange={(event) =>
                          update("logger", event.target.value)
                        }
                      >
                        <option value="">All loggers</option>
                        {members.map(({ user }) => (
                          <option key={user.id} value={user.id}>
                            {user.displayName}
                          </option>
                        ))}
                      </select>
                    </label>
                    {textSizeControl}
                  </div>
                  {error && (
                    <p role="alert">
                      {error}{" "}
                      <button
                        type="button"
                        onClick={() => setRetry((value) => value + 1)}
                      >
                        Try again
                      </button>
                    </p>
                  )}
                  {targetError && <p role="alert">{targetError}</p>}
                  {clipNotification &&
                    (notificationRead.error ||
                      refused ||
                      snapshotRead.refused ||
                      selectedRead.refused) && (
                      <p role="alert">
                        The notification target is no longer available.
                      </p>
                    )}
                  {clipNotification &&
                    !notificationRead.data &&
                    !notificationRead.error &&
                    !refused &&
                    !snapshotRead.refused && (
                      <p role="status">Opening notification target…</p>
                    )}
                  {clipNotification &&
                    selectedItem?.id === notificationRead.data?.item.id &&
                    notificationRead.data &&
                    !notificationRead.error && (
                      <div role="status">
                        {notificationRead.data.comment ? (
                          <>
                            Mentioned clip comment:{" "}
                            {notificationRead.data.comment.body}
                            {notificationRead.data.comment.sourceTimeMs !==
                              undefined &&
                              ` (source time ${notificationRead.data.comment.sourceTimeMs / 1000}s)`}
                          </>
                        ) : (
                          "Opened the exact export notification clip."
                        )}
                      </div>
                    )}
                  {(!itemRows || target || recoveringPage) && !error && (
                    <p role="status">Loading {tab}…</p>
                  )}
                  {data?.length === 0 && !recoveringPage && (
                    <p>
                      No {libHidden ? "hidden" : "logged"} items match this
                      view.{" "}
                      {!libHidden &&
                        !exactImport &&
                        query.trim() &&
                        filters.query === query.trim() &&
                        importEntry(query)}
                    </p>
                  )}
                  {!target && (itemRows || selectedItem) && (
                    <div
                      className={`research-library-body${selectedItem ? (compact ? " research-library-full" : " research-library-split") : ""}`}
                    >
                      <div
                        role="listbox"
                        aria-label={`Library items, ${itemRows?.length ?? 0} shown`}
                        className="research-library-list"
                        ref={libraryListRef}
                        onKeyDown={moveInList}
                      >
                        {itemRows?.map((item, index) => (
                          <LibraryRow
                            key={JSON.stringify([projectId, userId, item.id])}
                            thumbnailVisible={thumbnailVisible(item.id)}
                            request={request}
                            item={item}
                            sourceRead={librarySources?.get(item.sourceId)}
                            loggedBy={memberName(item.createdBy)}
                            importerName={importerName(item)}
                            fresh={
                              (arrivalIds?.has(item.id) ?? false) ||
                              (!!previousSeenAt &&
                                !!userId &&
                                Date.parse(item.updatedAt) >
                                  Date.parse(previousSeenAt) &&
                                !(
                                  item.createdBy === userId &&
                                  item.version === 1
                                ))
                            }
                            open={!target && item.id === selectedItemId}
                            focusable={item.id === rowTabStop}
                            peek={item.id === peekId}
                            low={index >= itemRows.length - 2 && index > 1}
                            onOpen={() => {
                              onLibraryTargetHandled?.();
                              onNotificationHandled?.();
                              setTargetError("");
                              setUndoFocus(undefined);
                              setFocusId(item.id);
                              setPeekId("");
                              setSelectedItemId(item.id);
                            }}
                            onPeek={(on) => setPeekId(on ? item.id : "")}
                          />
                        ))}
                      </div>
                      {selectedItem && (
                        <LibraryDetail
                          key={selectedItem.id}
                          request={request}
                          webClipExports={webClipExports && active && visible}
                          desktopExportAuthorization={
                            active && visible
                              ? desktopExportAuthorization
                              : undefined
                          }
                          item={selectedItem}
                          sourceRead={librarySources?.get(
                            selectedItem.sourceId,
                          )}
                          loggedBy={memberName(selectedItem.createdBy)}
                          mark={selectedMark}
                          onOpenLibraryAddress={onOpenLibraryAddress}
                          index={selectedPlace.index}
                          count={selectedPlace.count}
                          hasPrevious={!!selectedPlace.previous}
                          hasNext={!!selectedPlace.next}
                          docked={!compact}
                          canWrite={canWrite && active && visible}
                          renderQuotePersonEditor={renderQuotePersonEditor}
                          canHide={canWrite}
                          onHide={(hide) => void hideItem(selectedItem, hide)}
                          onDelete={
                            canWrite &&
                            active &&
                            visible &&
                            selectedItem.kind !== "page" &&
                            !deletingItem
                              ? () => void deleteItem(selectedItem)
                              : undefined
                          }
                          onMetadataSaved={() => setRetry((value) => value + 1)}
                          topicSuggestions={topics}
                          audioFile={
                            localAudio?.sourceId === selectedItem.sourceId
                              ? localAudio.file
                              : undefined
                          }
                          onClose={closeDetail}
                          onStep={stepItem}
                          clipTargets={active && visible}
                          onOpenSource={(target) => {
                            if (selectedItem.kind === "page" && onOpenPage)
                              return onOpenPage(selectedItem.sourceId);
                            const comment =
                              clipNotification?.kind === "mention" &&
                              notificationRead.data?.item.id ===
                                selectedItem.id &&
                              !notificationRead.error
                                ? notificationRead.data.comment
                                : undefined;
                            onOpenSource(
                              selectedItem.sourceId,
                              target?.kind === "clip" &&
                                target.clipId === comment?.clipId &&
                                comment.sourceTimeMs !== undefined
                                ? {
                                    ...target,
                                    sourceTimeMs: comment.sourceTimeMs,
                                  }
                                : target,
                            );
                          }}
                        />
                      )}
                    </div>
                  )}
                  {libraryPaged && (
                    <div
                      className="research-pagination"
                      aria-label="Result pages"
                    >
                      <button
                        type="button"
                        disabled={!filters.page}
                        aria-description={offReason([
                          !filters.page,
                          "Already on the first page.",
                        ])}
                        onClick={() => update("page", filters.page - 1)}
                      >
                        Previous
                      </button>
                      <span>Page {filters.page + 1}</span>
                      <button
                        type="button"
                        disabled={
                          data?.length !== researchPageSize ||
                          filters.page >= 3333
                        }
                        aria-description={offReason([
                          data?.length !== researchPageSize ||
                            filters.page >= 3333,
                          "Already on the last page.",
                        ])}
                        onClick={() => update("page", filters.page + 1)}
                      >
                        Next
                      </button>
                    </div>
                  )}
                </div>
              }
            />
          )}
          {canOpenImport &&
            importSessionInterrupted(
              importSession,
              request,
              projectId,
              userId,
            ) && (
              <div className="ri-receipt-toast">
                <span role="status">
                  The import dialog closed when your session changed. If an
                  import was in progress, check this Library before importing
                  again.
                </span>
                <button
                  type="button"
                  aria-label="Dismiss import notice"
                  onClick={() => setImportSession(undefined)}
                >
                  ×
                </button>
              </div>
            )}
          {currentImport?.open && canOpenImport && userId && (
            <ResearchImportDialog
              request={request}
              targetProjectId={projectId}
              actorId={userId}
              projectName={projectName ?? "this project"}
              filters={currentImport.filters}
              onFilters={(next) =>
                setImportSession((current) =>
                  current?.scope === visitScope
                    ? { ...current, filters: next }
                    : current,
                )
              }
              onClose={closeImport}
              onImported={acceptImport}
              refreshRevision={refresh + retry}
              pending={currentImport.pending}
            />
          )}
          {currentToast && canOpenImport && (
            <ImportReceiptToast
              key={currentToast.receipt.operationId}
              receipt={currentToast.receipt}
              onDismiss={dismissImportToast}
            />
          )}
          {tip && (
            <span
              role="tooltip"
              className="not-available-tip"
              style={tip.style}
            >
              {tip.reason}
            </span>
          )}
        </div>
      )}
    </section>
  );
}

/** Record the first visible row and its screen offset after every layout and
 * scroll or resize event. Restore that same identity after passive list/toolbar
 * churn. Offsets from another window size say nothing about what the data moved.
 * No correction on an explicit navigation, scope change or hidden detail. */
function useCatalogScrollAnchor(
  ref: RefObject<HTMLDivElement | null>,
  filter: string,
  active: boolean,
  hidden: boolean,
  navigating: boolean,
  scope: object,
  data: unknown,
  arrivalCount: number,
  detailOpen: boolean,
) {
  const last = useRef<
    | {
        data: unknown;
        arrivalCount: number;
        detailOpen: boolean;
      }
    | undefined
  >(undefined);
  const anchor = useRef<
    | { scope: object; filter: string; size: string; rows: ScrollRow[] }
    | undefined
  >(undefined);
  const windowSize = () => `${window.innerWidth}x${window.innerHeight}`;
  const rows = () =>
    [
      ...(ref.current?.querySelectorAll<HTMLElement>(
        "[data-row], [data-srow]",
      ) ?? []),
    ].flatMap((row) => {
      const id = row.dataset.row ?? row.dataset.srow;
      const { top, bottom } = row.getBoundingClientRect();
      return id ? [{ id, top, bottom }] : [];
    });
  const capture = () => {
    const list = ref.current;
    if (!list || !active || hidden || navigating) return;
    const rect = list.getBoundingClientRect();
    let top = Math.max(0, rect.top);
    let bottom = Math.min(window.innerHeight, rect.bottom);
    for (
      let port = list.parentElement;
      port && port !== document.body;
      port = port.parentElement
    ) {
      if (/auto|scroll|hidden|clip/.test(getComputedStyle(port).overflowY)) {
        const bounds = port.getBoundingClientRect();
        top = Math.max(top, bounds.top);
        bottom = Math.min(bottom, bounds.bottom);
      }
    }
    const candidates =
      top < bottom ? scrollAnchorCandidates(rows(), top, bottom) : [];
    anchor.current = candidates.length
      ? { scope, filter, size: windowSize(), rows: candidates }
      : undefined;
  };
  useLayoutEffect(() => {
    const list = ref.current;
    const prior = anchor.current;
    if (!list || !active || hidden || navigating) {
      anchor.current = undefined;
      return;
    }
    const previous = last.current;
    last.current = { data, arrivalCount, detailOpen };
    if (
      previous &&
      previous.detailOpen === detailOpen &&
      (previous.data !== data || previous.arrivalCount !== arrivalCount) &&
      prior?.scope === scope &&
      prior.filter === filter &&
      prior.size === windowSize()
    ) {
      let delta = scrollAnchorDelta(prior.rows, rows()) ?? 0;
      if (Math.abs(delta) > 0.5) {
        // Prefer the list's own scroll; use the enclosing scroll port when
        // the hosted layout has no independently scrolling list.
        let port: HTMLElement | null = list;
        while (port && port !== document.body && Math.abs(delta) > 0.5) {
          if (
            port.scrollHeight > port.clientHeight &&
            /auto|scroll/.test(getComputedStyle(port).overflowY)
          ) {
            const before = port.scrollTop;
            port.scrollTop += delta;
            delta -= port.scrollTop - before;
          }
          port = port.parentElement;
        }
        if (Math.abs(delta) > 0.5) window.scrollBy(0, delta);
      }
    }
    capture();
  });
  useEffect(() => {
    if (!active || hidden || navigating) return;
    const listener = () => capture();
    window.addEventListener("scroll", listener, true);
    window.addEventListener("resize", listener);
    return () => {
      window.removeEventListener("scroll", listener, true);
      window.removeEventListener("resize", listener);
    };
  });
}

/** The design's sWide: the window is at least 900 CSS pixels wide. */
function useWide() {
  return useWorkMedia("(min-width: 900px)", true);
}

export function commentLabel(count: { total: number; unread: number }) {
  return `Comments · ${count.total}${count.unread ? ` · ${count.unread} new` : ""}`;
}

/**
 * The Library detail panel (RS-DF-19c): the lifted r14 detail, filled from
 * the item and its source. A YouTube clip plays its saved range in the
 * design's player box; local video, audio and local image originals keep
 * today's players and relink status below the design's actions.
 */
function LibraryDetail({
  request,
  item,
  sourceRead,
  canWrite,
  canHide,
  onHide,
  onDelete,
  onMetadataSaved,
  topicSuggestions,
  audioFile,
  renderQuotePersonEditor,
  desktopExportAuthorization,
  clipTargets,
  webClipExports,
  mark,
  onOpenLibraryAddress,
  onOpenSource,
  ...options
}: {
  request: ResearchRequest;
  desktopExportAuthorization?: string | undefined;
  /** Open source goes to a clip's saved range, not to the video's start. */
  clipTargets: boolean;
  webClipExports: boolean;
  item: LibraryEntry;
  sourceRead?: ResearchReadState<LibrarySource> | undefined;
  loggedBy: string;
  mark?: LibraryImportMark | undefined;
  onOpenLibraryAddress?: ((address: LibraryAddress) => void) | undefined;
  index: number;
  count: number | undefined;
  hasPrevious: boolean;
  hasNext: boolean;
  docked: boolean;
  canWrite: boolean;
  canHide: boolean;
  onHide(hidden: boolean): void;
  onDelete?: (() => void) | undefined;
  onMetadataSaved(): void;
  topicSuggestions: readonly string[];
  audioFile?: File | undefined;
  renderQuotePersonEditor?: QuotePersonEditor | undefined;
  onClose(): void;
  onStep(direction: 1 | -1): void;
  onOpenSource(target?: SourceOpenTarget): void;
}) {
  const { projectId, sourceId } = item;
  const { data: source, error: sourceError } = sourceRead ?? {};
  const openAttempt = useRef<AbortController | undefined>(undefined);
  const [openNotice, setOpenNotice] = useState("");
  useLayoutEffect(() => {
    setOpenNotice("");
    return () => {
      openAttempt.current?.abort();
      openAttempt.current = undefined;
    };
  }, [
    clipTargets,
    request,
    item.id,
    item.version,
    source?.id,
    source?.version,
  ]);
  async function openSource() {
    if (!source && pdfQuotePage(item)) {
      setOpenNotice("The saved PDF source is still loading.");
      return;
    }
    if (
      source?.kind === "pdf" &&
      (pdfQuotePage(item) || item.kind === "still")
    ) {
      if (openAttempt.current) return;
      const controller = new AbortController();
      openAttempt.current = controller;
      setOpenNotice("Checking the saved PDF page…");
      try {
        const { readPdfSourceTarget } = await import("./pdf-source-target.ts");
        const target = await readPdfSourceTarget(
          request,
          item,
          source,
          crypto.randomUUID(),
          controller.signal,
        );
        if (!controller.signal.aborted && openAttempt.current === controller)
          onOpenSource(target);
      } catch (error) {
        if (!controller.signal.aborted && openAttempt.current === controller)
          setOpenNotice(
            researchError(error, "Unable to open the saved PDF page."),
          );
      } finally {
        if (openAttempt.current === controller) openAttempt.current = undefined;
      }
      return;
    }
    if (
      !clipTargets ||
      (item.kind !== "audio" &&
        (item.kind !== "clip" ||
          (source &&
            source.kind !== "youtube" &&
            !(source.kind === "local_video" && registeredFile(source)))))
    ) {
      onOpenSource();
      return;
    }
    if (!source) {
      setOpenNotice(sourceError || "The clip source is not available yet.");
      return;
    }
    if (openAttempt.current) return;
    const controller = new AbortController();
    openAttempt.current = controller;
    setOpenNotice("Checking the saved clip range…");
    try {
      const readTarget =
        source.kind === "local_video"
          ? readLocalClipTarget
          : readLibraryClipSourceTarget;
      const intent = crypto.randomUUID();
      const target =
        item.kind === "audio"
          ? await readAudioSelectionTarget(
              request,
              item,
              source,
              intent,
              controller.signal,
            )
          : await readTarget(request, item, source, intent, controller.signal);
      if (!controller.signal.aborted && openAttempt.current === controller)
        onOpenSource(target);
    } catch (error) {
      if (!controller.signal.aborted && openAttempt.current === controller)
        setOpenNotice(researchError(error, "Unable to open the saved clip."));
    } finally {
      if (openAttempt.current === controller) openAttempt.current = undefined;
    }
  }

  const reference = registeredFile(source);
  const filePath = localFilePath(projectId, sourceId);
  const localMedia =
    !!reference &&
    ((item.kind === "clip" && source?.kind === "local_video") ||
      (item.kind === "still" && source?.kind === "image") ||
      item.kind === "audio");
  const original = useLocalOriginal(
    request,
    projectId,
    localMedia ? sourceId : undefined,
  );
  const picturePath =
    item.kind !== "still" || !source
      ? undefined
      : reference && source.kind === "image"
        ? `${filePath}/thumbnail`
        : `${projectPath(projectId)}/stills/${item.id}/assets/display`;
  const picture = useResearchImage(request, picturePath);
  const quotePicture = useResearchImage(
    request,
    item.kind === "quote" && source && source.kind !== "pdf"
      ? `${projectPath(projectId)}/library-reference-pictures/quote/${item.id}/display`
      : undefined,
    item.version,
  );
  // A kept still's manifest carries its alt text (r14 D.alt).
  const keptStill = item.kind === "still" && !!source && !reference;
  const loadManifest = useCallback(
    async (signal: AbortSignal) => {
      // Shared source metadata can be ready on the detail's first mount.
      // Let StrictMode dispose its throwaway reader before requesting assets.
      await Promise.resolve();
      signal.throwIfAborted();
      return readResearch(
        request,
        `${projectPath(projectId)}/stills/${item.id}/assets`,
        StillAssetManifestSchema,
        { signal },
      );
    },
    [item.id, projectId, request],
  );
  const { data: manifest } = useResearchRead(loadManifest, keptStill);

  // A YouTube clip plays from In and stops at Out, as the Video source
  // view's rail does (RS-DF-13c): seek, play, and pause at the Out.
  const mediaId =
    source?.kind === "youtube"
      ? (source.sourceIdentity?.providerMediaId ?? source.providerMediaId)
      : undefined;
  const videoId =
    mediaId && /^[A-Za-z0-9_-]{11}$/u.test(mediaId) ? mediaId : undefined;
  const range = item.kind === "clip" ? item.content : undefined;
  const endMs = range?.endMs;
  const lifted =
    !!range && !!source && !(source.kind === "local_video" && reference);
  const player = useRef<YouTubePlayerHandle>(null);
  const localPlayer = useRef<HTMLVideoElement>(null);
  const [status, setStatus] = useState<YouTubePlayerStatus>("loading");
  const [playback, setPlaybackState] = useState<DetailPlayback>({
    state: "idle",
  });
  const playing = useRef(playback);
  const setPlayback = useCallback((next: DetailPlayback) => {
    playing.current = next;
    setPlaybackState(next);
  }, []);
  const section = useRef<HTMLDivElement>(null);
  // Beside the last rows the docked detail ends with the list, so its top can
  // be above the window: bring it down into view (#793).
  const docked = options.docked;
  useLayoutEffect(() => {
    const panel = section.current;
    if (docked && panel && panel.getBoundingClientRect().top < 0)
      panel.scrollIntoView({ block: "start" });
  }, [docked]);
  const expiryRegistry = useContext(ProjectDraftContext);
  // A detail is keyed by item. Keep its editor before the child unmounts
  // when the next row opens, including keyboard navigation.
  useLayoutEffect(
    () => () =>
      expiryRegistry?.retainForNavigation(
        "clip-metadata:",
        "person-editor:",
        "typed-quote:",
      ),
    [expiryRegistry],
  );
  const personEditorKey = `person-editor:${item.id}:${source?.id}`;
  const [personEdit, setPersonEdit] = useState<{
    item: QuoteItem;
    source: LibrarySource;
    request: ResearchRequest;
  }>();
  const canEditPerson =
    !!renderQuotePersonEditor && canEditLibraryQuote(canWrite, item, source);
  useLayoutEffect(() => {
    if (!expiryRegistry || !canEditPerson || item.kind !== "quote" || !source)
      return;
    const reopen = expiryRegistry.peek<boolean>(personEditorKey);
    expiryRegistry.consume(personEditorKey);
    if (reopen?.value) setPersonEdit({ item, source, request });
  }, [expiryRegistry, personEditorKey, canEditPerson, item, source, request]);
  const editingPerson =
    canEditPerson &&
    personEdit?.request === request &&
    personEdit.item.id === item.id &&
    personEdit.source.id === source?.id
      ? personEdit
      : undefined;
  useLayoutEffect(() => {
    if (
      !expiryRegistry ||
      !editingPerson ||
      editingPerson.item.version !== item.version
    )
      return;
    return expiryRegistry.bind(personEditorKey, true);
  }, [expiryRegistry, editingPerson, personEditorKey, item.version]);
  const restoreEditFocus = useRef(false);
  function closePersonEdit() {
    restoreEditFocus.current = true;
    setPersonEdit(undefined);
  }
  useLayoutEffect(() => {
    const button =
      section.current?.querySelector<HTMLElement>('[data-f="qp-edit"]');
    if (canEditPerson && !editingPerson) {
      button?.removeAttribute("aria-disabled");
      button?.removeAttribute("aria-description");
    } else {
      button?.setAttribute("aria-disabled", "true");
      button?.setAttribute(
        "aria-description",
        editingPerson
          ? "Finish editing the person first."
          : libraryUnavailableReason("edit", canWrite),
      );
    }
    if (!canEditPerson) {
      setPersonEdit(undefined);
    }
    if (restoreEditFocus.current && !editingPerson) {
      restoreEditFocus.current = false;
      if (canEditPerson) button?.focus();
    }
  }, [canEditPerson, editingPerson, canWrite]);
  const [copyError, setCopyError] = useState("");
  const copyAttempt = useRef(0);
  useLayoutEffect(() => {
    setCopyError("");
    return () => {
      copyAttempt.current++;
    };
  }, [request, item.id, item.version, source?.id, source?.version]);
  // Play moves focus to Pause, and Pause or the Out back to Play (r14 pvPlay).
  const focusAfter = useRef("");
  const onTimeChange = useCallback(
    (ms: number) => {
      if (endMs === undefined || playing.current.state !== "playing") return;
      if (ms < endMs) return setPlayback({ state: "playing", ms });
      player.current?.pause();
      focusAfter.current = '[data-f="pv-play"]';
      setPlayback({ state: "done" });
    },
    // Catalog polling returns a fresh item object even for an unchanged range.
    // Keep the callback stable so the hosted player is not rebuilt mid-play.
    [endMs, setPlayback],
  );
  useEffect(() => {
    if (!focusAfter.current) return;
    const target = section.current?.querySelector<HTMLElement>(
      focusAfter.current,
    );
    if (!target) return;
    target.focus();
    focusAfter.current = "";
  }, [playback.state]);
  // As the Video source view keeps its player box when the YouTube player
  // cannot load (RS-DF-13b), Play shows; pressing it then says so.
  const failed = playback.state !== "idle" && status === "error";
  const shown: DetailPlayback = !lifted
    ? { state: "none" }
    : !videoId || failed || playback.state === "unavailable"
      ? {
          state: "unavailable",
          reason:
            "This clip’s video can’t play here. The excerpt, range and citation are kept.",
        }
      : playback;

  // The ⋯ menu (r14 toggleMenu): opening it focuses Hide; Escape returns to ⋯.
  const [menuOpen, setMenuOpen] = useState(false);
  useLayoutEffect(() => {
    const root = section.current;
    const more = root?.querySelector<HTMLElement>('[data-f="item-menu"]');
    if (canHide) {
      more?.removeAttribute("aria-disabled");
      more?.removeAttribute("aria-description");
    } else {
      more?.setAttribute("aria-disabled", "true");
      more?.setAttribute(
        "aria-description",
        libraryUnavailableReason("menu", canWrite),
      );
    }
    const remove = root?.querySelector<HTMLElement>('[data-f="mi-delete"]');
    if (onDelete && canWrite) {
      remove?.removeAttribute("aria-disabled");
      remove?.removeAttribute("aria-description");
    } else {
      remove?.setAttribute("aria-disabled", "true");
      remove?.setAttribute(
        "aria-description",
        libraryUnavailableReason("delete", canWrite),
      );
    }
  }, [canHide, menuOpen, onDelete, canWrite]);
  // The lifted Previous and Next have no slot for why they are off.
  useLayoutEffect(() => {
    for (const [name, reason] of [
      ["prev", "Already on the first item."],
      ["next", "Already on the last item."],
    ] as const) {
      const button = section.current?.querySelector<HTMLButtonElement>(
        `button[data-f="${name}"]`,
      );
      describeOff(button, offReason([button?.disabled, reason]));
    }
  });
  useEffect(() => {
    if (menuOpen)
      section.current
        ?.querySelector<HTMLElement>('[data-f="mi-hide"]')
        ?.focus();
  }, [menuOpen]);
  // As the header's popovers do, it closes on a press outside it; and when
  // Tab leaves it. Focus stays where the person put it (#793).
  useEffect(() => {
    if (!menuOpen) return;
    const outside = (event: Event) => {
      const inside = (event.target as Element | null)?.closest?.(
        '[data-f="item-menu"], [data-f="item-menu-list"]',
      );
      if (!inside || !section.current?.contains(inside)) setMenuOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [menuOpen]);
  const detailState = {
    ...options,
    mark,
    onOpenSource: () => void openSource(),
    menu: {
      open: menuOpen,
      canHide,
      onToggle: () => setMenuOpen((open) => !open),
      onClose: () => {
        setMenuOpen(false);
        section.current
          ?.querySelector<HTMLElement>('[data-f="item-menu"]')
          ?.focus();
      },
      onHide: (hidden: boolean) => {
        setMenuOpen(false);
        onHide(hidden);
      },
      onDelete:
        onDelete && canWrite
          ? () => {
              setMenuOpen(false);
              onDelete();
              section.current
                ?.querySelector<HTMLElement>('[data-f="item-menu"]')
                ?.focus();
            }
          : undefined,
    },
    item,
    source,
    sourceTitle: source ? sourceTitle(source) : "",
    picture: picture?.path === picturePath ? picture?.url : undefined,
    playback: shown,
    onEditPerson:
      canEditPerson && !editingPerson
        ? () => {
            if (item.kind === "quote" && source) {
              setPersonEdit({ item, source, request });
            }
          }
        : undefined,
    onCopyRefused: (message: string) => {
      copyAttempt.current++;
      setCopyError(message);
    },
    onCopy: (text: string) => {
      const attempt = ++copyAttempt.current;
      setCopyError("");
      void (async () => {
        try {
          if (!navigator.clipboard) throw new Error("Clipboard unavailable");
          await navigator.clipboard.writeText(text);
        } catch {
          if (attempt === copyAttempt.current)
            setCopyError("Unable to copy to the clipboard. Try again.");
        }
      })();
    },
    onPlay: (startMs: number) => {
      if (status === "error") {
        focusAfter.current = '[data-f="title"]';
        return setPlayback({ state: "unavailable", reason: "" });
      }
      // Until the player is ready, Play waits (as the rail's Play does).
      const handle = player.current;
      if (!handle?.seekTo(startMs) || !handle.play()) return;
      focusAfter.current = '[data-f="pv-stop"]';
      setPlayback({ state: "playing", ms: startMs });
    },
    onPause: () => {
      player.current?.pause();
      const now = playing.current;
      focusAfter.current = '[data-f="pv-play"]';
      setPlayback(
        now.state === "playing" ? { state: "paused", ms: now.ms } : now,
      );
    },
  };
  const asset = sourceError
    ? { status: "missing" as const }
    : stillPictureForPath(picturePath, picture);
  const values =
    item.kind === "still"
      ? stillDetailValues({
          ...detailState,
          item,
          asset,
          altText: manifest?.provenance.altText,
        })
      : liftedLibraryDetailValues(detailState);
  const Detail =
    item.kind === "still" ? LiftedStillDetail : LiftedLibraryDetail;
  return (
    <div
      ref={section}
      className={
        item.kind === "still"
          ? "research-library-detail research-still-detail"
          : "research-library-detail"
      }
    >
      <Detail
        {...values}
        importMark={
          <LibraryImportMarkView
            key={mark?.href ?? mark?.name}
            mark={mark}
            onOpen={onOpenLibraryAddress}
          />
        }
        itemMenu={
          <LiftedLibraryItemMenu {...libraryItemMenuValues(detailState)} />
        }
        qpEditor={
          editingPerson && renderQuotePersonEditor
            ? renderQuotePersonEditor(
                editingPerson.item,
                editingPerson.source,
                closePersonEdit,
              )
            : null
        }
        pagePreview={
          // The lifted preview slot precedes the excerpt for both media kinds.
          item.kind === "audio" ? (
            <AudioItemPlayer
              item={item}
              request={request}
              file={audioFile}
              originalUrl={original.url}
              onOriginalError={original.refresh}
              originalChecks={original.checks}
            />
          ) : item.kind === "quote" && source?.kind === "pdf" ? (
            <Suspense fallback={<p role="status">Loading the saved page…</p>}>
              <LibraryPdfPicture
                key={`${item.id}:${item.version}`}
                request={request}
                quote={item}
              />
            </Suspense>
          ) : (
            item.kind === "page" && (
              <LiftedLibraryPagePreview
                d={{ isPage: true, pgGroups: pageGroupsText(item) }}
              />
            )
          )
        }
        platformActions={
          item.kind === "clip" ? (
            <>
              {videoId && (
                <LibraryClipTimes
                  key={`${item.id}:${item.version}`}
                  request={request}
                  item={item}
                />
              )}
              {openNotice && <p role="status">{openNotice}</p>}
              {desktopExportAuthorization && (
                <DesktopLibraryDetailExport
                  request={request}
                  item={item}
                  source={source}
                  canWrite={canWrite}
                  authorization={desktopExportAuthorization}
                  original={original}
                />
              )}
              {webClipExports && source?.kind === "youtube" && (
                <WebLibraryDetailExport
                  request={request}
                  item={item}
                  source={source}
                  canWrite={canWrite}
                />
              )}
              <LibraryClipMetadataEditor
                request={request}
                item={item}
                canWrite={canWrite}
                onSaved={onMetadataSaved}
                topicSuggestions={topicSuggestions}
              />
            </>
          ) : (
            item.kind === "audio" &&
            openNotice && <p role="status">{openNotice}</p>
          )
        }
        comments={null}
        pvFrame={
          lifted &&
          videoId && (
            <div
              className="library-detail-embed"
              data-player-state={status}
              hidden={playback.state === "idle"}
            >
              <YouTubePlayer
                ref={player}
                videoId={videoId}
                bare
                onTimeChange={onTimeChange}
                onStatusChange={setStatus}
              />
            </div>
          )
        }
        media={
          <>
            {copyError && <p role="alert">{copyError}</p>}
            {item.kind !== "clip" && openNotice && (
              <p role="status">{openNotice}</p>
            )}
            {quotePicture?.url && (
              <div className="typed-quotes-picture">
                <img src={quotePicture.url} alt="Quote photo" />
              </div>
            )}
            {item.kind === "still" && asset.status !== "ready" && (
              <p role="status" className="muted">
                {asset.status === "loading"
                  ? "Loading picture…"
                  : "Picture unavailable."}
              </p>
            )}
            {localMedia && (
              <LocalOriginalStatus original={original} canWrite={canWrite} />
            )}
            {item.kind === "clip" &&
              reference &&
              source?.kind === "local_video" && (
                <LocalVideoPlayer
                  request={request}
                  path={filePath}
                  originalUrl={original.url}
                  onOriginalError={original.refresh}
                  originalChecks={original.checks}
                  player={localPlayer}
                  durationMs={
                    "durationMs" in source.details
                      ? source.details.durationMs
                      : undefined
                  }
                  range={item.content}
                  rangeIdentity={item.id}
                  pastPreviewHelp={originalHelp(original, canWrite)}
                />
              )}
          </>
        }
      />
    </div>
  );
}

function AudioItemPlayer({
  item,
  request,
  file,
  originalUrl,
  onOriginalError,
  originalChecks,
}: {
  item: Extract<LibraryEntry, { kind: "audio" }>;
  request: ResearchRequest;
  file: File | undefined;
  originalUrl: string | undefined;
  onOriginalError: () => void;
  originalChecks: number;
}) {
  const player = useRef<HTMLAudioElement>(null);
  const path = `${projectPath(item.projectId)}/audio/${item.sourceId}`;
  const load = useCallback(
    (signal: AbortSignal) =>
      readResearch(request, path, AudioAssetManifestSchema, { signal }),
    [path, request],
  );
  const { data, error } = useResearchRead(load);
  if (error)
    return (
      <p role="alert" className="muted">
        {error}
      </p>
    );
  if (!data) return <p role="status">Loading waveform…</p>;
  return (
    <Suspense fallback={<p role="status">Loading waveform…</p>}>
      <AudioPlayer
        request={request}
        path={path}
        manifest={data}
        file={file}
        originalUrl={originalUrl}
        onOriginalError={onOriginalError}
        originalChecks={originalChecks}
        player={player}
        range={item.content}
      />
    </Suspense>
  );
}

/** Reads only for mounted, currently visible Sources rows, never for the
 * whole catalog or on every passive catalog poll. */
type VisibleSourceRowProps = {
  source: CountedSource;
  keywordCell?: ReactNode;
  projectId: string;
  request: ResearchRequest;
  userId: string | undefined;
  memberList: ProjectMemberSummary[] | undefined;
  administrator?: VeraAdministrator | undefined;
  enabled: boolean;
  refresh: number;
  transcriptReady: boolean;
  item: TranscriptionBatchItem | undefined;
  wide: boolean;
  fresh: boolean;
  canWrite: boolean;
  onOpen: () => void;
  onToggleHidden: () => void;
  onProcessingRefresh: () => void;
};

export function VisibleSourceRow(props: VisibleSourceRowProps) {
  // Source kinds with no media reader render directly. Keep the media
  // component stable for image/audio rows whose saved evidence can change.
  const { kind } = props.source;
  if (kind === "youtube") return <SourceRowWithPoster {...props} />;
  if (kind !== "image" && kind !== "audio" && kind !== "pdf")
    return renderSourceRow(props);
  return <SourceRowWithMedia {...props} />;
}

function SourceRowWithPoster(props: VisibleSourceRowProps) {
  const { enabled, projectId, source, userId } = props;
  const poster = enabled
    ? sourceRowYouTubePoster(projectId, source)
    : undefined;
  const scope = JSON.stringify([projectId, source.id, userId, poster]);
  const [loaded, setLoaded] = useState<string>();
  useEffect(() => {
    if (!poster) return;
    let active = true;
    const image = new Image();
    image.src = poster;
    void image
      .decode()
      .then(() => {
        if (active) setLoaded(scope);
      })
      .catch(() => {
        if (active) setLoaded(undefined);
      });
    return () => {
      active = false;
    };
  }, [poster, scope]);
  return renderSourceRow(
    props,
    undefined,
    loaded === scope ? poster : undefined,
  );
}

const pdfRowPolling = {
  intervalMs: 4_000,
  while: (data: SourceRowMedia) =>
    !!data.pdfPreparation &&
    (!data.pdfPreparation.open || data.pdfPreparation.skipped > 0),
};

function SourceRowWithMedia(props: VisibleSourceRowProps) {
  const { request, projectId, source, userId, refresh, enabled } = props;
  // Stable even when a catalog poll reconstructs the same saved record.
  const targetKey = JSON.stringify(
    sourceRowMediaTarget(projectId, source) ?? null,
  );
  const target = useMemo(
    () => JSON.parse(targetKey) as SourceRowMediaTarget | null,
    [targetKey],
  );
  const mediaScope = JSON.stringify([
    userId,
    source.version,
    source.loggedCounts,
    refresh,
    targetKey,
  ]);
  const loadMedia = useCallback(
    (signal: AbortSignal): Promise<SourceRowMedia> =>
      target
        ? readSourceRowMedia(request, target, signal)
        : Promise.resolve({}),
    [request, target, mediaScope],
  );
  const media = useResearchRead(
    loadMedia,
    enabled && !!target,
    refresh,
    target?.kind === "pdf" ? pdfRowPolling : false,
  );
  const data = enabled && !media.error ? media.data : undefined;
  const picture = useResearchImage(
    request,
    data?.picturePath,
    refresh,
    JSON.stringify([mediaScope, data?.pictureRevision]),
  );
  return renderSourceRow(props, data, picture?.url);
}

function renderSourceRow(
  {
    source,
    keywordCell,
    projectId,
    request,
    userId,
    memberList,
    administrator,
    enabled,
    transcriptReady,
    item,
    wide,
    fresh,
    canWrite,
    onOpen,
    onToggleHidden,
    onProcessingRefresh,
  }: VisibleSourceRowProps,
  data?: SourceRowMedia,
  url?: string,
) {
  const row = sourceRowData(
    source,
    sourceTitle(source),
    source.loggedCounts,
    sourceCreatorName(source, userId, memberList, administrator),
    {
      transcriptReady:
        enabled && (transcriptReady || data?.transcriptReady === true),
      imageReady: source.kind === "image" && !!url,
      pdfPreparation: enabled ? data?.pdfPreparation : undefined,
    },
  );
  if (item && enabled) row.status = processingStatus(item);
  const Row = keywordCell ? KeywordSourceRow : LiftedSourceRow;
  return (
    <Row
      hits={keywordCell}
      r={liftedSourceRowValues(row, {
        wide,
        fresh,
        hidden: source.hidden === true,
        onOpen,
        onToggleHidden,
        ...(url && {
          pictures:
            source.kind === "image" || source.kind === "pdf"
              ? { img: url }
              : { poster: url },
        }),
        ...(item && enabled
          ? {
              processingControls: (
                <>
                  {row.listSub ?? row.sub}
                  <SourceRowProcessingControls
                    key={JSON.stringify([item.id, item.version, canWrite])}
                    title={row.title}
                    item={item}
                    request={request}
                    projectId={projectId}
                    canWrite={canWrite}
                    refresh={onProcessingRefresh}
                  />
                </>
              ),
            }
          : {}),
      })}
      sWide={wide}
      sNarrow={!wide}
    />
  );
}

/** A Library row: the lifted r14 row, filled from the item and its source. */
function LibraryRow({
  request,
  item,
  sourceRead,
  thumbnailVisible,
  ...options
}: {
  request: ResearchRequest;
  item: LibraryEntry;
  sourceRead?: ResearchReadState<LibrarySource> | undefined;
  thumbnailVisible: boolean;
  loggedBy: string;
  importerName?: string | undefined;
  fresh: boolean;
  open: boolean;
  focusable: boolean;
  peek: boolean;
  low: boolean;
  onOpen: (event: MouseEvent<HTMLElement>) => void;
  onPeek: (on: boolean) => void;
}) {
  const { projectId, sourceId } = item;
  const source = sourceRead?.data;
  const localPicture =
    registeredFile(source) &&
    (item.kind === "still"
      ? source?.kind === "image"
      : item.kind === "clip" && source?.kind === "local_video");
  const picturePath = !source
    ? undefined
    : localPicture
      ? `${localFilePath(projectId, sourceId)}/thumbnail`
      : item.kind === "still"
        ? `${projectPath(projectId)}/stills/${item.id}/assets/thumbnail`
        : undefined;
  const picture = useResearchImage(
    request,
    thumbnailVisible ? picturePath : undefined,
    localPicture ? source?.version : item.version,
  );
  const values = liftedLibraryRowValues(item, {
    ...options,
    sourceTitle: source ? sourceTitle(source) : "",
    picture: picture?.path === picturePath ? picture?.url : undefined,
    allowPendingPeek: true,
  });
  return (
    <LiftedLibraryRow
      r={values}
      pageThumb={<LiftedLibraryPageThumb r={values} />}
    />
  );
}

/** A Research picture as an object URL, fetched with the member's access. */
export function useResearchImage(
  request: ResearchRequest,
  path: string | undefined,
  revision?: number,
  scope?: string,
  { retryBusy = false }: { retryBusy?: boolean } = {},
) {
  const identity = useMemo(
    () => ({ request, path, revision, scope }),
    [request, path, revision, scope],
  );
  const [image, setImage] = useState<{
    identity: typeof identity;
    path: string;
    url?: string;
    busy?: boolean;
  }>();
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    let url: string | undefined;
    let retryTimer: number | undefined;
    const load = async (retries: number) => {
      if (controller.signal.aborted) return;
      try {
        const response = await request(path, {
          signal: controller.signal,
          cache: "no-store",
        });
        if (controller.signal.aborted) return;
        if (retryBusy && response.status === 429) {
          if (retries === 3) {
            setImage({ identity, path, busy: true });
            return;
          }
          // The saved-page API sends Retry-After in seconds.
          const seconds = Number(response.headers.get("retry-after") ?? "5");
          const delay = Number.isFinite(seconds) && seconds >= 0 ? seconds : 5;
          retryTimer = window.setTimeout(
            () => void load(retries + 1),
            delay * 1000,
          );
          return;
        }
        if (
          !response.ok ||
          !response.headers
            .get("content-type")
            ?.match(/^image\/(png|jpeg|webp)(?:;|$)/u)
        )
          throw new Error("Image unavailable.");
        const blob = await response.blob();
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(blob);
        const raster = new Image();
        raster.src = url;
        await raster.decode();
        if (!controller.signal.aborted) setImage({ identity, path, url });
      } catch {
        if (url) {
          URL.revokeObjectURL(url);
          url = undefined;
        }
        if (!controller.signal.aborted) setImage({ identity, path });
      }
    };
    // StrictMode disposes its first mount before the microtask runs.
    // Do not dispatch a request for that already-cancelled picture.
    queueMicrotask(() => void load(0));
    return () => {
      window.clearTimeout(retryTimer);
      controller.abort();
      if (url) URL.revokeObjectURL(url);
      url = undefined;
    };
  }, [identity, path, request, retryBusy]);
  return image?.identity === identity ? image : undefined;
}

export function ResearchImage({
  request,
  path,
  alt,
}: {
  request: ResearchRequest;
  path: string;
  alt: string;
}) {
  const image = useResearchImage(request, path);
  if (image?.path !== path) return <span role="status">Loading picture…</span>;
  return image.url ? (
    <img src={image.url} alt={alt} />
  ) : (
    <p className="muted">Picture unavailable.</p>
  );
}
