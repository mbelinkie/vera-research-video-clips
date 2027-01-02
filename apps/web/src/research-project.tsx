import {
  ProjectDraftContext,
  useExpiryField,
} from "./project-expiry-drafts.tsx";
import type { ClipNotificationTarget } from "./notification-navigation.ts";
import {
  matchesRebuiltTarget,
  matchesRetainedKeywordTarget,
  staleKeywordNotice,
  type RetainedKeywordTarget,
  type SourceOpenTarget,
} from "./source-route.ts";
import {
  addReuseDraft,
  dismissReuseDraft,
  reuseDraftUrl,
  type ReuseDrafts,
} from "./reuse-drafts.js";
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
  type CSSProperties,
} from "react";
import {
  LibraryItemSchema,
  type LibrarySource,
  type LibraryItem,
  type Project,
  type YouTubeSourceDetails,
} from "@research-video/contracts";
import {
  projectPath,
  readResearch,
  researchRequest,
  setSourceHidden,
  ResearchScopeError,
  ResearchRequestError,
  type ResearchAuth,
  type ResearchRequest,
} from "./research-library-data.ts";
import {
  ResearchCatalog,
  researchError,
  sourceKinds,
  sourceTitle,
  useResearchRead,
} from "./research-catalog.tsx";
import { SourceDiscussion } from "./source-discussion.tsx";
import { CitationEditor } from "./citation-editor.tsx";
import "./source-screen-styles.ts";
import { OfflineSourceWorkspace } from "./offline-source-workspace.tsx";
import type {
  LibraryItemTarget,
  LibraryNavigationTarget,
} from "./library-quote-navigation.ts";
import type { LibraryAddress } from "./project-address.ts";
import { canEditLibraryQuote } from "./source-action-guards.ts";
import { TypedQuotesWorkspace } from "./typed-quotes-workspace.tsx";
import { TypeQuotePanel } from "./type-quote-panel.tsx";
import { addAnotherReceipt } from "./lifted/type-quote-panel-values.ts";
import {
  useAudioTranscriptController,
  type AudioTranscriptController,
} from "./audio-transcript-controller.ts";
import { desktopBridge } from "./api-client.ts";
import {
  offlineVideoTarget,
  createScopedSourceReader,
  type SourceRead,
} from "./offline-video-source.ts";
import { stagedFilePicker } from "./local-file-add-controller.ts";
import {
  localFilesUnavailableInPilot,
  registeredFile,
} from "./local-file-player.tsx";
import { LocalFilesWorkspace } from "./local-files-workspace.tsx";
import {
  chooseCaptureCropSession,
  finishCaptureCropSession,
  type CaptureCropSession,
  type CaptureCropTarget,
} from "./still-workspace-values.ts";
import { StillsWorkspace } from "./stills-workspace.tsx";
import type { BulkIntakePolicy } from "./source-bulk-intake-panel.tsx";
import { createPendingPdfLinks } from "./pending-pdf-links.ts";
import "./add-source-short-window.css";
import { useSourceReason, type PendingSourceReason } from "./source-reason.ts";
import {
  scopePendingReasons,
  rememberPendingReason,
  pendingReasonFor,
  resolvePendingReason,
} from "./pending-source-reasons.ts";
import { useHelpScreen } from "./help/help-state.ts";
import type { HelpScreen } from "./help/help-text.ts";
import { VideoSourceHead } from "./video-source-head.tsx";
import { YouTubeSourceView } from "./youtube-source-view.tsx";
import {
  scopedPlayback,
  eligibleEarlyPlayback,
  verifyPlaybackSource,
  type ScopedYouTubePlayback,
} from "./scoped-youtube-playback.ts";
import type { CaptureRecoveryBinding } from "./capture-expiry-draft.ts";
import { useVideoRailRecords } from "./video-rail-records.ts";
import { VideoTranscript } from "./video-transcript.tsx";
import { useTranslationOffer } from "./translation-offer.tsx";
import { useProjectCounts, type ProjectSync } from "./project-sync.ts";
import {
  useVideoTranscript,
  desktopPreferredEvidencePolicy,
  evidenceOnly,
  targetTranscriptLoad,
  targetReviewTrack,
} from "./video-transcript-records.ts";
import { VeraLoading } from "./vera-logo.tsx";
import { deferredScreen, retryScreenChunk } from "./deferred-screen.tsx";

// PDF.js and its fonts are large; load them only when a PDF source opens.
const AudioWorkspace = lazy(() =>
  import("./audio-workspace.tsx").then(({ AudioWorkspace }) => ({
    default: AudioWorkspace,
  })),
);
const PdfWorkspace = lazy(() =>
  import("./pdf-workspace.tsx").then(({ PdfWorkspace }) => ({
    default: PdfWorkspace,
  })),
);

const WebPageWorkspace = deferredScreen(async (attempt) => {
  const module =
    attempt === 0
      ? await import("./web-page-workspace.tsx")
      : await retryScreenChunk<typeof import("./web-page-workspace.tsx")>(
          import.meta.env.DEV
            ? "./web-page-workspace.tsx"
            : "__VERA_WEB_PAGE_CHUNK__",
          import.meta.url,
          attempt,
        );
  return module.WebPageWorkspace;
}, "web page");
const AddSourceDialog = deferredScreen(async (attempt) => {
  const module =
    attempt === 0
      ? await import("./add-source-dialog.tsx")
      : await retryScreenChunk<typeof import("./add-source-dialog.tsx")>(
          import.meta.env.DEV
            ? "./add-source-dialog.tsx"
            : "__VERA_ADD_SOURCE_CHUNK__",
          import.meta.url,
          attempt,
        );
  return module.AddSourceDialog;
}, "Add source");

type Quote = Extract<LibraryItem, { kind: "quote" }>;
type ManualQuoteIntent =
  | { sourceId: string; quote?: Quote; personOnly?: false }
  | { sourceId: string; quote: Quote; personOnly: true };

export type ResearchTab = "sources" | "library";

const sourceHelpScreens = {
  youtube: "video",
  provider_video: "video",
  local_video: "video",
  web_page: "page",
  image: "picture",
  audio: "sound",
  pdf: "pdf",
} as const satisfies Partial<Record<LibrarySource["kind"], HelpScreen>>;

function sourceHelpScreen(source: LibrarySource): HelpScreen {
  if (source.kind !== "offline") return sourceHelpScreens[source.kind];
  return "subtype" in source.details && source.details.subtype === "book"
    ? "book"
    : "source";
}

