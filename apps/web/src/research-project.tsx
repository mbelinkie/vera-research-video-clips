import {
  ProjectDraftContext,
  useExpiryField,
} from "./project-expiry-drafts.tsx";
import type { ClipNotificationTarget } from "./notification-navigation.ts";
import {
  matchesRebuiltTarget,
  type RebuiltSourceTarget,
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
  type FormEvent,
} from "react";
import {
  CreateSourceRequestSchema,
  LibraryItemSchema,
  ImportWebPageRequestSchema,
  type LibrarySource,
  type LibraryItem,
  type Project,
  type YouTubeSourceDetails,
} from "@research-video/contracts";
import {
  createResearchSource,
  jsonWrite,
  projectPath,
  readResearch,
  researchRequest,
  verifySource,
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
  useResearchMutation,
  useResearchRead,
} from "./research-catalog.tsx";
import { SourceDiscussion } from "./source-discussion.tsx";
import { CitationEditor, WebPageWorkspace } from "./web-page-workspace.tsx";
import { OfflineSourceWorkspace } from "./offline-source-workspace.tsx";
import type { LibraryQuoteTarget } from "./library-quote-navigation.ts";
import { TypedQuotesWorkspace } from "./typed-quotes-workspace.tsx";
import { WebPageFailedHead } from "./web-page-body.tsx";
import { TypeQuotePanel } from "./type-quote-panel.tsx";
import { addAnotherReceipt } from "./lifted/type-quote-panel-values.ts";
import { PdfIntake } from "./pdf-intake.tsx";
import { AudioIntake, AudioWorkspace } from "./audio-workspace.tsx";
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
import { AddSourceDialog, type AddAction } from "./add-source-dialog.tsx";
import {
  attachSourceReason,
  useSourceReason,
  verifyAddedWebPage,
  type PendingSourceReason,
} from "./source-reason.ts";
import {
  scopePendingReasons,
  rememberPendingReason,
  pendingReasonFor,
  resolvePendingReason,
} from "./pending-source-reasons.ts";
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
import { wordTimingNotice } from "./word-timing-notice.tsx";
import { researchTabCounts } from "./research-tab-counts.ts";
import {
  useVideoTranscript,
  desktopPreferredEvidencePolicy,
  evidenceOnly,
  targetTranscriptLoad,
  targetReviewTrack,
} from "./video-transcript-records.ts";

// PDF.js and its fonts are large; load them only when a PDF source opens.
const PdfWorkspace = lazy(() =>
  import("./pdf-workspace.tsx").then(({ PdfWorkspace }) => ({
    default: PdfWorkspace,
  })),
);

type Quote = Extract<LibraryItem, { kind: "quote" }>;

export type ResearchTab = "sources" | "library";