export function ResearchProject({
  project,
  auth,
  browserSession,
  desktopPreferredLanguage,
  desktopExportAuthorization,
  localImport,
  canWrite,
  viewer = false,
  audioTranscriptRunner,
  canHide = false,
  tab,
  sourceId,
  libraryAddressIntent,
  onLibraryAddressHandled,
  onOpenLibraryAddress,
  sourceTarget: openTarget,
  notificationTarget,
  onNotificationHandled,
  onOpenSource,
  onCloseSource,
  onOpenLibrary,
  onOpenSources,
  bulkPolicy,
  bulkDraft,
  onBulkDraftChange,
  captureRecovery,
  userId,
  personalMarkers = true,
  onCounts,
  onSync,
  readAgain = 0,
  keywordSources,
  onClearKeywordSources,
  onEditKeywords,
  viewSettings,
}: {
  viewSettings?: { size: number; onSize(size: number): void } | undefined;
  project: Project;
  auth: ResearchAuth;
  browserSession: boolean;
  desktopPreferredLanguage?: string | undefined;
  /** Legacy desktop caller; direct Link admission is now runtime-independent. */
  openSingleDesktopVideo?: boolean;
  desktopExportAuthorization?: string | undefined;
  localImport: boolean;
  canWrite: boolean;
  /** The member's role is Viewer, not merely unconfirmed yet. */
  viewer?: boolean;
  /** The Mac app's own runner, which keeps going while Authoring is open. */
  audioTranscriptRunner?: AudioTranscriptController | undefined;
  /** The Owner and Producers hide sources for everyone. */
  canHide?: boolean;
  tab: ResearchTab;
  sourceId: string | undefined;
  libraryAddressIntent?: LibraryAddress | undefined;
  onLibraryAddressHandled?: (() => void) | undefined;
  /** Legacy desktop cannot open a new web window; use its admitted shell route. */
  onOpenLibraryAddress?: ((address: LibraryAddress) => void) | undefined;
  sourceTarget?: SourceOpenTarget | undefined;
  notificationTarget?: ClipNotificationTarget | undefined;
  onNotificationHandled?: (() => void) | undefined;
  onOpenSource(id: string, target?: SourceOpenTarget): void;
  onCloseSource(): void;
  onOpenLibrary(): void;
  /** Back to the Sources list, as its tab does. */
  onOpenSources?(): void;
  bulkPolicy?: BulkIntakePolicy;
  bulkDraft?: string;
  onBulkDraftChange?(text: string): void;
  captureRecovery?: CaptureRecoveryBinding | undefined;
  /** The signed-in member, whom the Library calls "you". */
  userId?: string | undefined;
  personalMarkers?: boolean;
  /** Sources and Library counts for the header's row 2 (RS-DF-10). */
  onCounts?(counts: { sources: number; library: number }): void;
  /** Whether the project's reads reach VERA, for the header (#819). */
  onSync?(sync: ProjectSync): void;
  /** A new number asks for everything on screen again. */
  readAgain?: number;
  keywordSources?: { id: string; label: string } | undefined;
  onClearKeywordSources?: (() => void) | undefined;
  onEditKeywords?: (() => void) | undefined;
}) {
  const projectId = project.id;
  const localClip = openTarget?.kind === "local_clip" ? openTarget : undefined;
  const { authorization, csrfToken, onUnavailable, isCurrent } = auth;
  const request = useMemo(
    () =>
      researchRequest({ authorization, csrfToken, onUnavailable, isCurrent }),
    [authorization, csrfToken, onUnavailable, isCurrent, userId],
  );
  const pendingPdfLinks = useMemo(
    () => createPendingPdfLinks(),
    [request, projectId, userId],
  );
  const scopedTarget =
    openTarget?.projectId === projectId &&
    openTarget.sourceId === sourceId &&
    tab === "sources"
      ? openTarget
      : undefined;
  const needsRecheck =
    scopedTarget &&
    scopedTarget.kind !== "clip" &&
    scopedTarget.kind !== "local_clip" &&
    scopedTarget.kind !== "audio_selection" &&
    scopedTarget.kind !== "pdf_page" &&
    scopedTarget.resolution;
  const [checkedTarget, setCheckedTarget] = useState<{
    request: ResearchRequest;
    target: SourceOpenTarget;
    valid: boolean;
  }>();
  useEffect(() => {
    if (
      !scopedTarget ||
      scopedTarget.kind === "clip" ||
      scopedTarget.kind === "local_clip" ||
      scopedTarget.kind === "audio_selection" ||
      scopedTarget.kind === "pdf_page" ||
      !scopedTarget.resolution
    )
      return;
    const controller = new AbortController();
    void import("./keyword-target-read.ts")
      .then(({ revalidateFirstKeywordTarget }) =>
        revalidateFirstKeywordTarget(request, scopedTarget, controller.signal),
      )
      .then((valid) => {
        if (!controller.signal.aborted)
          setCheckedTarget({ request, target: scopedTarget, valid });
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setCheckedTarget({ request, target: scopedTarget, valid: false });
      });
    return () => controller.abort();
  }, [request, scopedTarget]);
  const checked =
    checkedTarget?.request === request && checkedTarget.target === scopedTarget
      ? checkedTarget.valid
      : undefined;
  const admittedTarget =
    needsRecheck && checked !== true ? undefined : scopedTarget;
  const sourceTarget =
    admittedTarget?.kind === "clip" || admittedTarget?.kind === "keyword"
      ? admittedTarget
      : undefined;
  const retainedTarget =
    admittedTarget &&
    admittedTarget.kind !== "clip" &&
    admittedTarget.kind !== "keyword" &&
    admittedTarget.kind !== "local_clip" &&
    admittedTarget.kind !== "audio_selection" &&
    admittedTarget.kind !== "pdf_page"
      ? admittedTarget
      : undefined;
  const pdfTarget =
    admittedTarget?.kind === "pdf_page" ? admittedTarget : undefined;
  const audioTarget =
    admittedTarget?.kind === "audio_selection" ? admittedTarget : undefined;
  const ownTranscripts = useAudioTranscriptController(
    request,
    projectId,
    userId,
    canWrite && !audioTranscriptRunner,
    localImport,
  );
  const audioTranscripts = audioTranscriptRunner ?? ownTranscripts;
  const [refresh, setRefresh] = useState(0);
  const bulkDraftRef = useRef(bulkDraft ?? "");
  const [libraryTarget, setLibraryTarget] = useState<LibraryItemTarget>();
  const addressedTarget = useMemo<LibraryNavigationTarget | undefined>(
    () =>
      tab === "library" && libraryAddressIntent?.projectId === projectId
        ? { request, address: libraryAddressIntent }
        : undefined,
    [request, tab, projectId, libraryAddressIntent],
  );
  const clearLibraryTarget = useCallback(() => {
    setLibraryTarget(undefined);
    onLibraryAddressHandled?.();
  }, [onLibraryAddressHandled]);
  useEffect(() => {
    if (
      libraryTarget &&
      (tab !== "library" ||
        libraryTarget.request !== request ||
        libraryTarget.item.projectId !== project.id)
    )
      setLibraryTarget(undefined);
  }, [tab, request, project.id, libraryTarget]);
  const [localTextSize, setLocalTextSize] = useExpiryField<number | string>(
    "project:text-size",
    100,
  );
  const textSize =
    viewSettings?.size ??
    (typeof localTextSize === "number"
      ? localTextSize
      : localTextSize === "large"
        ? 115
        : 100);
  const setTextSize = viewSettings?.onSize ?? setLocalTextSize;
  // The typed quote editor below the list: an existing source, or an offline
  // type the window does not offer.
  const [typedQuotes, setTypedQuotes] = useState(false);
  const [pendingWhy, setPendingWhy] = useState(() =>
    scopePendingReasons(undefined, request, projectId),
  );
  function rememberWhy(id: string, note: PendingSourceReason) {
    setPendingWhy((current) =>
      rememberPendingReason(current, request, projectId, id, note),
    );
  }
  useLayoutEffect(() => {
    setTypedQuotes(false);
    setPendingWhy((current) =>
      scopePendingReasons(current, request, projectId),
    );
  }, [request, projectId]);
  const [reuseDrafts, setReuseDrafts] = useState<ReuseDrafts>({});
  const [localAudio, setLocalAudio] = useState<{
    sourceId: string;
    file: File;
  }>();
  const [captureCrop, setCaptureCrop] = useState<CaptureCropSession>();
  const chooseCaptureCrop = useCallback(
    (target?: CaptureCropTarget) => {
      setCaptureCrop((previous) =>
        chooseCaptureCropSession(previous, request, target),
      );
    },
    [request],
  );
  // A retained callback or editor must not regain authority after navigation,
  // even if the next source has the same ID.
  const manualScope = useMemo(
    () => ({ request, projectId, sourceId, tab, canWrite }),
    [request, projectId, sourceId, tab, canWrite],
  );
  const [manualState, setManualState] = useState<{
    scope: typeof manualScope;
    intent: ManualQuoteIntent;
  }>();
  const manualQuote =
    manualState?.scope === manualScope ? manualState.intent : undefined;
  const setManualQuote = (intent?: ManualQuoteIntent) =>
    setManualState(intent ? { scope: manualScope, intent } : undefined);
  // r14's Type a quote panel on an offline source (RS-DF-16).
  const [typeQuote, setTypeQuote] = useState<{
    request: ResearchRequest;
    projectId: string;
    sourceId: string;
    receipt: string;
  }>();
  const [recentQuote, setRecentQuote] = useState<Quote>();
  const [offlineReceipt, setOfflineReceipt] = useState<{
    item: Quote;
    request: ResearchRequest;
  }>();
  const [updatedSource, setUpdatedSource] = useState<LibrarySource>();
  const [sourceRetry, setSourceRetry] = useState(0);
  const [detailsRetry, setDetailsRetry] = useState(0);
  const [playback, setPlayback] = useState<
    ScopedYouTubePlayback & { revoked?: boolean }
  >();
  const [detailsRefusal, setDetailsRefusal] = useState<{
    request: ResearchRequest;
    projectId: string;
    sourceId: string;
    message: string;
  }>();
  const playbackIdentity = scopedPlayback(
    playback,
    request,
    projectId,
    sourceId,
    tab === "sources" && Boolean(authorization),
  );
  const refusedDetails =
    detailsRefusal?.request === request &&
    detailsRefusal.projectId === projectId &&
    detailsRefusal.sourceId === sourceId &&
    tab === "sources"
      ? detailsRefusal.message
      : undefined;
  useLayoutEffect(() => {
    if (!playbackIdentity) setPlayback(undefined);
    if (!refusedDetails) setDetailsRefusal(undefined);
  }, [playbackIdentity, refusedDetails]);
  // A just-added video's identity waits here until its row is opened (#1176).
  const justAdded = useRef<ScopedYouTubePlayback>(undefined);
  function openJustAdded(id: string) {
    const seed = justAdded.current;
    if (seed?.request !== request || seed.identity.sourceId !== id)
      return false;
    justAdded.current = undefined;
    setPlayback(seed);
    return true;
  }
  const revokePlayback = useCallback(() => {
    setPlayback((current) =>
      current &&
      !current.revoked &&
      scopedPlayback(current, request, projectId, sourceId, true)
        ? { ...current, revoked: true }
        : current,
    );
  }, [request, projectId, sourceId]);
  const refuseDetails = useCallback(
    (message: string) => {
      if (!sourceId) return;
      revokePlayback();
      setDetailsRefusal({ request, projectId, sourceId, message });
    },
    [request, projectId, sourceId, revokePlayback],
  );
  // A Page opened from Library shows its picture first (#808). The choice ends
  // when that source closes, so opening it from Sources starts on its text.
  const [openOnPicture, setOpenOnPicture] = useState<string>();
  useEffect(() => {
    setOpenOnPicture((id) => (id === sourceId ? id : undefined));
  }, [sourceId]);
  const focusSource = useRef("");
  const focusAddPending = useRef(false);
  const sourceHeading = useRef<HTMLHeadingElement>(null);
  // The lifted "+ Add source" button (RS-DF-11) has no ref; find it by its
  // design field, as the design's own focus() does.
  const focusAdd = () =>
    document.querySelector<HTMLElement>('[data-f="addsrc"]')?.focus();
  const bump = useCallback(() => setRefresh((value) => value + 1), []);
  const activeOfflineReceipt =
    tab === "sources" &&
    offlineReceipt?.request === request &&
    offlineReceipt.item.projectId === projectId &&
    offlineReceipt.item.sourceId === sourceId
      ? offlineReceipt.item
      : undefined;
  // A receipt waits on the list until its source is opened.
  useEffect(() => {
    if (sourceId && !activeOfflineReceipt) setOfflineReceipt(undefined);
  }, [activeOfflineReceipt, projectId, request, sourceId, tab]);
  useEffect(() => {
    setManualState(undefined);
  }, [manualScope]);
  const typeQuoteOpen =
    canWrite &&
    tab === "sources" &&
    typeQuote?.request === request &&
    typeQuote.projectId === projectId &&
    typeQuote.sourceId === sourceId;
  useEffect(() => {
    if (!typeQuoteOpen) setTypeQuote(undefined);
  }, [typeQuoteOpen]);
  const retireOfflineReceipt = useCallback((item: Quote) => {
    setOfflineReceipt((current) =>
      current?.item === item ? undefined : current,
    );
  }, []);
  // Try again in the header asks every open read again and keeps the screen.
  const lastReadAgain = useRef(readAgain);
  useEffect(() => {
    if (lastReadAgain.current === readAgain) return;
    lastReadAgain.current = readAgain;
    bump();
  }, [readAgain, bump]);
  useProjectCounts({
    request,
    projectId,
    enabled: Boolean(onCounts),
    refresh,
    onCounts,
    onSync,
  });
  const [selectedSourceReceipt, setSelectedSourceReceipt] = useState<{
    source: LibrarySource;
    request: ResearchRequest;
    canWrite: boolean;
  }>();
  const selectedReceipt =
    tab === "sources" &&
    selectedSourceReceipt?.request === request &&
    selectedSourceReceipt.canWrite === canWrite &&
    selectedSourceReceipt.source.projectId === projectId &&
    selectedSourceReceipt.source.id === sourceId
      ? selectedSourceReceipt.source
      : undefined;
  useLayoutEffect(() => {
    if (!selectedReceipt) setSelectedSourceReceipt(undefined);
  }, [selectedReceipt, sourceId, tab, request, canWrite]);
  const offlineTarget = useMemo(
    () =>
      !browserSession &&
      desktopBridge() &&
      authorization &&
      userId &&
      tab === "sources"
        ? offlineVideoTarget(projectId, sourceId, selectedReceipt, sourceTarget)
        : undefined,
    [
      browserSession,
      authorization,
      userId,
      tab,
      projectId,
      sourceId,
      selectedReceipt,
      sourceTarget,
    ],
  );
  // A language change or details retry creates a new reader, not a fresh
  // admission receipt. Keep a refusal bound to the current selection.
  const offlineEligibility = useMemo(
    () => ({ target: offlineTarget }),
    [projectId, request, sourceId, offlineTarget, canWrite],
  );
  const loadSource = useMemo(
    () =>
      sourceId
        ? createScopedSourceReader(
            request,
            projectId,
            sourceId,
            offlineTarget,
            desktopPreferredLanguage ?? "en",
            (source) => verifyPlaybackSource(source, playbackIdentity),
            Boolean(playbackIdentity),
            offlineEligibility,
          )
        : async () => undefined,
    [
      projectId,
      request,
      sourceId,
      offlineTarget,
      offlineEligibility,
      desktopPreferredLanguage,
      canWrite,
      playbackIdentity,
      detailsRetry,
    ],
  );
  const sourceState = useResearchRead<SourceRead | undefined>(
    loadSource,
    tab === "sources" && Boolean(sourceId && authorization) && !refusedDetails,
    sourceRetry + refresh,
    true,
    "opening",
  );
  const offlineCache =
    !refusedDetails &&
    !sourceState.error &&
    !sourceState.refused &&
    sourceState.data?.kind === "offline"
      ? sourceState.data.cache
      : undefined;
  useLayoutEffect(() => {
    if (sourceState.refused) revokePlayback();
  }, [sourceState.refused, revokePlayback]);
  const earlyPlayback =
    sourceTarget || offlineCache
      ? undefined
      : eligibleEarlyPlayback(
          playbackIdentity,
          playback?.revoked,
          sourceState.refused,
          refusedDetails,
        );
  const loadedSource =
    !refusedDetails && sourceState.data?.kind === "online"
      ? sourceState.data.source
      : undefined;
  const currentSource =
    loadedSource &&
    updatedSource?.projectId === loadedSource.projectId &&
    updatedSource?.id === loadedSource.id &&
    updatedSource.version > loadedSource.version
      ? updatedSource
      : loadedSource;
  const handledSourceTarget = useRef<string | undefined>(undefined);
  const targetMismatch = Boolean(
    sourceTarget &&
    currentSource &&
    !matchesRebuiltTarget(sourceTarget, currentSource, projectId),
  );
  const source = targetMismatch ? undefined : currentSource;
  const keywordTarget: RetainedKeywordTarget | undefined =
    retainedTarget &&
    source &&
    matchesRetainedKeywordTarget(retainedTarget, source)
      ? retainedTarget
      : undefined;
  const draftRegistry = useContext(ProjectDraftContext);
  const editorKey = source && `source-editor:${source.id}`;
  const [editorRecoveryError, setEditorRecoveryError] = useState<string>();
  const [editorRecoveryRetry, setEditorRecoveryRetry] = useState(0);
  type EditorIntent = {
    kind: "typed" | "manual";
    quote?: { id: string; version: number };
    personOnly?: boolean;
  };
  // Restore an editor only once its source and, for an existing quote, the
  // item have been freshly read in this generation.
  useEffect(() => {
    if (
      !draftRegistry ||
      !editorKey ||
      !source ||
      !canWrite ||
      sourceState.refused ||
      tab !== "sources" ||
      manualQuote ||
      typeQuote
    )
      return;
    const intent = draftRegistry.peek<EditorIntent>(editorKey)?.value;
    if (!intent) return;
    const controller = new AbortController();
    const recoveryCurrent = () =>
      !controller.signal.aborted &&
      !!currentManualSource(source.id) &&
      !liveManual.current?.intent;
    const restore = async () => {
      if (!recoveryCurrent()) return;
      setEditorRecoveryError(undefined);
      let quote: Quote | undefined;
      if (intent.quote) {
        try {
          const item = await readResearch(
            request,
            `${projectPath(projectId)}/items/${encodeURIComponent(intent.quote.id)}`,
            LibraryItemSchema,
            { signal: controller.signal, cache: "no-store" },
          );
          if (!recoveryCurrent()) return;
          if (
            item.kind !== "quote" ||
            item.projectId !== projectId ||
            item.sourceId !== source.id ||
            item.id !== intent.quote.id
          ) {
            draftRegistry.consume(editorKey);
            return;
          }
          // The editor compares its saved baseline with this fresh version
          // and requires conflict review before it will allow a write.
          quote = item;
        } catch (error) {
          if (!recoveryCurrent()) return;
          if (
            error instanceof ResearchRequestError &&
            [403, 404].includes(error.status)
          )
            draftRegistry.consume(editorKey);
          else setEditorRecoveryError(editorKey);
          return;
        }
      }
      if (!recoveryCurrent()) return;
      draftRegistry.consume(editorKey);
      if (intent.kind === "typed" && source.kind === "offline")
        setTypeQuote({ request, projectId, sourceId: source.id, receipt: "" });
      else if (intent.kind === "manual") {
        if (intent.personOnly) {
          if (
            quote &&
            source.kind === "web_page" &&
            canEditLibraryQuote(canWrite, quote, source)
          )
            setManualState({
              scope: manualScope,
              intent: { sourceId: source.id, quote, personOnly: true },
            });
        } else {
          setManualState({
            scope: manualScope,
            intent: { sourceId: source.id, ...(quote ? { quote } : {}) },
          });
        }
      }
    };
    void restore();
    return () => controller.abort();
  }, [
    draftRegistry,
    editorKey,
    editorRecoveryRetry,
    source,
    canWrite,
    manualQuote,
    typeQuote,
    request,
    projectId,
    isCurrent,
    manualScope,
    sourceState.refused,
    tab,
  ]);
  useLayoutEffect(() => {
    if (
      !draftRegistry ||
      !editorKey ||
      !source ||
      !canWrite ||
      sourceState.refused
    )
      return;
    if (typeQuoteOpen && typeQuote?.sourceId === source.id)
      return draftRegistry.bind(editorKey, { kind: "typed" });
    if (manualQuote?.sourceId === source.id)
      return draftRegistry.bind(editorKey, {
        kind: "manual",
        ...(manualQuote.personOnly ? { personOnly: true } : {}),
        ...(manualQuote.quote
          ? {
              quote: {
                id: manualQuote.quote.id,
                version: manualQuote.quote.version,
              },
            }
          : {}),
      });
  }, [
    draftRegistry,
    editorKey,
    source,
    canWrite,
    manualQuote,
    typeQuoteOpen,
    typeQuote,
    sourceState.refused,
  ]);
  const video = source?.kind === "youtube" ? source : undefined;
  useHelpScreen(
    tab === "sources"
      ? offlineCache
        ? "video"
        : source && sourceHelpScreen(source)
      : undefined,
    1,
  );
  const videoSourceId = video?.id ?? earlyPlayback?.sourceId;
  const videoProviderId =
    video?.sourceIdentity?.provider === "youtube"
      ? video.sourceIdentity.providerMediaId
      : (video?.providerMediaId ?? earlyPlayback?.videoId);
  useEffect(() => {
    if (
      sourceState.refused ||
      refusedDetails ||
      targetMismatch ||
      offlineCache
    ) {
      if (sourceTarget) handledSourceTarget.current = sourceTarget.intentId;
      captureRecovery?.discard();
      setManualState(undefined);
      if (offlineCache) {
        setCaptureCrop(undefined);
      }
    } else if (source && !video) captureRecovery?.discard();
  }, [
    sourceState.refused,
    offlineCache,
    refusedDetails,
    targetMismatch,
    sourceTarget,
    source,
    video,
    captureRecovery,
  ]);
  // Sources shown in Capture Frame r13: videos, and web pages (RS-DF-15).
  const framed = video ?? (source?.kind === "web_page" ? source : undefined);
  const [, setVideoDetails] = useState<YouTubeSourceDetails>();
  const railRecords = useVideoRailRecords(
    request,
    projectId,
    video?.id,
    refresh,
  );
  // Opened from the list, the row already names the video, and a saved clip
  // names its own: read the transcript while the source itself is read, not
  // after (#777). The server authorizes both reads, and nothing shows until the
  // source has answered.
  const savedClip = sourceTarget?.kind === "clip" ? sourceTarget : undefined;
  const listedVideo =
    (sourceTarget ? savedClip : selectedReceipt) &&
    !sourceState.loaded &&
    !sourceState.error &&
    !refusedDetails
      ? offlineVideoTarget(projectId, sourceId, selectedReceipt, savedClip)
      : undefined;
  const transcriptSourceId = videoSourceId ?? listedVideo?.catalogVideoId;
  const transcript = useVideoTranscript(
    request,
    projectId,
    tab === "sources" && transcriptSourceId === sourceId
      ? (videoProviderId ?? listedVideo?.providerMediaId)
      : undefined,
    refresh,
    transcriptSourceId,
  );
  const reviewLoad = useMemo(
    () => targetTranscriptLoad(transcript.load, sourceTarget),
    [transcript.load, sourceTarget],
  );
  const captureLoad = evidenceOnly(reviewLoad);
  const translation = useTranslationOffer({
    request,
    projectId,
    providerMediaId: videoProviderId,
    foreign:
      !!videoProviderId &&
      transcript.load.state === "ready" &&
      !!transcript.load.foreign,
    canWrite,
    onReady: bump,
  });
  const targetTrackVerified = Boolean(
    sourceTarget &&
    transcript.evidenceLoad.state === "ready" &&
    transcript.evidenceLoad.published &&
    targetReviewTrack(transcript.evidenceLoad.published, sourceTarget),
  );
  const alternateReviewTrack =
    reviewLoad.state === "ready" &&
    transcript.load.state === "ready" &&
    (reviewLoad.transcript.track.id !== transcript.load.transcript.track.id ||
      reviewLoad.transcript.track.version !==
        transcript.load.transcript.track.version ||
      reviewLoad.transcript.track.contentSha256 !==
        transcript.load.transcript.track.contentSha256);

  useEffect(() => {
    if (tab !== "sources") return;
    if (sourceId) {
      focusSource.current = sourceId;
      sourceHeading.current?.focus();
    } else if (focusSource.current) {
      const selector = `[data-srow="${focusSource.current}"] [data-f="stitle"]`;
      focusSource.current = "";
      const title = document.querySelector<HTMLButtonElement>(selector);
      if (title) {
        title.focus();
        return;
      }
      // The list clears while a source is open and reloads on return. Focus
      // the row when it reappears, unless the user has moved focus meanwhile.
      const observer = new MutationObserver(() => {
        const row = document.querySelector<HTMLButtonElement>(selector);
        if (!row) return;
        observer.disconnect();
        window.clearTimeout(timer);
        if (document.activeElement === document.body) row.focus();
      });
      const timer = window.setTimeout(() => {
        observer.disconnect();
        if (document.activeElement === document.body) focusAdd();
      }, 3_000);
      observer.observe(document.body, { childList: true, subtree: true });
      return () => {
        observer.disconnect();
        window.clearTimeout(timer);
      };
    }
  }, [sourceId, tab]);

  // A video's or PDF's head replaces the loading heading, and focus would go
  // with it: put it back on that source's own (visually hidden) heading.
  const headId = framed?.id ?? (source?.kind === "pdf" ? source.id : undefined);
  useEffect(() => {
    if (headId && document.activeElement === document.body)
      sourceHeading.current?.focus();
  }, [headId]);

  // The quote editor closes back to the button that opened it (#914).
  const manualQuoteOpener = useRef<Element | null>(null);
  useLayoutEffect(() => {
    manualQuoteOpener.current = null;
  }, [manualScope]);
  const liveManual = useRef<
    | {
        scope: typeof manualScope;
        source: LibrarySource | undefined;
        intent: ManualQuoteIntent | undefined;
        refused: boolean;
      }
    | undefined
  >(undefined);
  useLayoutEffect(() => {
    liveManual.current = {
      scope: manualScope,
      source,
      intent: manualQuote,
      refused: Boolean(sourceState.refused || refusedDetails),
    };
    return () => {
      liveManual.current = undefined;
    };
  });
  function currentManualSource(id: string) {
    const live = liveManual.current;
    return live?.scope === manualScope &&
      !live.refused &&
      canWrite &&
      tab === "sources" &&
      sourceId === id &&
      live.source?.id === id &&
      live.source.projectId === projectId &&
      (!isCurrent || isCurrent())
      ? live.source
      : undefined;
  }
  const isManualPersonCurrent = useCallback(() => {
    const live = liveManual.current;
    return (
      live?.scope === manualScope &&
      !live.refused &&
      live.intent === manualQuote &&
      manualQuote?.personOnly === true &&
      canEditLibraryQuote(
        manualScope.canWrite,
        manualQuote.quote,
        live.source,
      ) &&
      (!isCurrent || isCurrent())
    );
  }, [manualScope, manualQuote, isCurrent]);
  function openManualQuote(value: ManualQuoteIntent) {
    const current = currentManualSource(value.sourceId);
    if (
      !current ||
      (value.quote && !canEditLibraryQuote(canWrite, value.quote, current)) ||
      (value.personOnly && current.kind !== "web_page")
    )
      return;
    if (manualQuote) {
      if (
        manualQuote.quote?.id === value.quote?.id &&
        Boolean(manualQuote.personOnly) === Boolean(value.personOnly)
      )
        return;
      draftRegistry?.retainForNavigation("typed-quote:");
    }
    manualQuoteOpener.current = document.activeElement;
    setManualQuote(value);
  }
  function closeManualQuote() {
    if (
      !manualQuote ||
      liveManual.current?.intent !== manualQuote ||
      !currentManualSource(manualQuote.sourceId)
    )
      return;
    const opener = manualQuoteOpener.current;
    manualQuoteOpener.current = null;
    setManualQuote(undefined);
    queueMicrotask(() => {
      if (
        currentManualSource(manualQuote.sourceId) &&
        opener instanceof HTMLElement &&
        opener.isConnected
      )
        opener.focus();
    });
  }
  function closeTypedQuotes() {
    setTypedQuotes(false);
    focusAddPending.current = true;
    bump();
  }

  const pilot = localFilesUnavailableInPilot();
  useEffect(() => {
    if (!canWrite || tab !== "sources" || sourceId) setTypedQuotes(false);
  }, [canWrite, tab, sourceId]);

  useEffect(() => {
    if (!focusAddPending.current || typedQuotes) return;
    focusAddPending.current = false;
    if (tab === "sources" && !sourceId) focusAdd();
  }, [typedQuotes, tab, sourceId, refresh]);

  useEffect(() => {
    if (typedQuotes)
      document
        .querySelector<HTMLElement>(
          ".research-project .typed-quotes-workspace:not([hidden]) #typed-source-search",
        )
        ?.focus();
  }, [typedQuotes]);

  function sourceChanged(updated: LibrarySource) {
    setUpdatedSource(updated);
    bump();
  }

  const sharedIntake = {
    authorization,
    browserSession,
    csrfToken,
    onAuthUnavailable: onUnavailable,
    isCurrent,
    projectId,
    projects: [project],
  };

  // Stills and the manual quote editor follow a source's own records; a web
  // page shows them below its Capture Frame body (RS-DF-15).
  const sourceRecords = (
    <>
      {canWrite && editorKey && editorRecoveryError === editorKey && (
        <p role="status">
          Unable to verify the previous quote editor.{" "}
          <button
            type="button"
            onClick={() => setEditorRecoveryRetry((value) => value + 1)}
          >
            Retry
          </button>{" "}
          <button
            type="button"
            onClick={() => {
              draftRegistry?.consume(editorKey);
              setEditorRecoveryError(undefined);
            }}
          >
            Discard editor draft
          </button>
        </p>
      )}
      {source &&
        ((source.kind === "image" && !registeredFile(source)) ||
          source.kind === "web_page") && (
          <StillsWorkspace
            {...sharedIntake}
            source={source}
            canWrite={canWrite}
            memberId={userId}
            {...(canWrite &&
            captureCrop?.request === request &&
            captureCrop.projectId === projectId &&
            captureCrop.sourceId === source.id
              ? {
                  ...(captureCrop.target
                    ? { initialCaptureTarget: captureCrop.target }
                    : {}),
                  captureSequence: captureCrop.sequence,
                  onCaptureFinished: () =>
                    setCaptureCrop((current) =>
                      finishCaptureCropSession(current, captureCrop),
                    ),
                }
              : {})}
            onSaved={bump}
          />
        )}
      {canWrite &&
        tab === "sources" &&
        !sourceState.refused &&
        source &&
        manualQuote?.sourceId === source.id && (
          <TypedQuotesWorkspace
            key={`manual-quote:${manualQuote.quote?.id ?? source.id}:${Boolean(manualQuote.personOnly)}`}
            {...sharedIntake}
            initialOpen
            initialSource={source}
            initialQuote={manualQuote.quote}
            personOnly={manualQuote.personOnly === true}
            isCurrent={
              manualQuote.personOnly ? isManualPersonCurrent : isCurrent
            }
            onSaved={(item, continueAdding) => {
              if (
                !currentManualSource(source.id) ||
                liveManual.current?.intent !== manualQuote
              )
                return;
              if (manualQuote.personOnly) {
                if (
                  item.id !== manualQuote.quote.id ||
                  item.projectId !== projectId ||
                  item.sourceId !== source.id
                )
                  return;
                bump();
                closeManualQuote();
                return;
              }
              bump();
              if (!continueAdding) {
                if (
                  item.projectId === projectId &&
                  item.sourceId === source.id
                ) {
                  if (source.kind === "offline")
                    setOfflineReceipt({ item, request });
                  else setRecentQuote(item);
                }
                setManualQuote(undefined);
              }
            }}
            onClose={closeManualQuote}
          />
        )}
    </>
  );

  const sourcesVisible = tab === "sources" && !sourceId;
  // Each screen puts this in a toolbar it already has: Sources beside Search
  // (#733), Library beside its filters, and an open source beside Comments,
  // whose text it sizes, or in its heading's row (#812).
  const textSizeControl = (
    <label className="research-text-size">
      Text size
      <select
        value={
          textSize === 100
            ? "standard"
            : textSize === 115
              ? "large"
              : String(textSize)
        }
        onChange={(event) =>
          setTextSize(
            event.target.value === "standard"
              ? 100
              : event.target.value === "large"
                ? 115
                : Number(event.target.value),
          )
        }
      >
        <option value="standard">Standard</option>
        <option value="large">Large</option>
        {textSize !== 100 && textSize !== 115 && (
          <option value={textSize}>{textSize}%</option>
        )}
      </select>
    </label>
  );

  return (
    <section
      className="research-project"
      style={
        {
          "--research-text-size": `${textSize / 100}rem`,
          "--research-text-scale": textSize / 100,
        } as CSSProperties
      }
    >
      <ResearchCatalog
        request={request}
        projectId={projectId}
        tab="sources"
        personalMarkers={personalMarkers}
        keywordSources={keywordSources}
        onClearKeywordSources={onClearKeywordSources}
        onEditKeywords={onEditKeywords}
        textSizeControl={sourcesVisible ? textSizeControl : undefined}
        canWrite={canWrite}
        viewer={viewer}
        userId={userId}
        canHide={canHide}
        refresh={refresh}
        active={sourcesVisible}
        visible={sourcesVisible}
        onOpenSource={(id, target) => {
          setSelectedSourceReceipt(undefined);
          setTypedQuotes(false);
          openJustAdded(id);
          onOpenSource(id, target);
        }}
        onOpenSourceReceipt={(receipt) => {
          // A video added a moment ago has no offline copy to fall back on,
          // and looking for one would drop its player.
          setSelectedSourceReceipt(
            openJustAdded(receipt.id)
              ? undefined
              : { source: receipt, request, canWrite },
          );
          setTypedQuotes(false);
          onOpenSource(receipt.id);
        }}
        renderAddDialog={(close) => (
          <AddSourceDialog
            onLoadCancel={() => close()}
            key={JSON.stringify([projectId, authorization, csrfToken, userId])}
            request={request}
            authorization={authorization}
            pendingPdfLinks={pendingPdfLinks}
            website={browserSession}
            {...(bulkPolicy ? { bulkPolicy } : {})}
            bulkDraft={bulkDraftRef.current}
            onBulkDraftChange={(text) => {
              bulkDraftRef.current = text;
              onBulkDraftChange?.(text);
            }}
            onBatchCreated={bump}
            projectId={projectId}
            canWrite={canWrite}
            pilot={pilot}
            canChooseFile={!pilot && !!stagedFilePicker(desktopBridge())}
            localImport={localImport}
            onClose={close}
            onChooseTypedSource={() => {
              if (!canWrite) return;
              close(false);
              focusAddPending.current = false;
              setTypedQuotes(true);
            }}
            // Adding never opens the source (#1176): the person stays on
            // the list, ready to add the next one.
            onAdded={({ id, note, reusedUrl, audioFile }) => {
              bump();
              if (note) rememberWhy(id, note);
              if (reusedUrl)
                setReuseDrafts((drafts) =>
                  addReuseDraft(drafts, projectId, id, reusedUrl),
                );
              if (audioFile) setLocalAudio({ sourceId: id, file: audioFile });
              close();
            }}
            onSaved={(id, item, another, note, identity) => {
              bump();
              if (!id) return;
              if (note) rememberWhy(id, note);
              // Lets the video play at once when its row is opened.
              if (
                identity &&
                identity.projectId === projectId &&
                identity.sourceId === id
              )
                justAdded.current = { request, identity };
              const saved =
                item?.projectId === projectId && item.sourceId === id
                  ? item
                  : undefined;
              // "Save and add another" asks to carry on in the source's panel.
              if (saved && another) {
                setTypeQuote({
                  request,
                  projectId,
                  sourceId: id,
                  receipt: addAnotherReceipt(saved),
                });
                close(false);
                onOpenSource(id);
                return;
              }
              // Shown when the source is opened.
              if (saved) setOfflineReceipt({ item: saved, request });
              close();
            }}
          />
        )}
      />
      {canWrite && tab === "sources" && !sourceId && typedQuotes && (
        <TypedQuotesWorkspace
          {...sharedIntake}
          initialOpen
          onAuthUnavailable={onUnavailable}
          onSaved={bump}
          onClose={closeTypedQuotes}
        />
      )}
      {tab === "library" && (
        <>
          <ResearchCatalog
            request={request}
            projectId={projectId}
            tab="library"
            projectName={project.name}
            onLibraryImported={bump}
            viewer={viewer}
            personalMarkers={personalMarkers}
            onOpenSources={onOpenSources}
            textSizeControl={textSizeControl}
            webClipExports={browserSession}
            desktopExportAuthorization={
              browserSession ? undefined : desktopExportAuthorization
            }
            libraryTarget={
              addressedTarget ??
              (libraryTarget?.request === request &&
              libraryTarget.item.projectId === projectId
                ? libraryTarget
                : undefined)
            }
            onLibraryTargetHandled={clearLibraryTarget}
            onOpenLibraryAddress={onOpenLibraryAddress}
            notificationTarget={notificationTarget}
            onNotificationHandled={onNotificationHandled}
            renderQuotePersonEditor={(quote, quoteSource, close) => (
              <TypedQuotesWorkspace
                {...sharedIntake}
                initialOpen
                personOnly
                initialSource={quoteSource}
                initialQuote={quote}
                onSaved={() => {
                  bump();
                  close();
                }}
                onClose={close}
              />
            )}
            active
            canWrite={canWrite}
            canHide={canHide}
            refresh={refresh}
            onOpenSource={(id, target) => {
              setOpenOnPicture(undefined);
              onOpenSource(id, target);
            }}
            onOpenPage={(id) => {
              setOpenOnPicture(id);
              onOpenSource(id);
            }}
            localAudio={localAudio}
            userId={userId}
          />
        </>
      )}
      {tab === "sources" && sourceId && (
        <section
          className={
            framed || earlyPlayback
              ? "research-source-workspace research-source-workspace--video"
              : source?.kind === "audio"
                ? "research-source-workspace research-source-workspace--audio"
                : "research-source-workspace"
          }
          aria-label="Source workspace"
        >
          {framed ? (
            <>
              {/* The design's head has no heading; this one keeps the
                  workspace's heading and focus target for assistive tech. */}
              <h2 ref={sourceHeading} tabIndex={-1} className="visually-hidden">
                {sourceTitle(framed)}
              </h2>
              {framed.kind !== "web_page" && (
                <FramedSourceHead
                  request={request}
                  projectId={projectId}
                  source={framed}
                  canWrite={canWrite}
                  pending={pendingReasonFor(
                    pendingWhy,
                    request,
                    projectId,
                    framed.id,
                  )}
                  onBack={onCloseSource}
                  onSaved={bump}
                  onResolved={() =>
                    setPendingWhy((current) =>
                      resolvePendingReason(
                        current,
                        request,
                        projectId,
                        framed.id,
                      ),
                    )
                  }
                />
              )}
            </>
          ) : source?.kind === "pdf" ? (
            <>
              <h2 ref={sourceHeading} tabIndex={-1} className="visually-hidden">
                {sourceTitle(source)}
              </h2>
              <FramedSourceHead
                key={source.id}
                request={request}
                projectId={projectId}
                source={source}
                canWrite={canWrite}
                pending={undefined}
                onBack={onCloseSource}
                onSaved={bump}
                onResolved={() => {}}
              />
            </>
          ) : source?.kind !== "audio" ? (
            <div className="section-heading research-source-heading">
              <button type="button" onClick={onCloseSource}>
                Back to Sources
              </button>
              <h2
                ref={sourceHeading}
                tabIndex={-1}
                className={
                  source?.kind === "web_page" &&
                  "extraction" in source.details &&
                  source.details.extraction?.status === "ready" &&
                  source.details.extraction.text
                    ? "research-web-page-heading"
                    : undefined
                }
              >
                {source
                  ? sourceTitle(source)
                  : offlineCache && selectedReceipt
                    ? sourceTitle(selectedReceipt)
                    : "Source workspace"}
              </h2>
              {source && (
                <span className="research-kind">
                  {sourceKinds[source.kind]}
                </span>
              )}
              {textSizeControl}
            </div>
          ) : null}
          {(sourceState.error || refusedDetails) && (
            <p role="alert">
              {refusedDetails ?? sourceState.error}{" "}
              <button
                type="button"
                onClick={() => {
                  if (refusedDetails) {
                    setDetailsRefusal(undefined);
                    setDetailsRetry((value) => value + 1);
                  } else setSourceRetry((value) => value + 1);
                }}
              >
                Try again
              </button>
            </p>
          )}
          {targetMismatch && (
            <p role="alert">
              This saved source target no longer matches the selected project
              and video. Reopen the item to try again.
            </p>
          )}
          {!source &&
            !offlineCache &&
            !sourceState.error &&
            !targetMismatch &&
            !refusedDetails && <p role="status">Opening source…</p>}
          {offlineCache && (
            <section aria-label="Verified offline transcript">
              <p role="status">
                Reviewing the exact verified cached transcript (read-only).
                Reconnect before creating project work or checking for a newer
                active version.
              </p>
              {offlineCache.preferredUnavailable && (
                <p role="status">
                  Preferred language unavailable in this cache; displaying
                  verified English.
                </p>
              )}
              <h3>
                Cached transcript ({offlineCache.transcript.track.language})
              </h3>
              <p>Cached version: {offlineCache.transcriptVersionId}</p>
              {offlineCache.transcript.segments.map((segment) => (
                <p key={segment.id}>{segment.text}</p>
              ))}
            </section>
          )}
          {source &&
            reuseDraftUrl(reuseDrafts, projectId, source.id) !== undefined && (
              <section aria-label="Reused page draft">
                <p role="status">
                  This page is already in the project. The shared source is
                  open; your submitted address was not applied.
                </p>
                <label>
                  Your submitted URL{" "}
                  <input
                    readOnly
                    value={reuseDraftUrl(reuseDrafts, projectId, source.id)}
                  />
                </label>
                <p>
                  Copy your address or apply it in Source details after
                  reviewing the saved citation.
                </p>
                <button
                  type="button"
                  onClick={() =>
                    setReuseDrafts((drafts) =>
                      dismissReuseDraft(drafts, projectId, source.id),
                    )
                  }
                >
                  Dismiss draft
                </button>
              </section>
            )}
          {source?.kind === "web_page" && (
            <WebPageWorkspace
              recoveryFocus={sourceHeading}
              key={source.id}
              request={request}
              source={source}
              startOnPicture={openOnPicture === source.id}
              keywordTarget={keywordTarget}
              userId={userId}
              canWrite={canWrite}
              refresh={refresh}
              onSourceChange={sourceChanged}
              pendingReason={pendingReasonFor(
                pendingWhy,
                request,
                projectId,
                source.id,
              )}
              onReasonResolved={() =>
                setPendingWhy((current) =>
                  resolvePendingReason(current, request, projectId, source.id),
                )
              }
              onBackToSources={onCloseSource}
              onLogged={bump}
              onCaptureCrop={chooseCaptureCrop}
              onViewInLibrary={(item) => {
                if (
                  tab !== "sources" ||
                  item.projectId !== projectId ||
                  item.sourceId !== source.id ||
                  item.kind !== "quote"
                )
                  return;
                setLibraryTarget({ request, item });
                onOpenLibrary();
              }}
              onManualQuote={(quote) => {
                if (
                  !canWrite ||
                  (quote &&
                    (quote.projectId !== projectId ||
                      quote.sourceId !== source.id))
                )
                  return;
                openManualQuote({
                  sourceId: source.id,
                  ...(quote ? { quote } : {}),
                });
              }}
              onEditQuotedPerson={(quote) =>
                openManualQuote({
                  sourceId: source.id,
                  quote,
                  personOnly: true,
                })
              }
              recentQuote={
                recentQuote?.projectId === projectId &&
                recentQuote.sourceId === source.id
                  ? recentQuote
                  : undefined
              }
              records={sourceRecords}
              comments={(onOpen) => (
                <div className="research-toolbar">
                  <SourceDiscussion
                    personalMarkers={personalMarkers}
                    key={JSON.stringify([projectId, source.id, userId])}
                    canWrite={canWrite}
                    request={request}
                    projectId={projectId}
                    sourceId={source.id}
                    refresh={refresh}
                    onChanged={bump}
                    onOpen={onOpen}
                  />
                  {textSizeControl}
                </div>
              )}
            />
          )}
          {needsRecheck && checked === false && (
            <p role="status">{staleKeywordNotice}</p>
          )}
          {videoSourceId && (
            <>
              <YouTubeSourceView
                key={videoSourceId}
                nested
                receipt={{ projectId, sourceId: videoSourceId }}
                playbackSeed={earlyPlayback?.videoId}
                expectedVideoId={playbackIdentity?.videoId ?? videoProviderId}
                // Only an admission seed needs parent-level revocation. An
                // independently loaded source row still owns its Comments;
                // the child fails closed on details refusal (no player or
                // transcript) without discarding that authorized row.
                {...(playbackIdentity ? { onRefused: refuseDetails } : {})}
                sourceTarget={sourceTarget}
                handledSourceTarget={handledSourceTarget}
                targetTranscriptState={
                  sourceTarget
                    ? transcript.evidenceLoad.state
                    : captureLoad.state
                }
                targetTrackVerified={targetTrackVerified}
                authorization={authorization}
                isCurrent={isCurrent}
                {...(csrfToken ? { csrfToken } : {})}
                {...(onUnavailable ? { onAuthUnavailable: onUnavailable } : {})}
                projectName={project.name}
                onClose={onCloseSource}
                onDetails={setVideoDetails}
                refresh={refresh}
                durationMs={
                  video && "durationMs" in video.details
                    ? video.details.durationMs
                    : undefined
                }
                rail={{
                  clips: railRecords.clips,
                  clipsError: railRecords.clipsError,
                  userId,
                  memberName: railRecords.memberName,
                }}
                captureTranscript={
                  video && captureLoad.state === "ready"
                    ? captureLoad.transcript
                    : undefined
                }
                captureTextLoad={
                  video && reviewLoad.state === "ready" ? reviewLoad : undefined
                }
                capturePublication={
                  video && transcript.load.state === "ready"
                    ? transcript.load.published
                    : undefined
                }
                desktopPreferredEvidence={
                  browserSession || !video
                    ? undefined
                    : desktopPreferredEvidencePolicy(
                        transcript.evidenceLoad,
                        desktopPreferredLanguage ?? "en",
                        transcript.load.state === "ready" &&
                          transcript.load.foreign
                          ? transcript.load.transcript.track.language
                          : "sourceLanguage" in video.details
                            ? video.details.sourceLanguage
                            : undefined,
                      )
                }
                onViewInLibrary={(item) => {
                  if (
                    tab !== "sources" ||
                    item.projectId !== projectId ||
                    item.sourceId !== videoSourceId
                  )
                    return;
                  setLibraryTarget({ request, item });
                  onOpenLibrary();
                }}
                captureScope={JSON.stringify([userId, canWrite])}
                captureRecovery={captureRecovery}
                captureLog={
                  video
                    ? {
                        request,
                        canWrite: canWrite && !alternateReviewTrack,
                        userId,
                        providerMediaId: videoProviderId,
                        actor: railRecords.members?.find(
                          ({ user }) => user.id === userId,
                        )?.user,
                        onSaved: bump,
                        onPublicationStale: () => {
                          transcript.distrust();
                          bump();
                        },
                      }
                    : undefined
                }
                transcript={(playback) => (
                  <VideoTranscript
                    load={reviewLoad}
                    translation={translation}
                    keywordTarget={playback.keywordTarget}
                    momentCueRef={playback.momentCueRef}
                    keywords={transcript.keywords}
                    clips={railRecords.clips}
                    userId={userId}
                    ph={playback.ph}
                    playing={playback.playing}
                    sought={playback.sought}
                    onSeek={playback.seek}
                    capture={playback.capture}
                  />
                )}
                toolbar={
                  video ? (
                    <div className="research-toolbar">
                      {alternateReviewTrack && (
                        <p role="status">
                          Reviewing another transcript track. Reopen the source
                          normally to log using the preferred transcript.
                        </p>
                      )}
                      <SourceDiscussion
                        personalMarkers={personalMarkers}
                        key={JSON.stringify([projectId, video.id, userId])}
                        canWrite={canWrite}
                        request={request}
                        projectId={projectId}
                        sourceId={video.id}
                        refresh={refresh}
                        onChanged={bump}
                      />
                      {textSizeControl}
                    </div>
                  ) : undefined
                }
              />
            </>
          )}
          {source?.kind === "audio" && (
            <Suspense fallback={<VeraLoading>Loading sound…</VeraLoading>}>
              <AudioWorkspace
                key={source.id}
                onBack={onCloseSource}
                headingRef={sourceHeading}
                onHide={
                  canHide
                    ? async (signal) => {
                        await setSourceHidden(request, source, true, signal);
                        bump();
                        onCloseSource();
                      }
                    : undefined
                }
                openSelection={audioTarget}
                keywordTarget={keywordTarget}
                transcriptController={audioTranscripts}
                request={request}
                source={source}
                canWrite={canWrite}
                userId={userId}
                refreshFromProject={refresh}
                file={
                  localAudio?.sourceId === source.id
                    ? localAudio.file
                    : undefined
                }
                onRelinked={(file) =>
                  setLocalAudio({ sourceId: source.id, file })
                }
                onLogged={bump}
              />
            </Suspense>
          )}
          {source &&
            (source.kind === "image" || source.kind === "local_video") &&
            registeredFile(source) && (
              <LocalFilesWorkspace
                key={source.id}
                source={source}
                openClip={localClip}
                keywordTarget={keywordTarget}
                request={request}
                canWrite={canWrite}
                userId={userId}
                refreshFromProject={refresh}
                onLogged={bump}
              />
            )}
          {source?.kind === "pdf" && (
            <Suspense fallback={<VeraLoading>Loading PDF…</VeraLoading>}>
              <PdfWorkspace
                key={JSON.stringify([projectId, source.id, userId, canWrite])}
                request={request}
                source={source}
                canWrite={canWrite}
                refresh={refresh}
                keywordTarget={keywordTarget}
                openTarget={pdfTarget}
                recentQuote={
                  recentQuote?.projectId === projectId &&
                  recentQuote.sourceId === source.id
                    ? recentQuote
                    : undefined
                }
                onLogged={bump}
                onRemoved={() => {
                  bump();
                  onCloseSource();
                }}
                onEdit={(quote) =>
                  openManualQuote({ sourceId: source.id, quote })
                }
                onLibrary={(item) => {
                  if (
                    tab !== "sources" ||
                    item.projectId !== projectId ||
                    item.sourceId !== source.id ||
                    (item.kind !== "quote" && item.kind !== "still")
                  )
                    return;
                  setLibraryTarget({ request, item });
                  onOpenLibrary();
                }}
              />
            </Suspense>
          )}
          {source?.kind === "offline" && (
            <OfflineSourceWorkspace
              key={JSON.stringify([
                projectId,
                source.id,
                authorization,
                csrfToken,
              ])}
              request={request}
              source={source}
              refresh={refresh}
              canWrite={canWrite}
              currentUserId={userId}
              receipt={activeOfflineReceipt}
              onReceiptRead={retireOfflineReceipt}
              onSourceChange={sourceChanged}
              onLibrary={(item) => {
                if (
                  tab !== "sources" ||
                  item.projectId !== projectId ||
                  item.sourceId !== source.id ||
                  item.kind !== "quote"
                )
                  return;
                setLibraryTarget({ request, item });
                onOpenLibrary();
              }}
              onManualQuote={(quote) => {
                // A new quote uses r14's panel; editing keeps the versioned
                // quote editor.
                if (quote) {
                  if (typeQuoteOpen)
                    draftRegistry?.retainForNavigation("type-quote:");
                  setTypeQuote(undefined);
                  openManualQuote({ sourceId: source.id, quote });
                } else {
                  if (manualQuote)
                    draftRegistry?.retainForNavigation("typed-quote:");
                  setManualQuote(undefined);
                  setTypeQuote({
                    request,
                    projectId,
                    sourceId: source.id,
                    receipt: "",
                  });
                }
              }}
            />
          )}
          {source?.kind === "offline" &&
            typeQuoteOpen &&
            typeQuote.sourceId === source.id && (
              <TypeQuotePanel
                key={JSON.stringify([projectId, source.id, typeQuote.receipt])}
                request={request}
                source={source}
                canWrite={canWrite}
                currentUserId={userId}
                pictureAuth={auth}
                onPersisted={bump}
                receipt={typeQuote.receipt}
                onSaved={(item, more) => {
                  bump();
                  if (more) return;
                  setTypeQuote(undefined);
                  if (
                    item.projectId === projectId &&
                    item.sourceId === source.id
                  )
                    setOfflineReceipt({ item, request });
                }}
                onClose={() => {
                  setTypeQuote(undefined);
                  queueMicrotask(() =>
                    document
                      .querySelector<HTMLElement>('[data-f="type-quote"]')
                      ?.focus(),
                  );
                }}
              />
            )}
          {/* The picture first, its citation line after it (#805). */}
          {source?.kind !== "web_page" && sourceRecords}
          {source &&
            source.kind !== "offline" &&
            source.kind !== "web_page" &&
            source.kind !== "youtube" && (
              <div className="research-detail">
                <div>
                  <CitationEditor
                    key={source.id}
                    request={request}
                    source={source}
                    canWrite={canWrite}
                    onSourceChange={sourceChanged}
                  />
                  {source.kind !== "audio" && (
                    <p>Open Library to see logged items from this source.</p>
                  )}
                </div>
                {/* A PDF's own head has the approved layout, without this. It
                    shares the citation's row instead (#812). */}
                {source.kind === "pdf" && textSizeControl}
              </div>
            )}
        </section>
      )}
    </section>
  );
}

function FramedSourceHead({
  request,
  projectId,
  source,
  canWrite,
  pending,
  onBack,
  onSaved,
  onResolved,
}: {
  request: ResearchRequest;
  projectId: string;
  source: LibrarySource;
  canWrite: boolean;
  pending: PendingSourceReason | undefined;
  onBack(): void;
  onSaved(): void;
  onResolved(): void;
}) {
  const head = useSourceReason(
    request,
    projectId,
    source.id,
    canWrite,
    pending,
    onSaved,
    onResolved,
  );
  const pageCount =
    "pageCount" in source.details ? source.details.pageCount : undefined;
  return (
    <VideoSourceHead
      title={sourceTitle(source)}
      kindLine={
        source.kind === "youtube"
          ? undefined
          : pageCount
            ? `${sourceKinds[source.kind]} · ${pageCount.toLocaleString()} ${pageCount === 1 ? "page" : "pages"}`
            : sourceKinds[source.kind]
      }
      durationMs={
        "durationMs" in source.details ? source.details.durationMs : undefined
      }
      onBack={onBack}
      head={head}
    />
  );
}