export function ResearchProject({
  project,
  auth,
  browserSession,
  desktopPreferredLanguage,
  desktopExportAuthorization,
  localImport,
  canWrite,
  canHide = false,
  tab,
  sourceId,
  sourceTarget,
  notificationTarget,
  onNotificationHandled,
  onOpenSource,
  onCloseSource,
  onOpenLibrary,
  bulkPolicy,
  bulkDraft,
  onBulkDraftChange,
  captureRecovery,
  userId,
  onCounts,
}: {
  project: Project;
  auth: ResearchAuth;
  browserSession: boolean;
  desktopPreferredLanguage?: string | undefined;
  /** Legacy desktop caller; direct Link admission is now runtime-independent. */
  openSingleDesktopVideo?: boolean;
  desktopExportAuthorization?: string | undefined;
  localImport: boolean;
  canWrite: boolean;
  /** The Owner and Producers hide sources for everyone. */
  canHide?: boolean;
  tab: ResearchTab;
  sourceId: string | undefined;
  sourceTarget?: RebuiltSourceTarget | undefined;
  notificationTarget?: ClipNotificationTarget | undefined;
  onNotificationHandled?: (() => void) | undefined;
  onOpenSource(id: string, target?: RebuiltSourceTarget): void;
  onCloseSource(): void;
  onOpenLibrary(): void;
  bulkPolicy?: BulkIntakePolicy;
  bulkDraft?: string;
  onBulkDraftChange?(text: string): void;
  captureRecovery?: CaptureRecoveryBinding | undefined;
  /** The signed-in member, whom the Library calls "you". */
  userId?: string | undefined;
  /** Sources and Library counts for the header's row 2 (RS-DF-10). */
  onCounts?(counts: { sources: number; library: number }): void;
}) {
  const projectId = project.id;
  const { authorization, csrfToken, onUnavailable, isCurrent } = auth;
  const request = useMemo(
    () =>
      researchRequest({ authorization, csrfToken, onUnavailable, isCurrent }),
    [authorization, csrfToken, onUnavailable, isCurrent, userId],
  );
  const [refresh, setRefresh] = useState(0);
  const bulkDraftRef = useRef(bulkDraft ?? "");
  const [libraryTarget, setLibraryTarget] = useState<LibraryQuoteTarget>();
  const clearLibraryTarget = useCallback(() => setLibraryTarget(undefined), []);
  useEffect(() => {
    if (
      tab !== "library" ||
      libraryTarget?.request !== request ||
      libraryTarget.item.projectId !== project.id
    )
      clearLibraryTarget();
  }, [tab, request, project.id, libraryTarget, clearLibraryTarget]);
  const [textSize, setTextSize] = useExpiryField(
    "project:text-size",
    "standard",
  );
  const [intake, setIntake] = useExpiryField<
    | "pdf"
    | "web"
    | "image"
    | "file"
    | "image-file"
    | "quote"
    | "audio-url"
    | "audio-file"
    | undefined
  >("project:intake", undefined, canWrite);
  const [intakeUrl, setIntakeUrl] = useExpiryField(
    "project:intake-url",
    "",
    canWrite,
    "Source address",
  );
  const [intakeWhy, setIntakeWhy] = useExpiryField(
    "project:intake-why",
    "",
    canWrite,
    "Source reason",
  );
  const [pendingWhy, setPendingWhy] = useState(() =>
    scopePendingReasons(undefined, request, projectId),
  );
  function rememberWhy(id: string, note: PendingSourceReason) {
    setPendingWhy((current) =>
      rememberPendingReason(current, request, projectId, id, note),
    );
  }
  const intakeScope = useRef({ request, projectId });
  useLayoutEffect(() => {
    if (
      intakeScope.current.request !== request ||
      intakeScope.current.projectId !== projectId
    ) {
      setIntake(undefined);
      setIntakeUrl("");
      setIntakeWhy("");
      intakeScope.current = { request, projectId };
    }
    setPendingWhy((current) =>
      scopePendingReasons(current, request, projectId),
    );
  }, [request, projectId]);
  const [reuseDrafts, setReuseDrafts] = useState<ReuseDrafts>({});
  const [localAudio, setLocalAudio] = useState<{
    sourceId: string;
    file: File;
  }>();
  function audioOpened(id: string, file?: File) {
    if (file) setLocalAudio({ sourceId: id, file });
    closeIntake();
    onOpenSource(id);
  }
  const [captureCrop, setCaptureCrop] = useState<CaptureCropSession>();
  const chooseCaptureCrop = useCallback(
    (target?: CaptureCropTarget) => {
      setCaptureCrop((previous) =>
        chooseCaptureCropSession(previous, request, target),
      );
    },
    [request],
  );
  const [manualQuote, setManualQuote] = useState<{
    sourceId: string;
    quote?: Quote;
  }>();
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
  useEffect(() => {
    if (!activeOfflineReceipt) setOfflineReceipt(undefined);
  }, [activeOfflineReceipt, projectId, request, sourceId, tab]);
  useEffect(() => {
    setManualQuote(undefined);
  }, [projectId, request, sourceId, tab, canWrite]);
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
  const loadTabCounts = useCallback(
    (signal: AbortSignal) => researchTabCounts(request, projectId, signal),
    [projectId, request],
  );
  const tabCounts = useResearchRead(
    loadTabCounts,
    Boolean(onCounts),
    refresh,
    true,
  ).data;
  // Report each new read once; the callback may change on every render.
  const reportCounts = useRef(onCounts);
  reportCounts.current = onCounts;
  useEffect(() => {
    if (tabCounts) reportCounts.current?.(tabCounts);
  }, [tabCounts]);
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
  const draftRegistry = useContext(ProjectDraftContext);
  const editorKey = source && `source-editor:${source.id}:${source.version}`;
  const [editorRecoveryError, setEditorRecoveryError] = useState<string>();
  const [editorRecoveryRetry, setEditorRecoveryRetry] = useState(0);
  type EditorIntent = {
    kind: "typed" | "manual";
    quote?: { id: string; version: number };
  };
  // Restore an editor only once its source and, for an existing quote, the
  // exact item version have been freshly read in this generation.
  useEffect(() => {
    if (
      !draftRegistry ||
      !editorKey ||
      !source ||
      !canWrite ||
      manualQuote ||
      typeQuote
    )
      return;
    const intent = draftRegistry.peek<EditorIntent>(editorKey)?.value;
    if (!intent) return;
    const controller = new AbortController();
    const restore = async () => {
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
          if (
            item.kind !== "quote" ||
            item.projectId !== projectId ||
            item.sourceId !== source.id ||
            item.id !== intent.quote.id ||
            item.version !== intent.quote.version
          ) {
            draftRegistry.consume(editorKey);
            return;
          }
          quote = item;
        } catch (error) {
          if (controller.signal.aborted || (isCurrent && !isCurrent())) return;
          if (
            error instanceof ResearchRequestError &&
            [403, 404].includes(error.status)
          )
            draftRegistry.consume(editorKey);
          else setEditorRecoveryError(editorKey);
          return;
        }
      }
      if (controller.signal.aborted || (isCurrent && !isCurrent())) return;
      draftRegistry.consume(editorKey);
      if (intent.kind === "typed" && source.kind === "offline")
        setTypeQuote({ request, projectId, sourceId: source.id, receipt: "" });
      else if (intent.kind === "manual")
        setManualQuote({ sourceId: source.id, ...(quote ? { quote } : {}) });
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
  ]);
  useLayoutEffect(() => {
    if (!draftRegistry || !editorKey || !source || !canWrite) return;
    if (typeQuoteOpen && typeQuote?.sourceId === source.id)
      return draftRegistry.bind(editorKey, { kind: "typed" });
    if (manualQuote?.sourceId === source.id)
      return draftRegistry.bind(editorKey, {
        kind: "manual",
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
  ]);
  const video = source?.kind === "youtube" ? source : undefined;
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
      if (offlineCache) {
        setCaptureCrop(undefined);
        setManualQuote(undefined);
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
  const transcript = useVideoTranscript(
    request,
    projectId,
    tab === "sources" && videoSourceId === sourceId
      ? videoProviderId
      : undefined,
    refresh,
    videoSourceId,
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
    foreign: transcript.load.state === "ready" && !!transcript.load.foreign,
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
    if (
      video &&
      (transcript.load.state === "error" ||
        transcript.load.state === "terminal" ||
        transcript.load.state === "pending" ||
        transcript.load.state === "unavailable")
    )
      captureRecovery?.discard();
  }, [video, transcript.load.state, captureRecovery]);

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

  // A video's head replaces the loading heading, and focus would go with it:
  // put it back on the video's own (visually hidden) heading.
  const framedId = framed?.id;
  useEffect(() => {
    if (framedId && document.activeElement === document.body)
      sourceHeading.current?.focus();
  }, [framedId]);

  function closeIntake() {
    setIntake(undefined);
    setIntakeUrl("");
    setIntakeWhy("");
    focusAddPending.current = true;
    bump();
  }

  const pilot = localFilesUnavailableInPilot();
  useEffect(() => {
    if (!canWrite || tab !== "sources" || sourceId) {
      setIntake(undefined);
      setIntakeUrl("");
      setIntakeWhy("");
    }
  }, [canWrite, tab, sourceId]);

  useEffect(() => {
    if (!focusAddPending.current || intake) return;
    focusAddPending.current = false;
    if (tab === "sources" && !sourceId) focusAdd();
  }, [intake, tab, sourceId, refresh]);

  useEffect(() => {
    if (!intake || intake === "web") return;
    const target = document.querySelector<HTMLElement>(
      intake === "quote"
        ? ".research-project .typed-quotes-workspace:not([hidden]) #typed-source-search"
        : ".research-project .research-intake:not([hidden]) :is(input,button:not(:disabled))",
    );
    target?.focus();
  }, [intake]);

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

  function launchAdd(action: AddAction, url: string, why = "") {
    if (!canWrite) return;
    focusAddPending.current = false;
    setIntakeUrl(url);
    setIntakeWhy(why);
    if (action !== "youtube") setIntake(action);
  }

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
      {canWrite && source && manualQuote?.sourceId === source.id && (
        <TypedQuotesWorkspace
          key={`manual-quote:${manualQuote.quote?.id ?? source.id}`}
          {...sharedIntake}
          initialOpen
          initialSource={source}
          initialQuote={manualQuote.quote}
          onSaved={(item, continueAdding) => {
            bump();
            if (!continueAdding) {
              if (item.projectId === projectId && item.sourceId === source.id) {
                if (source.kind === "offline")
                  setOfflineReceipt({ item, request });
                else setRecentQuote(item);
              }
              setManualQuote(undefined);
            }
          }}
          onClose={() => setManualQuote(undefined)}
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
        value={textSize}
        onChange={(event) => setTextSize(event.target.value)}
      >
        <option value="standard">Standard</option>
        <option value="large">Large</option>
      </select>
    </label>
  );

  return (
    <section
      className="research-project"
      style={
        {
          "--research-text-size": textSize === "large" ? "1.15rem" : "1rem",
        } as CSSProperties
      }
    >
      <ResearchCatalog
        request={request}
        projectId={projectId}
        tab="sources"
        textSizeControl={sourcesVisible ? textSizeControl : undefined}
        canWrite={canWrite}
        userId={userId}
        canHide={canHide}
        refresh={refresh}
        active={sourcesVisible}
        visible={sourcesVisible}
        onOpenSource={(id) => {
          setSelectedSourceReceipt(undefined);
          setIntake(undefined);
          onOpenSource(id);
        }}
        onOpenSourceReceipt={(receipt) => {
          setSelectedSourceReceipt({ source: receipt, request, canWrite });
          setIntake(undefined);
          onOpenSource(receipt.id);
        }}
        renderAddDialog={(close) => (
          <AddSourceDialog
            key={JSON.stringify([projectId, authorization, csrfToken, userId])}
            request={request}
            authorization={authorization}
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
            onClose={close}
            onLaunch={(action, url, why) => {
              close(false);
              launchAdd(action, url, why);
            }}
            onSaved={(id, item, another, note, identity) => {
              bump();
              if (id) {
                if (note) rememberWhy(id, note);
                if (
                  identity &&
                  identity.projectId === projectId &&
                  identity.sourceId === id
                )
                  setPlayback({ request, identity });
                if (item?.projectId === projectId && item.sourceId === id) {
                  if (another)
                    setTypeQuote({
                      request,
                      projectId,
                      sourceId: id,
                      receipt: addAnotherReceipt(item),
                    });
                  else setOfflineReceipt({ item, request });
                }
                close(false);
                onOpenSource(id);
              }
            }}
          />
        )}
      />
      {canWrite && tab === "sources" && !sourceId && intake === "pdf" && (
        <PdfIntake
          request={request}
          projectId={projectId}
          initialUrl={intakeUrl}
          onCancel={closeIntake}
          onCreated={(id) => {
            closeIntake();
            onOpenSource(id);
          }}
        />
      )}
      {canWrite && tab === "sources" && !sourceId && intake === "web" && (
        <WebPageIntake
          key={JSON.stringify([projectId, authorization, csrfToken, userId])}
          request={request}
          projectId={projectId}
          localImport={localImport}
          initialUrl={intakeUrl}
          why={intakeWhy}
          onCancel={closeIntake}
          onCreated={(id, reusedUrl, note) => {
            if (note) rememberWhy(id, note);
            if (reusedUrl)
              setReuseDrafts((drafts) =>
                addReuseDraft(drafts, projectId, id, reusedUrl),
              );
            closeIntake();
            onOpenSource(id);
          }}
        />
      )}
      {canWrite && tab === "sources" && !sourceId && intake === "quote" && (
        <TypedQuotesWorkspace
          {...sharedIntake}
          initialOpen
          onAuthUnavailable={onUnavailable}
          onSaved={bump}
          onClose={closeIntake}
        />
      )}
      {canWrite && tab === "sources" && !sourceId && intake === "file" && (
        <div
          className="research-detail research-intake research-toolbar"
          aria-label="File type"
        >
          <p>
            {pilot
              ? "Registering originals by reference is unavailable in the pilot."
              : "Open Research desktop to register an original by reference."}
          </p>
          <button type="button" onClick={() => setIntake("image-file")}>
            Keep an image file copy
          </button>
          <button type="button" onClick={() => setIntake("audio-file")}>
            Share an audio file preview
          </button>
          <button type="button" onClick={closeIntake}>
            Cancel
          </button>
        </div>
      )}
      {canWrite &&
        tab === "sources" &&
        !sourceId &&
        (intake === "audio-url" || intake === "audio-file") && (
          <AudioIntake
            request={request}
            projectId={projectId}
            mode={intake === "audio-url" ? "url" : "file"}
            initialUrl={intake === "audio-url" ? intakeUrl : ""}
            onCreated={audioOpened}
            onCancel={closeIntake}
          />
        )}
      {canWrite &&
        tab === "sources" &&
        !sourceId &&
        (intake === "image" || intake === "image-file") && (
          <StillsWorkspace
            {...sharedIntake}
            canWrite={canWrite}
            memberId={userId}
            initialMode={intake === "image" ? "url" : "file"}
            initialUrl={intake === "image" ? intakeUrl : ""}
            onSaved={bump}
            onClose={closeIntake}
          />
        )}
      {tab === "library" && (
        <>
          <ResearchCatalog
            request={request}
            projectId={projectId}
            tab="library"
            textSizeControl={textSizeControl}
            desktopClipTargets={!browserSession}
            webClipExports={browserSession}
            desktopExportAuthorization={
              browserSession ? undefined : desktopExportAuthorization
            }
            libraryTarget={
              libraryTarget?.request === request &&
              libraryTarget.item.projectId === projectId
                ? libraryTarget
                : undefined
            }
            onLibraryTargetHandled={clearLibraryTarget}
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
            onOpenSource={onOpenSource}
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
            </>
          ) : (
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
          )}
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
                  Copy your address or apply it in Details after reviewing the
                  saved citation.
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
              key={source.id}
              request={request}
              source={source}
              userId={userId}
              canWrite={canWrite}
              refresh={refresh}
              onSourceChange={sourceChanged}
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
                setManualQuote({
                  sourceId: source.id,
                  ...(quote ? { quote } : {}),
                });
              }}
              recentQuote={
                recentQuote?.projectId === projectId &&
                recentQuote.sourceId === source.id
                  ? recentQuote
                  : undefined
              }
              records={sourceRecords}
              comments={
                <div className="research-toolbar">
                  <SourceDiscussion
                    key={JSON.stringify([projectId, source.id, userId])}
                    canWrite={canWrite}
                    request={request}
                    projectId={projectId}
                    sourceId={source.id}
                    refresh={refresh}
                    onChanged={bump}
                  />
                  {textSizeControl}
                </div>
              }
            />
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
                captureTiming={transcript.wordTiming?.state}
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
                    timing={
                      reviewLoad.state === "ready" && !alternateReviewTrack
                        ? wordTimingNotice(
                            transcript.wordTiming,
                            1_000 * (reviewLoad.text.VSENT.at(-1)?.e ?? 0),
                          )
                        : undefined
                    }
                    keywordTarget={playback.keywordTarget}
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
            <AudioWorkspace
              key={source.id}
              request={request}
              source={source}
              canWrite={canWrite}
              userId={userId}
              refreshFromProject={refresh}
              localSpeech={localImport}
              file={
                localAudio?.sourceId === source.id ? localAudio.file : undefined
              }
              onRelinked={(file) =>
                setLocalAudio({ sourceId: source.id, file })
              }
              onSourceChange={sourceChanged}
              onLogged={bump}
            />
          )}
          {source &&
            (source.kind === "image" || source.kind === "local_video") &&
            registeredFile(source) && (
              <LocalFilesWorkspace
                key={source.id}
                source={source}
                request={request}
                canWrite={canWrite}
                userId={userId}
                refreshFromProject={refresh}
                onLogged={bump}
              />
            )}
          {source?.kind === "pdf" && (
            <Suspense fallback={<p role="status">Loading PDF…</p>}>
              <PdfWorkspace
                key={JSON.stringify([projectId, source.id, userId, canWrite])}
                request={request}
                source={source}
                canWrite={canWrite}
                refresh={refresh}
                recentQuote={
                  recentQuote?.projectId === projectId &&
                  recentQuote.sourceId === source.id
                    ? recentQuote
                    : undefined
                }
                onLogged={bump}
                onEdit={(quote) =>
                  setManualQuote({ sourceId: source.id, quote })
                }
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
                  setTypeQuote(undefined);
                  setManualQuote({ sourceId: source.id, quote });
                } else {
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
          {source &&
            source.kind !== "offline" &&
            source.kind !== "web_page" &&
            source.kind !== "youtube" && (
              <div className="research-detail">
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
            )}
          {source?.kind !== "web_page" && sourceRecords}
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
  if (
    source.kind === "web_page" &&
    !(
      "extraction" in source.details &&
      source.details.extraction?.status === "ready"
    )
  )
    return (
      <WebPageFailedHead
        title={sourceTitle(source)}
        kind={sourceKinds[source.kind]}
        onBack={onBack}
        head={head}
      />
    );
  return (
    <VideoSourceHead
      title={sourceTitle(source)}
      kindLine={
        source.kind === "youtube" ? undefined : sourceKinds[source.kind]
      }
      durationMs={
        "durationMs" in source.details ? source.details.durationMs : undefined
      }
      onBack={onBack}
      head={head}
    />
  );
}

function WebPageIntake({
  request,
  projectId,
  localImport,
  initialUrl = "",
  why = "",
  onCancel,
  onCreated,
}: {
  request: ResearchRequest;
  projectId: string;
  localImport: boolean;
  initialUrl?: string;
  onCancel(): void;
  why?: string;
  onCreated(
    id: string,
    reusedUrl?: string,
    pendingWhy?: PendingSourceReason,
  ): void;
}) {
  const [url, setUrl] = useExpiryField(
    "intake:web:url",
    initialUrl,
    true,
    "Web page address",
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  const [intent, setIntent] = useExpiryField(
    "intake:web:intent",
    () => crypto.randomUUID(),
    true,
    undefined,
    true,
  );
  const key = useRef(intent);
  const write = useResearchMutation();
  useLayoutEffect(
    () => () => write.current?.abort(),
    [request, projectId, write],
  );
  useEffect(() => input.current?.focus(), []);
  async function save(event: FormEvent) {
    event.preventDefault();
    if (write.current) return;
    const body = ImportWebPageRequestSchema.safeParse({
      mode: "public_url",
      url: url.trim(),
      idempotencyKey: key.current,
    });
    if (
      !body.success ||
      body.data.mode !== "public_url" ||
      new URL(body.data.url).username ||
      new URL(body.data.url).password
    ) {
      setError(
        "Enter a public HTTP or HTTPS page address without credentials.",
      );
      return;
    }
    const controller = new AbortController();
    write.current = controller;
    setBusy(true);
    setError(undefined);
    try {
      const path = projectPath(projectId);
      const { source, reused } = localImport
        ? await createResearchSource(
            request,
            `${path}/web-page-sources`,
            { ...jsonWrite("POST", body.data), signal: controller.signal },
            "local",
          )
        : await createResearchSource(request, `${path}/sources`, {
            ...jsonWrite(
              "POST",
              CreateSourceRequestSchema.parse({
                kind: "web_page",
                idempotencyKey: key.current,
                bibliography: {
                  url: { value: body.data.url, state: "confirmed" },
                },
                details: {
                  submittedUrl: body.data.url,
                  extraction: { status: "failed", reason: "unavailable" },
                },
              }),
            ),
            signal: controller.signal,
          });
      verifySource(source, projectId);
      if (source.kind !== "web_page")
        throw new Error("The added source is not a web page.");
      if (why) verifyAddedWebPage(source, projectId, body.data.url);
      const note = await attachSourceReason(
        request,
        projectId,
        source.id,
        why,
        controller.signal,
      );
      if (!controller.signal.aborted)
        onCreated(source.id, reused ? body.data.url : undefined, note);
    } catch (caught) {
      if (!controller.signal.aborted)
        setError(researchError(caught, "The page could not be added."));
    } finally {
      write.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return (
    <form
      className="research-detail research-intake"
      onSubmit={(event) => void save(event)}
    >
      {why && (
        <label>
          Why this source? <textarea readOnly value={why} />
        </label>
      )}
      <label>
        Web page URL{" "}
        <input
          required
          type="url"
          ref={input}
          value={url}
          disabled={busy}
          readOnly={!!why}
          onChange={(event) => {
            if (why) return;
            setUrl(event.target.value);
            key.current = crypto.randomUUID();
            setIntent(key.current);
          }}
        />
      </label>
      {!localImport && (
        <p>
          To include clean text and page pictures, send the page from the Chrome
          extension.
        </p>
      )}
      <button type="submit" disabled={busy}>
        {busy ? "Adding…" : "Add web page"}
      </button>
      <button type="button" onClick={onCancel}>
        Cancel
      </button>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
