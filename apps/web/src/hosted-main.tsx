import { useYouTubeComments } from "./youtube-comment-card.tsx";
import { createAccountReadingClient } from "./account-reading-settings.ts";
import type { AccountReadingSource } from "./account-reading-panel.tsx";
import {
  FallbackAccountSettings,
  type DiscordSettingsSource,
} from "./discord-settings.tsx";
import { startDiscordLink } from "./browser-api.ts";
import { css } from "./lifted/lift-runtime.generated.tsx";
import {
  confirmsPendingSignOut,
  requestHostedSignOut,
} from "./hosted-sign-out.ts";
import {
  AccountScope,
  BrowserSessionSchema,
  sessionIdentity,
  signedOutScreen,
  signInValues,
  discordSignInAvailable,
  discordResultNotice,
  showDiscordChoice,
  hostedLoginUrl,
  type DiscordResultNotice,
  type AccountScreen,
  type AccountFailure,
  type UnavailableCheck,
  unavailableStatus,
} from "./account-state.ts";
import {
  membershipAdmission,
  admissionReadFailure,
  type AdmissionRead,
  sameAdmission,
  type MembershipAdmission,
} from "./membership-admission.ts";
import {
  recoveryDisposition,
  type RetainedProjectScope,
} from "./project-expiry-state.ts";
import { memberRequestError } from "./project-settings-command.ts";
import { canEditSourceCaptions } from "./project-source-captions-settings.ts";
import {
  DESCRIPTION_SAVE_DRAFT,
  SOURCE_ADD_OPEN_DRAFT,
  SOURCE_BULK_DRAFT,
  ProjectDraftContext,
  ProjectDraftRegistry,
  projectDraftLabels,
  useDraftWarning,
  type ProjectDraftSnapshot,
} from "./project-expiry-drafts.tsx";
import {
  ProjectExpiryNotice,
  retainProjectPresentation,
  type RetainedPresentation,
} from "./project-expiry-notice.tsx";
import {
  ProjectUnavailableStrip,
  retainOutagePresentation,
  type RetainedOutagePresentation,
} from "./project-unavailable-strip.tsx";
import { flushSync } from "react-dom";
import { HostedSignIn, DiscordAccountNotice } from "./hosted-sign-in.tsx";
import {
  AccountRegistrationPage,
  ChooseRegistrationPasswordPage,
  RegistrationWelcome,
  useAccountRegistrationCapability,
  useRegistrationFirstVisit,
} from "./account-registration.tsx";
import {
  AccountRegistrationNotice,
  AccountRequestsReview,
  useAccountRequests,
} from "./account-registration-review.tsx";
import { accountReviewInAddress } from "./account-registration-address.ts";
import { help } from "./help/help-state.ts";
import { takeDiscordResult } from "./discord-account-values.ts";
import {
  useHomeRosters,
  useHomeRead,
  type HomeReadState,
  projectAfterList,
  admittedProject,
  homeMemberAdmitted,
} from "./research-home-access.ts";
import {
  newProjectCheck,
  ProjectCreationError,
} from "./lifted/vera-new-project-values.ts";
import {
  homeOpeningMode,
  homeAuthoringGate,
  type HomeProject,
} from "./lifted/vera-home-values.ts";
import { FirstProjectPage, ProfileSetup } from "./research-account-pages.tsx";
import { keepReloadPlace, placeInTab, reloadedPlace } from "./reload-place.ts";
import {
  accessDenied,
  archivedIn,
  withArchived,
  takeHandedOver,
  useProjectWatch,
  type ProjectLeft,
} from "./project-closure.ts";
import { ProjectLeftNotice } from "./archived-projects.tsx";
import { reusedBatchSource } from "./transcription-action-batch.ts";
import {
  type PlannedDowntimeSource,
  PlannedDowntimeBanner,
} from "./planned-downtime.tsx";
import { useSourceBatchHandoff } from "./source-batch-handoff.ts";
import { useAuthoringFilesAhead } from "./authoring-files-ahead.ts";
import { ProjectLoading, ProjectLoadingBar } from "./project-loading.tsx";
import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ProjectSync } from "./project-sync.ts";
import { ResearchFrameHeader } from "./research-frame-header.tsx";
import {
  ResearchAccessCheckPage,
  ResearchNoAccessPage,
} from "./research-no-access-page.tsx";
import {
  administratorEntry,
  ownsProject,
  researchEntry,
  sameResearchEntry,
  type ResearchEntry,
  type ResearchEntryRead,
  linkedProjectAccess,
  admittedLibraryAddress,
  useProjectAccess,
  type ProjectAccessScope,
} from "./research-project-access.ts";
import ReactDOM from "react-dom/client";

import {
  ApiErrorSchema,
  ClipCandidateSchema,
  CreateClipCandidateRequestSchema,
  CreateClipExportRequestSchema,
  CreateExportOnlyRequestSchema,
  CreateProjectRequestSchema,
  RegisterUserRequestSchema,
  CreateTranscriptionBatchResponseSchema,
  ExportPresetSnapshotSchema,
  ExportSourceRightsSnapshotSchema,
  ExportRequestSchema,
  ProjectRoleSchema,
  OwnProjectMembershipSchema,
  ProjectSchema,
  OwnProjectAccessSchema,
  ResearchProjectAccessSchema,
  ProjectSummarySchema,
  LibrarySourceSchema,
  PublishedClipEvidenceTracksSchema,
  CreateHostedClipCandidateRequestSchema,
  languagesEquivalent,
  type PublishedClipEvidenceTracks,
  type ClipCandidate,
  type NormalizedTranscript,
  type PlannedDowntimeProjection,
  type Project,
  type ProjectSummary,
  type TranscriptSelection,
} from "@research-video/contracts";
import { normalizeYouTubeUrl } from "@research-video/providers";
import {
  allowsOverlappingCueTiming,
  deriveTranscriptSelection,
  normalizeTranscriptFixture,
  searchTranscript,
  segmentAtTime,
  timedTranscriptTokens,
  tokenAtTime,
  updateTranscriptSelectionExportBounds,
} from "@research-video/transcript";
import transcriptFixture from "../../../tests/fixtures/transcripts/english-word.json" with { type: "json" };
import autoWordTimedFixture from "../../../tests/fixtures/transcripts/auto-word-timed.json" with { type: "json" };

import "./styles.css";
import {
  buildHostedPublishedEvidence,
  hostedLoggingTracks,
  hostedClipLanguageEvidence,
  hostedNativeEnglishTrack,
} from "./clip-request.ts";
import { ChromePairing } from "./chrome-pairing.tsx";
import { VeraAdministratorContext } from "./video-rail-records.ts";
import { ResearchProject, type ResearchTab } from "./research-project.tsx";
import type { SourceOpenTarget } from "./source-route.ts";
import { CaptureExpiryDraft } from "./capture-expiry-draft.ts";
import { BatchWorkspace } from "./batch-workspace.tsx";
import { StillsWorkspace } from "./stills-workspace.tsx";
import { TypedQuotesWorkspace } from "./typed-quotes-workspace.tsx";
import {
  browserMode,
  cloudFetch,
  managedResearch,
  managedResearchSession,
  dismissPlannedDowntime,
  savePlannedDowntime,
  signInUnconfirmed,
  type BrowserSession,
} from "./browser-api.ts";
import {
  immediateBatchRequest,
  immediateProgress,
  verifiedEnglishTranscript,
} from "./immediate-transcript.ts";
import { YouTubePlayer, type YouTubePlayerHandle } from "./youtube-player.tsx";
import {
  VirtualTranscript,
  type TranscriptSeekPrecision,
} from "./virtual-transcript.tsx";
import {
  parseYouTubeSourceReceipt,
  type SourceReceipt,
} from "./youtube-source-view.tsx";
import {
  memberProjectId,
  ownerAuthoringAddress,
  libraryAddress,
  libraryInAddress,
  type LibraryAddress,
  projectAddress,
  projectInAddress,
  signInReturnTo,
  sourceInAddress,
} from "./project-address.ts";

const demoVideoId = "M7lc1UVf-VE";
const demoUrl = `https://www.youtube.com/watch?v=${demoVideoId}`;
// Explicit fixture-only route for deterministic browser acceptance, not live YouTube ingestion.
const fixtureMode = new URLSearchParams(window.location.search).get("fixture");
const explicitFixture =
  fixtureMode === "english-word" || fixtureMode === "auto-word-timed";
const timedCaptionDemo = fixtureMode === "auto-word-timed";

/** When the loading page adds its ways out of a slow access check (#1316). */
const ACCESS_QUIET_MS = 5_000;

/** The exact source-rights snapshot a user confirms before any export. */
function exportSourceRights(youtubeVideoId: string) {
  return ExportSourceRightsSnapshotSchema.parse({
    schemaVersion: 1,
    source: "youtube",
    youtubeVideoId,
    confirmation: "authorized_to_process",
    disclosureVersion: 1,
  });
}

function formatTime(milliseconds: number) {
  const totalSeconds = Math.floor(milliseconds / 1_000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function formatPreciseTime(milliseconds: number) {
  return `${(milliseconds / 1_000).toFixed(3)}s`;
}

type ExpiredClipDraft = MembershipAdmission & {
  request: { videoId: string; canonicalUrl: string; id: string };
  selection: TranscriptSelection;
  transcriptHash: string;
  notes: string;
  tags: string;
  commandId: ReturnType<typeof crypto.randomUUID>;
};

function App() {
  const [reviewRequestId] = useState(() =>
    accountReviewInAddress(window.location),
  );
  const [researchTextSize, setResearchTextSize] = useState(100);
  const [libraryAddressIntent, setLibraryAddressIntent] = useState<
    LibraryAddress | undefined
  >(() =>
    browserMode && !explicitFixture && !reviewRequestId
      ? libraryInAddress(window.location)
      : undefined,
  );
  const clearLibraryAddress = useCallback(
    () => setLibraryAddressIntent(undefined),
    [],
  );
  const [researchTab, setResearchTabState] = useState<ResearchTab>(() =>
    libraryAddressIntent ? "library" : "sources",
  );
  const setResearchTab = useCallback(
    (tab: ResearchTab) => {
      clearLibraryAddress();
      setResearchTabState(tab);
    },
    [clearLibraryAddress],
  );
  const [tabCounts, setTabCounts] = useState<{
    projectId: string;
    counts: { sources: number; library: number };
  }>();
  const [sourceReceipt, setSourceReceipt] = useState<SourceReceipt | undefined>(
    () => (reviewRequestId ? undefined : sourceInAddress(window.location)),
  );
  // A saved clip's range, for the one open it was asked for. It never outlives
  // that open: any other receipt, even for the same source, starts without it.
  const [sourceTarget, setSourceTarget] = useState<{
    receipt: SourceReceipt;
    target: SourceOpenTarget;
  }>();
  // Only URL bootstrap needs an independent membership check. In-app source
  // navigation already belongs to the selected, listed project.
  const [linkedProjectId, setLinkedProjectId] = useState(() =>
    browserMode && !explicitFixture
      ? reviewRequestId
        ? undefined
        : (sourceReceipt?.projectId ?? projectInAddress(window.location))
      : undefined,
  );
  const [linkedBootstrapOwned, setLinkedBootstrapOwned] = useState(() =>
    Boolean(linkedProjectId),
  );
  const [linkedRetry, setLinkedRetry] = useState(0);
  // Where this tab was before a reload. Used once, by the first signed-in
  // session, and only if it is the same person. An open link comes first.
  const placeBeforeReload = useRef(
    useState(() =>
      browserMode &&
      !explicitFixture &&
      !sourceReceipt &&
      !libraryAddressIntent &&
      !reviewRequestId
        ? reloadedPlace()
        : undefined,
    )[0],
  );
  // What this tab last had open, for whoever signs in next (#810).
  const leftInTab = useRef(
    useState(() =>
      browserMode && !explicitFixture ? placeInTab() : undefined,
    )[0],
  );
  const [url, setUrl] = useState(explicitFixture ? demoUrl : "");
  const [videoId, setVideoId] = useState<string>();
  const [loadRequest, setLoadRequest] = useState<{
    videoId: string;
    canonicalUrl: string;
    id: string;
  }>();
  const [resolvedTranscript, setResolvedTranscript] = useState<{
    requestId: string;
    projectId: string;
    transcript: NormalizedTranscript;
    scope: string;
    published?: PublishedClipEvidenceTracks;
  }>();
  const [transcriptStatus, setTranscriptStatus] = useState("");
  const [reusedImmediateSource, setReusedImmediateSource] = useState<{
    scope: string;
    sourceId: string;
  }>();
  const [reloadNotice, setReloadNotice] = useState<{
    scope: string;
    message: string;
    notes?: string;
    tags?: string;
  }>();
  const [error, setError] = useState<string>();
  const [query, setQuery] = useState("");
  const [matchIndex, setMatchIndex] = useState(0);
  const [currentMs, setCurrentMs] = useState(0);
  const [lastSeekMs, setLastSeekMs] = useState<number>();
  const [seekNotApplied, setSeekNotApplied] = useState(false);
  const pendingTranscriptSeek = useRef<
    | {
        videoId: string;
        startMs: number;
        play: boolean;
      }
    | undefined
  >(undefined);
  const [follow, setFollow] = useState(true);
  const [selection, setSelection] = useState<TranscriptSelection>();
  const [selectionError, setSelectionError] = useState<string>();
  const [previewingSelection, setPreviewingSelection] = useState(false);
  const [devAuthorization, setDevAuthorization] = useState("");
  const sessionRead = useRef(0);
  const accountScope = useRef(new AccountScope()).current;
  const generation = accountScope.capture();
  const knownSession = useRef(false);
  const previousSession = useRef<BrowserSession | undefined>(undefined);
  const accountOperation = useRef(false);
  // A lost logout response is not proof the server ended the session.
  const signOutUnconfirmed = useRef(false);
  // Quarantined in this tab only, never written to browser storage or sent
  // during sign-in. Reopen only after fresh account and project admission.
  const currentDraft = useRef<ExpiredClipDraft | undefined>(undefined);
  const expiredDraft = useRef<ExpiredClipDraft | undefined>(undefined);
  const captureExpiry = useRef(new CaptureExpiryDraft()).current;
  // Separate, tab-local visual context and draft data; neither retains a
  // live editor, session credential, or authority.
  const projectView = useRef<HTMLElement>(null);
  const [, refreshExpiryNotice] = useState(0);
  const draftRegistryRef = useRef<
    | {
        generation: number;
        scope: MembershipAdmission;
        registry: ProjectDraftRegistry;
      }
    | undefined
  >(undefined);
  // New project can also be edited outside any admitted project.
  const accountDrafts = useRef<
    | {
        userId: string;
        registry: ProjectDraftRegistry;
        projects: Map<
          string,
          { scope: MembershipAdmission; drafts: ProjectDraftSnapshot }
        >;
      }
    | undefined
  >(undefined);
  const legacyInputs = useRef({ url, query });
  legacyInputs.current = { url: loadRequest ? "" : url, query };
  const pendingProjectExpiry = useRef<
    | {
        scope: RetainedProjectScope;
        displayName: string;
        drafts: ProjectDraftSnapshot | undefined;
        presentation: RetainedPresentation | undefined;
        outagePresentation: RetainedOutagePresentation | undefined;
        /** Covered while the tab is out of view, until a fresh session read. */
        covered: boolean;
        /** It was open here to be read, already archived (#286). */
        archived: boolean;
        signInStarted: boolean;
        url: string;
        query: string;
        tab: ResearchTab;
        source: SourceReceipt | undefined;
      }
    | undefined
  >(undefined);
  const readmittedProjectExpiry = useRef<
    | {
        generation: number;
        scope: RetainedProjectScope;
        drafts: ProjectDraftSnapshot | undefined;
        tab: ResearchTab;
        source: SourceReceipt | undefined;
      }
    | undefined
  >(undefined);
  const latestResearchTab = useRef(researchTab);
  latestResearchTab.current = researchTab;
  const latestCaptureReceipt = useRef(sourceReceipt);
  latestCaptureReceipt.current = sourceReceipt;
  const [accountScreen, setAccountScreen] = useState<AccountScreen>(() =>
    new URLSearchParams(window.location.search).get("signin") === "failed"
      ? "refused"
      : "checking",
  );
  const [unavailableCheck, setUnavailableCheck] = useState<UnavailableCheck>();
  const [profileInvalid, setProfileInvalid] = useState(false);
  const [projectLoad, setProjectLoad] = useState<{
    generation: number;
    status: "loaded" | "failed";
  }>();
  const projectRead = useRef(0);
  const homeOpen = useRef(0);
  const renewalSelection = useRef("");
  const projectCreate = useRef(new Map<string, { generation: number }>());
  // Only memory-local retry markers, keyed by the submitting registered user.
  const uncertainCreates = useRef(new Set<string>());
  const [session, setSession] = useState<BrowserSession>();
  const [ownerEntry, setOwnerEntry] = useState(false);
  const [discordEnabled, setDiscordEnabled] = useState(false);
  const [discordNotice, setDiscordNotice] = useState<DiscordResultNotice>();
  const [sessionIssue, setSessionIssue] = useState<string>();
  // A lost connection replaces the whole page; this is for reads that VERA
  // answers with an error (#819).
  const [projectSync, setProjectSync] = useState<ProjectSync>("synced");
  const [readAgain, setReadAgain] = useState(0);
  const [keywordSettings, setKeywordSettings] = useState<{
    projectId: string;
    generation: number;
    admissionEpoch?: number | undefined;
  }>();
  const [keywordSources, setKeywordSources] = useState<{
    projectId: string;
    generation: number;
    id: string;
    label: string;
  }>();
  // Why the last project closed, until another opens or this is dismissed (#286).
  const [projectLeft, setProjectLeft] = useState<ProjectLeft>();
  const [signInPaused, setSignInPaused] = useState(false);
  const [sessionBusy, setSessionBusy] = useState(false);
  const [displayName, setDisplayName] = useState("");
  const [managedCsrf, setManagedCsrf] = useState<string>();
  const [managedIssue, setManagedIssue] = useState<string>();
  const authorization = browserMode
    ? session?.authenticated && session.registered
      ? "session"
      : ""
    : managedResearch
      ? managedCsrf
        ? "managed-local"
        : ""
      : devAuthorization;
  const csrfToken = managedResearch
    ? managedCsrf
    : session?.authenticated
      ? session.csrfToken
      : undefined;

  function openSourceReceipt(
    nextProjectId: string,
    sourceId: string,
    target?: SourceOpenTarget,
  ) {
    if (
      !accountScope.current(generation) ||
      (target &&
        (target.projectId !== nextProjectId || target.sourceId !== sourceId)) ||
      (browserMode &&
        !explicitFixture &&
        currentSettingsProject.current !== nextProjectId)
    )
      return;
    const receipt = parseYouTubeSourceReceipt(
      `?projectId=${encodeURIComponent(nextProjectId)}&sourceId=${encodeURIComponent(sourceId)}`,
    );
    if (!receipt) return;
    if (activeReceipt || researchTab === "library")
      projectDraftRegistry?.retainForNavigation();
    else projectDraftRegistry?.retainForNavigation("typed-quote:intake:");
    captureExpiry.clear();
    latestCaptureReceipt.current = receipt;
    setResearchTab("sources");
    setSourceReceipt(receipt);
    setSourceTarget(
      target?.projectId === receipt.projectId &&
        target.sourceId === receipt.sourceId
        ? { receipt, target }
        : undefined,
    );
    setProjectId(receipt.projectId);
    setLoadRequest(undefined);
    setResolvedTranscript(undefined);
    pendingTranscriptSeek.current = undefined;
    setLastSeekMs(undefined);
    setSeekNotApplied(false);
    setVideoId(undefined);
    setSelection(undefined);
    window.history.replaceState(
      {},
      "",
      projectAddress(receipt.projectId, receipt.sourceId),
    );
  }

  function closeSourceReceipt() {
    if (!accountScope.current(generation)) return;
    projectDraftRegistry?.retainForNavigation();
    captureExpiry.clear();
    latestCaptureReceipt.current = undefined;
    latestLinkedScope.current = undefined;
    setLinkedProjectId(undefined);
    setLinkedBootstrapOwned(false);
    setSourceReceipt(undefined);
    clearLibraryAddress();
    const next = new URL(window.location.href);
    // The open project's address is written again below while one stays open.
    if (projectInAddress(next)) next.pathname = "/";
    next.searchParams.delete("projectId");
    next.searchParams.delete("sourceId");
    next.searchParams.delete("libraryItemId");
    window.history.replaceState(
      {},
      "",
      `${next.pathname}${next.search}${next.hash}`,
    );
  }

  const bulkDraft = useRef<
    (MembershipAdmission & { text: string }) | undefined
  >(undefined);
  const modalBulkDraft = useRef<
    (MembershipAdmission & { text: string }) | undefined
  >(undefined);
  const clearPrivateState = useCallback(
    (link?: SourceReceipt, keepBulkDraft = false) => {
      captureExpiry.clearCurrent();
      latestCaptureReceipt.current = link;
      if (!keepBulkDraft) {
        bulkDraft.current = undefined;
        modalBulkDraft.current = undefined;
      }
      renewalSelection.current = keepBulkDraft
        ? currentSettingsProject.current
        : "";
      currentSettingsProject.current = link?.projectId ?? "";
      latestProjects.current = [];
      homeOpen.current++;
      latestLinkedScope.current = undefined;
      setResearchTab("sources");
      setProjects([]);
      latestHomeState.current = undefined;
      setHomeState(undefined);
      setLinkedProjectId(link?.projectId);
      setLinkedBootstrapOwned(Boolean(link));
      setProjectId(link?.projectId ?? "");
      setSourceReceipt(link);
      setSourceTarget(undefined);
      setLoggedClipId(undefined);
      setLoggedExportRequestId(undefined);
      setSelection(undefined);
      pendingTranscriptSeek.current = undefined;
      setLastSeekMs(undefined);
      setSeekNotApplied(false);
      setVideoId(undefined);
      setLoadRequest(undefined);
      setResolvedTranscript(undefined);
      setTranscriptStatus("");
      setReloadNotice(undefined);
      setClipActionMessage(undefined);
      setProjectMessage(undefined);
      setTabCounts(undefined);
      setUrl("");
      setQuery("");
      setClipNotes("");
      setClipTags("");
      setNewProjectName("");
      setNewProjectDescription("");
      setCreatingProject(false);
      setProjectBusy(false);
      setClipActionBusy(false);
      setError(undefined);
      setSelectionError(undefined);
      setConfirmedSourceRights(undefined);
      setExportOnlyRequestId(undefined);
      setDisplayName("");
      setProfileInvalid(false);
      setProjectLoad(undefined);
      setProjectLeft(undefined);
      projectRead.current++;
      latestActionScope.current = "";
      latestTranscriptScope.current = "";
    },
    [captureExpiry, setResearchTab],
  );
  const discardDrafts = useCallback(() => {
    accountDrafts.current = undefined;
    pendingProjectExpiry.current = undefined;
    readmittedProjectExpiry.current = undefined;
    draftRegistryRef.current?.registry.discardPending();
    bulkDraft.current = undefined;
    modalBulkDraft.current = undefined;
    expiredDraft.current = undefined;
    captureExpiry.clear();
  }, [captureExpiry]);
  const snapshotProjectDrafts = useCallback(
    (reason?: AccountFailure) => {
      const previous = previousSession.current;
      const admitted = activeAdmissionRef.current;
      const observed = admissionRef.current;
      const listed = latestProjects.current.find(
        (project) => project.id === currentSettingsProject.current,
      );
      if (
        browserMode &&
        !explicitFixture &&
        previous?.authenticated &&
        previous.registered &&
        admitted &&
        observed?.generation === accountScope.capture() &&
        sameAdmission(admitted, observed.membership) &&
        admitted.userId === previous.user.id &&
        admitted.projectId === currentSettingsProject.current &&
        observed.role === listed?.currentUserRole
      ) {
        const registry = draftRegistryRef.current;
        let drafts =
          registry?.generation === accountScope.capture() &&
          sameAdmission(registry.scope, admitted)
            ? registry.registry.snapshot()
            : undefined;
        if (
          !reason &&
          drafts?.has(SOURCE_BULK_DRAFT) &&
          sameAdmission(modalBulkDraft.current, admitted)
        ) {
          // Bulk add already restores its inputs when explicitly reopened.
          const remaining = new Map(drafts);
          remaining.delete(SOURCE_BULK_DRAFT);
          remaining.delete(SOURCE_ADD_OPEN_DRAFT);
          drafts = remaining;
        }
        let presentation: RetainedPresentation | undefined;
        let outagePresentation: RetainedOutagePresentation | undefined;
        try {
          if (reason === "expired") {
            presentation = retainProjectPresentation(projectView.current);
          } else if (reason === "unavailable") {
            outagePresentation = retainOutagePresentation(projectView.current);
          }
        } catch {
          // A presentation failure must never prevent credential retirement.
        }
        pendingProjectExpiry.current = {
          presentation,
          outagePresentation,
          covered: document.visibilityState === "hidden",
          archived: listed?.state === "archived",
          signInStarted: false,
          drafts,
          ...legacyInputs.current,
          scope: { ...admitted, hadWritableRole: observed.role !== "viewer" },
          displayName: previous.user.displayName,
          tab: latestResearchTab.current,
          source:
            latestCaptureReceipt.current?.projectId === admitted.projectId
              ? latestCaptureReceipt.current
              : undefined,
        };
      }
      if (previous?.authenticated && previous.registered) {
        captureExpiry.expire(accountScope.capture(), previous.user.id);
        const home = accountDrafts.current;
        if (home?.userId === previous.user.id)
          home.registry = new ProjectDraftRegistry(home.registry.snapshot());
      }
      if (
        previous?.authenticated &&
        previous.registered &&
        currentDraft.current?.userId === previous.user.id
      ) {
        expiredDraft.current = currentDraft.current;
      }
    },
    [accountScope, captureExpiry],
  );
  // Both failures hide the page and hold its draft in memory. It returns only
  // to the same account, after a fresh check of its access to the project.
  const failAccount = useCallback(
    (
      reason: AccountFailure,
      failedSessionCheckAt?: number,
      keepDraft = true,
    ) => {
      help.dismiss();
      readmittedProjectExpiry.current = undefined;
      if (keepDraft) {
        snapshotProjectDrafts(reason);
        if (pendingProjectExpiry.current) {
          if (reason !== "expired")
            pendingProjectExpiry.current.presentation = undefined;
          else pendingProjectExpiry.current.outagePresentation = undefined;
        }
      } else {
        discardDrafts();
      }
      draftRegistryRef.current?.registry.discardPending();
      currentDraft.current = undefined;
      accountScope.invalidate();
      // React keeps the last focused text field, and through it the whole old
      // page, until that field loses focus. Removing it does not count.
      const focused = document.activeElement;
      if (
        focused instanceof HTMLElement &&
        projectView.current?.contains(focused)
      )
        focused.blur();
      previousSession.current = undefined;
      sessionRead.current++;
      accountOperation.current = false;
      const retained = pendingProjectExpiry.current;
      clearPrivateState(undefined, Boolean(retained));
      if (retained) {
        // The account-independent return URL must not open the old project
        // in a new account. Reopening is an in-tab readmission decision.
        renewalSelection.current = "";
        for (const ref of [bulkDraft, modalBulkDraft]) {
          if (!sameAdmission(ref.current, retained.scope))
            ref.current = undefined;
        }
        const next = new URL(window.location.href);
        if (projectInAddress(next)) next.pathname = "/";
        next.searchParams.delete("projectId");
        next.searchParams.delete("sourceId");
        next.searchParams.delete("libraryItemId");
        window.history.replaceState(
          {},
          "",
          next.pathname + next.search + next.hash,
        );
      }
      setSession(undefined);
      setDiscordEnabled(false);
      setDiscordNotice(undefined);
      setSessionBusy(false);
      setSessionIssue(undefined);
      setSignInPaused(false);
      // Only completed, current session probes supply a retry timestamp.
      // Other account failures must not borrow a previous outage's time.
      setUnavailableCheck((previous) =>
        reason === "unavailable" && failedSessionCheckAt !== undefined
          ? {
              lastTriedAt: failedSessionCheckAt,
              retried: previous !== undefined,
            }
          : undefined,
      );
      setAccountScreen(reason);
    },
    [accountScope, clearPrivateState, discardDrafts, snapshotProjectDrafts],
  );
  const attemptedCredential = useRef<string | undefined>(undefined);
  const loseManagedConnection = useCallback(() => {
    clearPrivateState();
    setManagedCsrf(undefined);
    setManagedIssue("Local Research disconnected. Reconnect to continue.");
  }, [clearPrivateState]);
  async function connectManaged() {
    try {
      const token = await managedResearchSession();
      setManagedCsrf(token);
      setManagedIssue(undefined);
    } catch {
      loseManagedConnection();
    }
  }
  useEffect(() => {
    if (managedResearch) void connectManaged();
  }, []);
  const uncoverExpired = () => {
    if (pendingProjectExpiry.current && document.visibilityState !== "hidden")
      pendingProjectExpiry.current.covered = false;
  };
  const loadSession = useCallback(
    async (force = false, recovering = false) => {
      if (accountOperation.current && !force) return;
      const read = ++sessionRead.current;
      const active = () => read === sessionRead.current;
      // No answer says nothing about the person. An answer that cannot be
      // accepted does, and must not hold their draft for later.
      let unanswered = true;
      try {
        const response = await fetch("/cloud-api/api/session", {
          credentials: "same-origin",
          cache: "no-store",
        });
        if (!active()) return;
        // The owner launcher marks its session replies; a signed-out owner
        // reopens VERA from the launcher instead of the invited sign-in page.
        const isOwnerEntry =
          response.headers.get("x-vera-session-entry") === "owner";
        setOwnerEntry(isOwnerEntry);
        // A refused recheck is an expiry only while an open project waits
        // behind its notice. Otherwise it stays the generic failure (#514).
        if (
          response.status === 401 &&
          (!recovering || pendingProjectExpiry.current)
        ) {
          uncoverExpired();
          failAccount("expired");
          return;
        }
        unanswered = response.ok || response.status >= 500;
        const payload: unknown = await response.json();
        if (!active()) return;
        if (
          signInUnconfirmed(response.status, payload) &&
          previousSession.current?.authenticated
        ) {
          setSignInPaused(true);
          return;
        }
        if (!response.ok) throw new Error();
        unanswered = false;
        const loaded = BrowserSessionSchema.parse(payload);
        const enabled =
          !explicitFixture && discordSignInAvailable(loaded, isOwnerEntry);
        const callback = takeDiscordResult(new URL(window.location.href));
        if (callback.result)
          window.history.replaceState({}, "", callback.clean);
        const updateDiscordPresentation = () => {
          setDiscordEnabled(enabled);
          setDiscordNotice((prior) =>
            enabled
              ? discordResultNotice(
                  loaded,
                  isOwnerEntry,
                  callback.result,
                  prior,
                )
              : undefined,
          );
        };
        setUnavailableCheck(undefined);
        setSignInPaused(false);
        if (
          !recovering ||
          sessionIdentity(loaded) !== attemptedCredential.current
        )
          attemptedCredential.current = undefined;
        const previouslyKnown = knownSession.current;
        const previous = previousSession.current;
        const confirmedSignOut = confirmsPendingSignOut(
          signOutUnconfirmed.current,
          loaded,
        );
        signOutUnconfirmed.current = false;
        if (confirmedSignOut) {
          discardDrafts();
          keepReloadPlace(undefined);
        }
        if (!loaded.authenticated && previous?.authenticated) {
          failAccount("expired", undefined, !confirmedSignOut);
          updateDiscordPresentation();
          return;
        }
        const retained = pendingProjectExpiry.current;
        // Once a session is resolved, never display the previous project
        // while the fresh account and admission are being checked.
        if (retained && loaded.authenticated) {
          retained.presentation = undefined;
          retained.outagePresentation = undefined;
        } else uncoverExpired();
        if (
          retained &&
          recoveryDisposition(retained.scope, loaded, undefined, undefined) ===
            "discard"
        ) {
          pendingProjectExpiry.current = undefined;
          readmittedProjectExpiry.current = undefined;
          expiredDraft.current = undefined;
          currentDraft.current = undefined;
          captureExpiry.clear();
          clearPrivateState();
          // The tab's reload place still names the earlier person's project.
          keepReloadPlace(undefined);
        }
        if (
          loaded.authenticated &&
          expiredDraft.current &&
          (!loaded.registered || loaded.user.id !== expiredDraft.current.userId)
        ) {
          expiredDraft.current = undefined;
        }
        if (loaded.authenticated)
          captureExpiry.acceptAccount(
            loaded.registered ? loaded.user.id : undefined,
          );
        const sameAccountRenewal =
          previous?.authenticated &&
          previous.registered &&
          loaded.authenticated &&
          loaded.registered &&
          previous.user.id === loaded.user.id &&
          previous.csrfToken !== loaded.csrfToken;
        if (sameAccountRenewal) {
          // Snapshot with the old generation still current. The new one
          // reopens a project only through the existing admission checks.
          snapshotProjectDrafts();
        }
        previousSession.current = loaded;
        const changed = accountScope.replace(sessionIdentity(loaded));
        if (changed) {
          readmittedProjectExpiry.current = undefined;
          // Initial URL bootstrap is not private data from a previous account.
          // Registration upgrades the same unregistered cookie; keep its
          // original link intent, but never carry a prior account's data.
          const sameRegistration =
            previous?.authenticated &&
            !previous.registered &&
            loaded.authenticated &&
            previous.csrfToken === loaded.csrfToken;
          if (previous?.authenticated && !sameRegistration) {
            if (!sameAccountRenewal) discardDrafts();
            const link =
              sameAccountRenewal && !pendingProjectExpiry.current
                ? sourceInAddress(window.location)
                : undefined;
            clearPrivateState(
              link?.projectId === latestLinkedScope.current?.projectId
                ? link
                : undefined,
              sameAccountRenewal,
            );
            currentDraft.current = undefined;
          }
          accountOperation.current = false;
          setSessionBusy(false);
          setDisplayName("");
          setProfileInvalid(false);
        }
        if (loaded.authenticated) {
          if (!loaded.registered) accountDrafts.current = undefined;
          else if (accountDrafts.current?.userId !== loaded.user.id)
            accountDrafts.current = {
              userId: loaded.user.id,
              registry: new ProjectDraftRegistry(),
              projects: new Map(),
            };
          const place = placeBeforeReload.current;
          placeBeforeReload.current = undefined;
          const left = leftInTab.current;
          leftInTab.current = undefined;
          // Someone else's place is dropped at once, not once Projects loads.
          // The address names the project too (#287). Left by someone else, it is
          // not a link this person opened: they get their own Projects, and
          // nothing asks about that one.
          if (left && !(loaded.registered && loaded.user.id === left.userId)) {
            keepReloadPlace(undefined);
            if (
              currentSettingsProject.current === left.projectId ||
              projectInAddress(window.location) === left.projectId
            ) {
              clearPrivateState();
              window.history.replaceState({}, "", "/");
            }
          }
          if (
            place &&
            loaded.registered &&
            loaded.user.id === place.userId &&
            (!currentSettingsProject.current ||
              currentSettingsProject.current === place.projectId)
          ) {
            // The same check as a link: nothing opens until the server has
            // confirmed this person is still a member.
            currentSettingsProject.current = place.projectId;
            setLinkedProjectId(place.projectId);
            setLinkedBootstrapOwned(true);
            setProjectId(place.projectId);
            setResearchTab(place.tab);
          } else if (
            place &&
            loaded.registered &&
            loaded.user.id === place.userId &&
            currentSettingsProject.current === place.projectId &&
            !latestCaptureReceipt.current
          )
            // The address already names the project, but not its tab.
            setResearchTab(place.tab);
          knownSession.current = true;
          const next = new URL(window.location.href);
          if (next.searchParams.has("signin")) {
            next.searchParams.delete("signin");
            window.history.replaceState(
              {},
              "",
              next.pathname + next.search + next.hash,
            );
          }
          setAccountScreen("welcome");
        } else {
          setAccountScreen((previous) =>
            signedOutScreen(previouslyKnown, previous),
          );
        }
        updateDiscordPresentation();
        setSession(loaded);
        setSessionIssue(undefined);
      } catch {
        if (active()) failAccount("unavailable", Date.now(), unanswered);
      }
    },
    [
      accountScope,
      captureExpiry,
      clearPrivateState,
      discardDrafts,
      failAccount,
      snapshotProjectDrafts,
    ],
  );
  // Someone else may have signed in from another tab. Coming back to this one
  // shows the retained project only once the server says nobody has.
  useEffect(() => {
    if (!browserMode) return;
    const changed = () => {
      const retained = pendingProjectExpiry.current;
      if (!retained) return;
      if (document.visibilityState === "hidden") {
        retained.covered = true;
        flushSync(() => refreshExpiryNotice((value) => value + 1));
      } else void loadSession();
    };
    document.addEventListener("visibilitychange", changed);
    return () => document.removeEventListener("visibilitychange", changed);
  }, [loadSession]);
  // Retire the generation before rechecking so concurrent failures cannot
  // start another read. A remount with the same cookie gets only one attempt.
  const recoverAccount = useCallback(
    (reason: AccountFailure = "unavailable") => {
      if (!accountScope.current(generation)) return;
      const identity = sessionIdentity(previousSession.current);
      if (
        reason !== "expired" ||
        !identity ||
        attemptedCredential.current === identity
      ) {
        // A second refusal of the same sign-in is an answer, not an outage.
        failAccount("unavailable", undefined, reason !== "expired");
        return;
      }
      attemptedCredential.current = identity;
      failAccount("expired");
      if (!pendingProjectExpiry.current) setAccountScreen("checking");
      void loadSession(false, true);
    },
    [accountScope, generation, failAccount, loadSession],
  );
  const loseSession = useCallback(
    (reason?: AccountFailure) => {
      // Revocation can reject an outstanding read before the logout reply
      // arrives. Let the explicit logout settle the account first.
      if (accountOperation.current && signOutUnconfirmed.current) return;
      recoverAccount(reason);
    },
    [recoverAccount],
  );
  useEffect(() => {
    if (!browserMode) return;
    void loadSession();
    const check = () => void loadSession();
    const poll = window.setInterval(check, 30_000);
    window.addEventListener("focus", check);
    return () => {
      sessionRead.current++;
      window.clearInterval(poll);
      window.removeEventListener("focus", check);
    };
  }, [loadSession]);
  async function registerProfile() {
    if (
      !csrfToken ||
      accountOperation.current ||
      !accountScope.current(generation)
    )
      return;
    const command = RegisterUserRequestSchema.safeParse({
      displayName: displayName.trim(),
    });
    if (!command.success) {
      setProfileInvalid(true);
      document.querySelector<HTMLElement>("[data-onb-name]")?.focus();
      return;
    }
    const active = () => accountScope.current(generation);
    accountOperation.current = true;
    sessionRead.current++;
    setSessionBusy(true);
    setSessionIssue(undefined);
    try {
      const response = await cloudFetch(
        "/cloud-api/api/session/register",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(command.data),
        },
        { authorization, csrfToken, onUnavailable: loseSession },
      );
      if (!active()) return;
      if (!response.ok) throw new Error();
      await loadSession(true);
    } catch {
      if (active()) setSessionIssue("Unable to create profile. Please retry.");
    } finally {
      if (active()) {
        accountOperation.current = false;
        setSessionBusy(false);
      }
    }
  }
  async function signOut() {
    if (
      !csrfToken ||
      accountOperation.current ||
      !accountScope.current(generation)
    )
      return;
    const active = () => accountScope.current(generation);
    accountOperation.current = true;
    signOutUnconfirmed.current = true;
    sessionRead.current++;
    setSessionBusy(true);
    try {
      await requestHostedSignOut({
        request: (onUnavailable) =>
          cloudFetch(
            "/cloud-api/auth/logout",
            { method: "POST" },
            { authorization, csrfToken, onUnavailable },
          ),
        isCurrent: active,
        loseSession: recoverAccount,
        failAccount,
        discardDrafts,
        confirmed: (logoutUrl) => {
          help.dismiss();
          signOutUnconfirmed.current = false;
          knownSession.current = false;
          keepReloadPlace(undefined);
          accountScope.invalidate();
          previousSession.current = undefined;
          sessionRead.current++;
          clearPrivateState();
          setSession({ authenticated: false, registered: false });
          setDiscordEnabled(false);
          setDiscordNotice(undefined);
          setUnavailableCheck(undefined);
          setAccountScreen("welcome");
          accountOperation.current = false;
          setSessionBusy(false);
          window.location.assign(logoutUrl);
        },
      });
    } finally {
      if (active()) {
        accountOperation.current = false;
        setSessionBusy(false);
      }
    }
  }
  const [projects, setProjects] = useState<
    (Project &
      Partial<
        Pick<
          ProjectSummary,
          | "currentUserRole"
          | "memberCount"
          | "state"
          | "archivedByDisplayName"
          | "administratorAccess"
          | "veraAdministrator"
          | "ownerDisplayName"
        >
      >)[]
  >([]);
  // Personal Home activity is optional; an opening-mode receipt is not.
  const [homeState, setHomeState] = useState<HomeReadState>();
  const latestHomeState = useRef(homeState);
  latestHomeState.current = homeState;
  const latestProjects = useRef(projects);
  latestProjects.current = projects;
  const [projectId, setProjectId] = useState(
    () => sourceReceipt?.projectId ?? linkedProjectId ?? "",
  );
  const currentSettingsProject = useRef(projectId);
  currentSettingsProject.current = projectId;
  useEffect(() => {
    setKeywordSources((current) =>
      current &&
      (current.projectId !== projectId || current.generation !== generation)
        ? undefined
        : current,
    );
  }, [projectId, generation]);
  const sessionUserId =
    session?.authenticated && session.registered ? session.user?.id : undefined;
  const canStartProjects =
    !browserMode ||
    (session?.authenticated === true &&
      session.registered &&
      session.canStartProjects === true);
  const [admission, setAdmission] = useState<ResearchEntry>();
  const [admissionFailure, setAdmissionFailure] = useState<{
    generation: number;
    projectId: string;
    userId: string;
  }>();
  const [admissionRetry, setAdmissionRetry] = useState(0);
  const entryScope = admission?.membership ?? admission?.visit;
  const knownEntry =
    admission?.generation === generation &&
    entryScope?.projectId === projectId &&
    entryScope?.userId === sessionUserId
      ? admission
      : undefined;
  const knownAdmission = knownEntry?.membership;
  const admissionUnavailable =
    admissionFailure?.generation === generation &&
    admissionFailure.projectId === projectId &&
    admissionFailure.userId === sessionUserId;
  const activeEntry = admissionUnavailable ? undefined : knownEntry;
  const activeEntryRef = useRef(activeEntry);
  activeEntryRef.current = activeEntry;
  const activeAdmission = activeEntry?.membership;
  const openedEpoch = activeAdmission?.admissionEpoch;
  const activeAdmissionRef = useRef(activeAdmission);
  activeAdmissionRef.current = activeAdmission;
  const accountRequest = useCallback(
    async (
      path: string,
      init: RequestInit = {},
      membershipRead = false,
      readCurrent?: () => boolean,
    ) => {
      const active = () =>
        accountScope.current(generation) && (readCurrent?.() ?? true);
      if (!active()) throw new Error("Account changed.");
      const response = await cloudFetch(
        "/cloud-api" + path,
        {
          ...init,
          headers: {
            accept: "application/json",
            "content-type": "application/json",
            ...init.headers,
          },
        },
        {
          authorization,
          csrfToken,
          isCurrent: active,
          onUnavailable: (reason) => {
            if (active() && (!membershipRead || reason === "expired"))
              loseSession(reason);
          },
        },
      );
      if (!active()) throw new Error("Account changed.");
      const payload: unknown = await response.json().catch(() => undefined);
      if (!active()) throw new Error("Account changed.");
      if (signInUnconfirmed(response.status, payload)) setSignInPaused(true);
      if (!response.ok) throw memberRequestError(response.status, payload);
      return payload;
    },
    [accountScope, generation, authorization, csrfToken, loseSession],
  );
  const youtubeComments = useYouTubeComments(
    browserMode &&
      session?.authenticated &&
      session.registered &&
      session.youtubeComments
      ? sessionUserId
      : undefined,
    // A failed optional notification read must not take the signed-in
    // workspace offline. An actual expired session still follows the
    // normal account boundary.
    (path, init) => accountRequest(path, init, true),
  );
  const currentHome =
    homeState?.generation === generation ? homeState : undefined;
  const own = currentHome?.own ?? undefined;
  const ownProjectNames =
    own?.ownProjectNames ??
    projects
      .filter((project) => "currentUserRole" in project && ownsProject(project))
      .map((project) => project.name);
  const projectsLoaded =
    projectLoad?.generation === generation && projectLoad.status === "loaded";
  const homeModeScope = useMemo(
    () => ({ generation, projects }),
    [generation, projects],
  );
  const homeReadCurrent = useCallback(
    () =>
      accountScope.current(generation) &&
      latestProjects.current === projects &&
      !currentSettingsProject.current,
    [accountScope, generation, projects],
  );
  useHomeRead(
    homeModeScope,
    Boolean(
      browserMode &&
      !explicitFixture &&
      sessionUserId &&
      projectsLoaded &&
      !projectId,
    ),
    accountRequest,
    homeReadCurrent,
    setHomeState,
  );
  // Reading an archived project writes nothing (#286). Home does not list one,
  // and bringing it back while it is open reports it then.
  const openedProject = projects.find((project) => project.id === projectId);
  const reportsOpened =
    openedProject !== undefined &&
    !("state" in openedProject && openedProject.state === "archived");
  // Research is this person's last-used mode from here on.
  useEffect(() => {
    if (
      !browserMode ||
      explicitFixture ||
      !projectId ||
      !openedEpoch ||
      !reportsOpened
    )
      return;
    void accountRequest(
      `/api/projects/${projectId}/opened`,
      {
        method: "POST",
        body: JSON.stringify({ mode: "research", admissionEpoch: openedEpoch }),
      },
      true,
    ).catch(() => undefined);
  }, [accountRequest, projectId, openedEpoch, reportsOpened]);
  const readEntry = useCallback(
    async (
      id: string,
      userId: string,
      signal?: AbortSignal,
    ): Promise<ResearchEntryRead> => {
      try {
        const administrator = Boolean(
          latestProjects.current.find((row) => row.id === id)
            ?.administratorAccess,
        );
        const payload = await accountRequest(
          `/api/projects/${encodeURIComponent(id)}/${administrator ? "research-access" : "my-membership"}`,
          signal ? { signal } : {},
          true,
        );
        if (administrator)
          return administratorEntry(payload, {
            projectId: id,
            userId,
            administrator,
          });
        const membership = membershipAdmission(payload, id, userId);
        const row =
          payload && typeof payload === "object" && "membership" in payload
            ? OwnProjectMembershipSchema.safeParse(payload.membership)
            : undefined;
        return membership && row?.success
          ? {
              status: "admitted",
              membership,
              role: archivedIn(payload) ? "viewer" : row.data.role,
            }
          : { status: "unavailable" };
      } catch (error) {
        return admissionReadFailure(error);
      }
    },
    [accountRequest],
  );
  const readOwnAdmission = useCallback(
    async (
      id: string,
      userId: string,
      signal?: AbortSignal,
    ): Promise<AdmissionRead> => {
      const result = await readEntry(id, userId, signal);
      return result.status === "administrator" ? { status: "denied" } : result;
    },
    [readEntry],
  );
  // Counts what was opened or left, so that a late reason is not shown after it.
  const leftRead = useRef(0);
  /** Says why a project is not open here, once the server has confirmed it. */
  const explainLeaving = useCallback(
    async (id: string, name?: string, interrupted?: boolean) => {
      const own = ++leftRead.current;
      let left: ProjectLeft | undefined;
      try {
        const administrator = Boolean(
          latestProjects.current.find((row) => row.id === id)
            ?.administratorAccess,
        );
        const payload = await accountRequest(
          `/api/projects/${encodeURIComponent(id)}/${administrator ? "research-access" : "my-membership"}`,
          {},
          true,
        );
        const project = administrator
          ? ResearchProjectAccessSchema.safeParse(payload).data?.project
          : OwnProjectAccessSchema.safeParse(payload).data?.project;
        if (project?.state === "archived")
          left = { kind: "archived", name: project.name, interrupted };
      } catch (error) {
        if (name && accessDenied(error))
          left = { kind: "gone", name, interrupted };
      }
      if (
        left &&
        leftRead.current === own &&
        accountScope.current(generation) &&
        !currentSettingsProject.current
      )
        setProjectLeft(left);
    },
    [accountRequest, accountScope, generation],
  );
  // Authoring sends people here when the project they had open there closes.
  useEffect(() => {
    if (!browserMode || !sessionUserId) return;
    const left = takeHandedOver(sessionUserId);
    if (left) setProjectLeft(left);
  }, [sessionUserId]);
  const refreshAccountProjects = useCallback(async () => {
    if (!browserMode || !sessionUserId || !accountScope.current(generation))
      return;
    const read = ++projectRead.current;
    const active = () =>
      accountScope.current(generation) && projectRead.current === read;
    try {
      const open = latestProjects.current.find(
        (project) => project.id === currentSettingsProject.current,
      );
      // An archived project someone is reading stays open. One archived while
      // they had it open does not: they are told, on the project list.
      const loaded = await withArchived(
        ProjectSummarySchema.array().parse(
          await accountRequest("/api/projects"),
        ),
        open?.state === "archived"
          ? open.id
          : pendingProjectExpiry.current?.archived
            ? pendingProjectExpiry.current.scope.projectId
            : undefined,
        () => accountRequest("/api/projects?state=archived"),
      );
      if (!active()) return;
      const savedProjects = accountDrafts.current?.projects;
      for (const id of savedProjects?.keys() ?? []) {
        const listed = loaded.find((project) => project.id === id);
        if (!listed || listed.currentUserRole === "viewer")
          savedProjects?.delete(id);
      }
      const leaving = open?.name;
      latestProjects.current = loaded;
      setProjects(loaded);
      const retained = pendingProjectExpiry.current;
      let retainedAdmission: AdmissionRead | undefined;
      if (retained) {
        const listed = loaded.find(
          (project) => project.id === retained.scope.projectId,
        );
        if (listed)
          retainedAdmission = await readOwnAdmission(
            retained.scope.projectId,
            sessionUserId,
          );
        if (!active() || pendingProjectExpiry.current !== retained) return;
        const disposition = recoveryDisposition(
          retained.scope,
          previousSession.current,
          listed?.currentUserRole ?? false,
          retainedAdmission,
        );
        if (
          disposition === "wait-admission" ||
          disposition === "wait-account"
        ) {
          // Preserve the existing access-retry presentation using only the
          // fresh list row. Never mount the old project or its editor.
          currentSettingsProject.current = retained.scope.projectId;
          setProjectId(retained.scope.projectId);
          setAdmission(undefined);
          setAdmissionFailure({
            generation,
            projectId: retained.scope.projectId,
            userId: sessionUserId,
          });
          setProjectLoad({ generation, status: "loaded" });
          return;
        }
        let verifiedSource: SourceReceipt | undefined;
        if (
          (disposition === "restore" || disposition === "read-only") &&
          retained.source &&
          !captureExpiry.projectFor(sessionUserId) &&
          !expiredDraft.current
        ) {
          try {
            const source = LibrarySourceSchema.parse(
              await accountRequest(
                `/api/projects/${encodeURIComponent(retained.scope.projectId)}/sources/${encodeURIComponent(retained.source.sourceId)}`,
                {},
                true,
              ),
            );
            if (
              source.projectId === retained.scope.projectId &&
              source.id === retained.source.sourceId
            )
              verifiedSource = retained.source;
          } catch (error) {
            if (!active() || pendingProjectExpiry.current !== retained) return;
            if (!(
              error instanceof Error &&
              "status" in error &&
              (error.status === 403 || error.status === 404)
            )) {
              // Unavailability isn't denial. Retain the draft, but no view.
              currentSettingsProject.current = retained.scope.projectId;
              setProjectId(retained.scope.projectId);
              setAdmission(undefined);
              setAdmissionFailure({
                generation,
                projectId: retained.scope.projectId,
                userId: sessionUserId,
              });
              setProjectLoad({ generation, status: "loaded" });
              return;
            }
          }
          if (!active() || pendingProjectExpiry.current !== retained) return;
        }
        pendingProjectExpiry.current = undefined;
        if (disposition === "discard") {
          // A fresh grant can reopen the selected project after renewal.
          // Any drafts from the retired grant are discarded below.
          if (retainedAdmission?.status !== "admitted")
            renewalSelection.current = "";
          if (retainedAdmission?.status === "denied") {
            // Membership can be revoked after the list response arrives.
            const accessible = loaded.filter(
              (project) => project.id !== retained.scope.projectId,
            );
            latestProjects.current = accessible;
            setProjects(accessible);
          }
          currentSettingsProject.current = "";
          setProjectId("");
          setAdmission(undefined);
          setAdmissionFailure(undefined);
          // It may have been archived while nobody was signed in here (#286).
          void explainLeaving(retained.scope.projectId, undefined, true);
        }
        if (disposition !== "restore") {
          // Denial, a new grant, or demotion retires every writable draft.
          expiredDraft.current = undefined;
          currentDraft.current = undefined;
          captureExpiry.clear();
          bulkDraft.current = undefined;
          modalBulkDraft.current = undefined;
        }
        if (
          (disposition === "restore" || disposition === "read-only") &&
          retainedAdmission?.status === "admitted"
        ) {
          if (disposition === "restore") {
            readmittedProjectExpiry.current = {
              generation,
              scope: retained.scope,
              drafts: retained.drafts,
              tab: retained.tab,
              source: retained.source,
            };
          }
          // Preserve the specialized capture and legacy transcript recovery
          // paths below; they still require their exact evidence identities.
          if (
            !captureExpiry.projectFor(sessionUserId) &&
            !expiredDraft.current
          ) {
            renewalSelection.current = "";
            currentSettingsProject.current = retained.scope.projectId;
            setProjectId(retained.scope.projectId);
            setAdmission({
              generation,
              membership: retainedAdmission.membership,
              role: retainedAdmission.role,
            });
            setAdmissionFailure(undefined);
            setResearchTab(retained.tab);
            if (disposition === "restore") {
              setUrl(retained.url);
              setQuery(retained.query);
            }
            latestCaptureReceipt.current = verifiedSource;
            setSourceReceipt(verifiedSource);
            if (verifiedSource) {
              window.history.replaceState(
                {},
                "",
                projectAddress(
                  verifiedSource.projectId,
                  verifiedSource.sourceId,
                ),
              );
            }
            setProjectLoad({ generation, status: "loaded" });
            return;
          }
        }
      }
      const captureProject = captureExpiry.projectFor(sessionUserId);
      if (captureProject) {
        const listed = loaded.find((project) => project.id === captureProject);
        if (
          listed &&
          listed.currentUserRole !== "viewer" &&
          (!currentSettingsProject.current ||
            currentSettingsProject.current === captureProject)
        ) {
          const result =
            retained?.scope.projectId === captureProject && retainedAdmission
              ? retainedAdmission
              : await readOwnAdmission(captureProject, sessionUserId);
          if (!active()) return;
          if (captureExpiry.projectFor(sessionUserId) === captureProject) {
            const unavailable =
              result.status === "unavailable" ||
              (result.status === "admitted" &&
                result.role !== "viewer" &&
                result.role !== listed.currentUserRole);
            const receipt =
              result.status === "admitted" && !unavailable
                ? captureExpiry.admit(
                    generation,
                    sessionUserId,
                    captureProject,
                    result.role !== "viewer" &&
                      result.role === listed.currentUserRole,
                    result.membership.admissionEpoch,
                  )
                : undefined;
            if (result.status === "denied") captureExpiry.clear();
            if (receipt || unavailable) {
              renewalSelection.current = "";
              currentSettingsProject.current = captureProject;
              setProjectId(captureProject);
              setAdmission(
                receipt && result.status === "admitted"
                  ? {
                      generation,
                      membership: result.membership,
                      role: result.role,
                    }
                  : undefined,
              );
              setAdmissionFailure(
                unavailable
                  ? {
                      generation,
                      projectId: captureProject,
                      userId: sessionUserId,
                    }
                  : undefined,
              );
              latestCaptureReceipt.current = receipt;
              setSourceReceipt(receipt);
              setResearchTab("sources");
              setProjectLoad({ generation, status: "loaded" });
              return;
            }
          }
        } else captureExpiry.clear();
      }
      const draft = expiredDraft.current;
      if (draft?.userId === sessionUserId) {
        const result: AdmissionRead = loaded.some(
          (project) => project.id === draft.projectId,
        )
          ? retained?.scope.projectId === draft.projectId && retainedAdmission
            ? retainedAdmission
            : await readOwnAdmission(draft.projectId, sessionUserId)
          : { status: "denied" };
        if (!active()) return;
        if (
          expiredDraft.current === draft &&
          (result.status === "unavailable" ||
            (result.status === "admitted" &&
              sameAdmission(draft, result.membership)))
        ) {
          // Retain the draft's request privately until the current admission
          // is verified. A transient read must not turn into draft deletion.
          setAdmission(
            result.status === "admitted"
              ? { generation, membership: result.membership, role: result.role }
              : undefined,
          );
          setAdmissionFailure(
            result.status === "unavailable"
              ? {
                  generation,
                  projectId: draft.projectId,
                  userId: sessionUserId,
                }
              : undefined,
          );
          renewalSelection.current = "";
          currentSettingsProject.current = draft.projectId;
          setProjectId(draft.projectId);
          setUrl(draft.request.canonicalUrl);
          setVideoId(draft.request.videoId);
          setLoadRequest(draft.request);
          setProjectLoad({ generation, status: "loaded" });
          return;
        }
        // Access was revoked: never restore the private selection into
        // another project.
        if (expiredDraft.current === draft) expiredDraft.current = undefined;
      }
      if (
        retained &&
        readmittedProjectExpiry.current?.generation === generation &&
        retainedAdmission?.status === "admitted"
      ) {
        renewalSelection.current = "";
        currentSettingsProject.current = retained.scope.projectId;
        setProjectId(retained.scope.projectId);
        setAdmission({
          generation,
          membership: retainedAdmission.membership,
          role: retainedAdmission.role,
        });
        setAdmissionFailure(undefined);
        setResearchTab(retained.tab);
        setProjectLoad({ generation, status: "loaded" });
        return;
      }
      // An empty selection is explicit Home intent. Only a same-account
      // renewal may restore a previously selected project, after admission.
      const previous = currentSettingsProject.current;
      const restored = renewalSelection.current;
      renewalSelection.current = "";
      const next = projectAfterList(
        loaded,
        previous,
        restored,
        explicitFixture,
      );
      if (next !== previous) {
        setAdmission(undefined);
        currentSettingsProject.current = next;
        latestTranscriptScope.current = "";
        latestActionScope.current = "";
        selectedScope.current = undefined;
        homeOpen.current++;
        setProjectId(next);
      }
      const retired = previous || restored;
      if (!next && retired) {
        setLoadRequest(undefined);
        setResolvedTranscript(undefined);
        setSelection(undefined);
        setVideoId(undefined);
        setUrl("");
        setResearchTab("sources");
        setSourceReceipt(undefined);
        setTabCounts(undefined);
        setClipActionMessage(undefined);
        setReusedImmediateSource(undefined);
        setReloadNotice(undefined);
        const nextUrl = new URL(window.location.href);
        if (projectInAddress(nextUrl)) nextUrl.pathname = "/";
        nextUrl.searchParams.delete("projectId");
        nextUrl.searchParams.delete("sourceId");
        window.history.replaceState(
          {},
          "",
          nextUrl.pathname + nextUrl.search + nextUrl.hash,
        );
        if (bulkDraft.current?.projectId === retired)
          bulkDraft.current = undefined;
        if (modalBulkDraft.current?.projectId === retired)
          modalBulkDraft.current = undefined;
        void explainLeaving(retired, leaving, true);
      }
      setProjectLoad({ generation, status: "loaded" });
    } catch {
      if (active()) setProjectLoad({ generation, status: "failed" });
    }
  }, [
    accountScope,
    generation,
    sessionUserId,
    accountRequest,
    readOwnAdmission,
    captureExpiry,
    explainLeaving,
  ]);
  // The address always names the open project, so a bookmark, a reload or the
  // other mode's address opens the same one. Signed out, it keeps the way back.
  const openSourceId =
    sourceReceipt?.projectId === projectId ? sourceReceipt.sourceId : undefined;
  useEffect(() => {
    if (!browserMode || explicitFixture || !sessionUserId) return;
    if (projectId) {
      const next =
        libraryAddressIntent?.projectId === projectId &&
        researchTab === "library"
          ? libraryAddress(libraryAddressIntent)
          : projectAddress(projectId, openSourceId);
      if (window.location.pathname + window.location.search !== next)
        window.history.replaceState({}, "", next);
    } else if (projectInAddress(window.location))
      window.history.replaceState({}, "", "/");
  }, [
    projectId,
    openSourceId,
    sessionUserId,
    libraryAddressIntent,
    researchTab,
  ]);
  useEffect(() => {
    if (browserMode && !linkedBootstrapOwned) void refreshAccountProjects();
    return () => {
      projectRead.current++;
    };
  }, [refreshAccountProjects, linkedBootstrapOwned]);
  const linkedAdministrator = Boolean(
    projects.find((project) => project.id === linkedProjectId)
      ?.administratorAccess,
  );
  const linkedScope = useMemo<ProjectAccessScope | undefined>(
    () =>
      linkedProjectId && sessionUserId && authorization
        ? {
            projectId: linkedProjectId,
            userId: sessionUserId,
            administrator: linkedAdministrator,
          }
        : undefined,
    [
      linkedProjectId,
      sessionUserId,
      authorization,
      csrfToken,
      linkedRetry,
      linkedAdministrator,
    ],
  );
  const latestLinkedScope = useRef(linkedScope);
  latestLinkedScope.current = linkedScope;
  const [linkedList, setLinkedList] = useState<{
    scope: ProjectAccessScope;
    status: "loaded" | "unknown";
  }>();
  const membershipAccess = useProjectAccess(linkedScope, {
    authorization,
    csrfToken,
    onUnavailable: (reason?: AccountFailure) => {
      if (latestLinkedScope.current === linkedScope) loseSession(reason);
    },
  });
  useEffect(() => {
    if (!linkedScope) return;
    const controller = new AbortController();
    const active = () =>
      !controller.signal.aborted && latestLinkedScope.current === linkedScope;
    void (async () => {
      try {
        const read = async (path: string): Promise<unknown> => {
          const response = await cloudFetch(
            "/cloud-api" + path,
            {
              signal: controller.signal,
              headers: { accept: "application/json" },
            },
            {
              authorization,
              csrfToken,
              onUnavailable: (reason?: AccountFailure) => {
                if (active()) loseSession(reason);
              },
            },
          );
          if (!response.ok) throw new Error("Unable to load projects.");
          return response.json();
        };
        const loaded = await withArchived(
          ProjectSummarySchema.array().parse(await read("/api/projects")),
          linkedScope.projectId,
          () => read("/api/projects?state=archived"),
        );
        if (!active()) return;
        latestProjects.current = loaded;
        setProjects(loaded);
        setProjectLoad({ generation, status: "loaded" });
        setLinkedList({ scope: linkedScope, status: "loaded" });
      } catch {
        if (active()) setLinkedList({ scope: linkedScope, status: "unknown" });
      }
    })();
    return () => controller.abort();
  }, [linkedScope, authorization, csrfToken, loseSession, generation]);
  const projectAccess = linkedScope
    ? linkedProjectAccess(
        membershipAccess,
        linkedList?.scope === linkedScope ? linkedList.status : "pending",
        projects.some((project) => project.id === linkedScope.projectId),
      )
    : "unknown";
  useLayoutEffect(() => {
    if (projectAccess === "denied") help.dismiss();
  }, [projectAccess]);
  const unresolvedLinkedProject = Boolean(
    linkedProjectId && projectAccess !== "member",
  );
  // The loading page has no account menu. A check still unanswered after a
  // while adds Sign out to it; the page itself stays.
  const accessPending = Boolean(
    unresolvedLinkedProject && projectAccess === "pending",
  );
  const [accessSlow, setAccessSlow] = useState(false);
  useEffect(() => {
    if (!accessPending) return;
    const timer = window.setTimeout(() => setAccessSlow(true), ACCESS_QUIET_MS);
    return () => {
      window.clearTimeout(timer);
      setAccessSlow(false);
    };
  }, [accessPending]);
  // A reopened project has no source link to keep. Once access is confirmed
  // it is the same as a project opened from Projects.
  useEffect(() => {
    if (!linkedProjectId || sourceReceipt || projectAccess !== "member") return;
    setLinkedProjectId(undefined);
    setLinkedBootstrapOwned(false);
  }, [linkedProjectId, sourceReceipt, projectAccess]);
  // The page stayed open while the sign-in could not be confirmed. Check its
  // project access again, and finish whatever failed to load meanwhile.
  const wasPaused = useRef(false);
  useEffect(() => {
    const recovered = wasPaused.current && !signInPaused;
    wasPaused.current = signInPaused;
    if (!recovered) return;
    // What failed meanwhile is read again now, not at its next turn.
    setReadAgain((value) => value + 1);
    if (linkedScope && projectAccess === "unknown")
      setLinkedRetry((value) => value + 1);
    else if (
      projectLoad?.status === "failed" ||
      (sessionUserId &&
        admissionUnavailable &&
        captureExpiry.projectFor(sessionUserId) === projectId)
    )
      void refreshAccountProjects();
    else setAdmissionRetry((value) => value + 1);
  }, [
    signInPaused,
    linkedScope,
    projectAccess,
    projectLoad,
    sessionUserId,
    admissionUnavailable,
    captureExpiry,
    projectId,
    refreshAccountProjects,
  ]);
  // A draft belongs to the admission observed before it was authored, not
  // just the project ID or a mutable role version. Re-read on list refresh
  // and cookie renewal, including URL bootstrap and header switches.
  const admissionRef = useRef(admission);
  admissionRef.current = admission;
  useEffect(() => {
    if (
      !browserMode ||
      explicitFixture ||
      !sessionUserId ||
      !projectId ||
      unresolvedLinkedProject ||
      pendingProjectExpiry.current?.scope.projectId === projectId
    )
      return;
    const controller = new AbortController();
    const navigation = homeOpen.current;
    const active = () =>
      !controller.signal.aborted &&
      accountScope.current(generation) &&
      homeOpen.current === navigation &&
      currentSettingsProject.current === projectId;
    void (async () => {
      const result = await readEntry(
        projectId,
        sessionUserId,
        controller.signal,
      );
      if (!active()) return;
      const captureListed = latestProjects.current.find(
        (project) => project.id === projectId,
      );
      if (
        result.status === "unavailable" ||
        (captureExpiry.projectFor(sessionUserId) === projectId &&
          result.status === "admitted" &&
          result.role !== "viewer" &&
          result.role !== captureListed?.currentUserRole)
      ) {
        // Quarantine rather than erase: a subsequent same-epoch read can
        // release the original selection and draft, never a different grant.
        captureExpiry.quarantine(generation, sessionUserId);
        // The kept draft wins over reopening the clip's saved range.
        setSourceTarget(undefined);
        activeAdmissionRef.current = undefined;
        activeEntryRef.current = undefined;
        latestActionScope.current = "";
        setAdmissionFailure({ generation, projectId, userId: sessionUserId });
        setClipActionBusy(false);
        playerRef.current?.pause();
        return;
      }
      const fresh =
        result.status === "admitted" ? result.membership : undefined;
      if (!fresh || (result.status === "admitted" && result.role === "viewer"))
        accountDrafts.current?.projects.delete(projectId);
      const previous = admissionRef.current?.membership;
      const saved = expiredDraft.current;
      const nextEntry = researchEntry(result, generation);
      const priorVisit = admissionRef.current?.visit;
      const changed =
        Boolean(
          priorVisit?.projectId === projectId &&
          priorVisit.userId === sessionUserId &&
          !nextEntry?.visit,
        ) ||
        [previous, saved].some(
          (entry) =>
            entry?.projectId === projectId &&
            entry.userId === sessionUserId &&
            !sameAdmission(entry, fresh),
        );
      for (const ref of [bulkDraft, modalBulkDraft, expiredDraft]) {
        if (
          ref.current?.projectId === projectId &&
          !sameAdmission(ref.current, fresh)
        )
          ref.current = undefined;
      }
      if (!fresh || (result.status === "admitted" && result.role === "viewer"))
        captureExpiry.clear();
      if (changed) {
        // Retire old transcript hydration, command ID and mounted private
        // workspace before exposing the new admission.
        currentDraft.current = undefined;
        openFreshProject(projectId);
      }
      if (
        !changed &&
        result.status === "admitted" &&
        captureExpiry.projectFor(sessionUserId) === projectId
      ) {
        const listed = latestProjects.current.find(
          (project) => project.id === projectId,
        );
        const receipt = captureExpiry.admit(
          generation,
          sessionUserId,
          projectId,
          result.role !== "viewer" && result.role === listed?.currentUserRole,
          result.membership.admissionEpoch,
        );
        if (receipt) {
          latestCaptureReceipt.current = receipt;
          setSourceReceipt(receipt);
          setResearchTab("sources");
        }
      }
      const observed = admissionRef.current;
      const unchangedActiveAdmission =
        !changed &&
        activeEntryRef.current === observed &&
        sameResearchEntry(observed, nextEntry);
      // Retire the scope on denial, change of role, membership, or account.
      if (!unchangedActiveAdmission) {
        activeAdmissionRef.current = undefined;
        activeEntryRef.current = undefined;
        setAdmission(nextEntry);
      }
      setAdmissionFailure(
        nextEntry
          ? undefined
          : { generation, projectId, userId: sessionUserId },
      );
    })();
    return () => controller.abort();
  }, [
    generation,
    projectId,
    sessionUserId,
    readEntry,
    projectLoad,
    unresolvedLinkedProject,
    admissionRetry,
    captureExpiry,
  ]);
  const [creatingProject, setCreatingProject] = useState(false);
  const [newProjectName, setNewProjectName] = useState("");
  const [newProjectDescription, setNewProjectDescription] = useState("");
  const [projectBusy, setProjectBusy] = useState(false);
  const [projectMessage, setProjectMessage] = useState<string>();
  const [clipNotes, setClipNotes] = useState("");
  const [clipTags, setClipTags] = useState("");
  const [selectionCommandId, setSelectionCommandId] = useState(() =>
    crypto.randomUUID(),
  );
  const [clipActionBusy, setClipActionBusy] = useState(false);
  const [clipActionMessage, setClipActionMessage] = useState<string>();
  const [loggedClipId, setLoggedClipId] = useState<string>();
  const [loggedExportRequestId, setLoggedExportRequestId] = useState<string>();
  const [exportOnlyRequestId, setExportOnlyRequestId] = useState<string>();
  const [exportContainer, setExportContainer] = useState<"mp4" | "mov" | "mkv">(
    "mp4",
  );
  const [exportVideoCodec, setExportVideoCodec] = useState<
    "h264" | "hevc" | "prores"
  >("h264");
  const [exportCrf, setExportCrf] = useState(20);
  const [exportMaxWidth, setExportMaxWidth] = useState(1_920);
  const [exportFrameRate, setExportFrameRate] = useState<
    "source" | "23.976" | "24" | "25" | "29.97" | "30"
  >("source");
  const [exportAudioBitrate, setExportAudioBitrate] = useState(192);
  const [confirmedSourceRights, setConfirmedSourceRights] = useState<{
    scope: string;
    snapshot: ReturnType<typeof exportSourceRights>;
  }>();
  // A confirmation belongs to the exact source and selected export range.
  const sourceRightsScope =
    videoId && selection
      ? JSON.stringify([
          projectId,
          videoId,
          selectionCommandId,
          selection.exportStartMs,
          selection.exportEndMs,
        ])
      : undefined;
  const sourceRights =
    confirmedSourceRights?.scope === sourceRightsScope
      ? confirmedSourceRights?.snapshot
      : undefined;
  const sourceRightsConfirmed = sourceRights !== undefined;

  useEffect(() => {
    setConfirmedSourceRights(undefined);
  }, [sourceRightsScope]);
  const [omitEnglishSubtitles, setOmitEnglishSubtitles] = useState(false);
  const [embedEnglishSubtitles, setEmbedEnglishSubtitles] = useState(false);
  const playerRef = useRef<YouTubePlayerHandle>(null);
  const hosted = browserMode && !explicitFixture;
  const videoScope = JSON.stringify([
    generation,
    loadRequest?.videoId,
    projectId,
    authorization,
    browserMode && session?.authenticated ? session.user?.id : undefined,
    knownAdmission?.admissionEpoch,
    knownEntry?.visit ? "administrator-visit" : undefined,
  ]);
  const transcriptScope = JSON.stringify([
    videoScope,
    loadRequest?.id,
    hosted ? csrfToken : undefined,
  ]);
  const latestTranscriptScope = useRef(transcriptScope);
  latestTranscriptScope.current = transcriptScope;
  const actionScope = JSON.stringify([transcriptScope, selectionCommandId]);
  const latestActionScope = useRef(actionScope);
  latestActionScope.current = hosted && !activeEntry ? "" : actionScope;
  const selectedScope = useRef<string | undefined>(undefined);
  const published =
    resolvedTranscript?.scope === transcriptScope
      ? resolvedTranscript?.published
      : undefined;
  const loggingTracks = published ? hostedLoggingTracks(published) : undefined;
  useEffect(() => {
    if (!hosted) return;
    selectedScope.current = undefined;
    setSelection(undefined);
    setSelectionError(undefined);
    setPreviewingSelection(false);
    setLoggedClipId(undefined);
    setLoggedExportRequestId(undefined);
    setClipActionBusy(false);
    setClipActionMessage(undefined);
    setClipNotes("");
    setClipTags("");
    setSelectionCommandId(crypto.randomUUID());
  }, [hosted, transcriptScope]);
  const transcript = useMemo(() => {
    if (explicitFixture && videoId === demoVideoId) {
      const fixture = timedCaptionDemo
        ? autoWordTimedFixture
        : transcriptFixture;
      return normalizeTranscriptFixture({
        ...fixture,
        track: { ...fixture.track, videoId: demoVideoId },
      });
    }
    return resolvedTranscript &&
      loadRequest &&
      resolvedTranscript.requestId === loadRequest.id &&
      resolvedTranscript.projectId === projectId &&
      resolvedTranscript.scope === transcriptScope
      ? resolvedTranscript.transcript
      : undefined;
  }, [videoId, loadRequest, resolvedTranscript, projectId, transcriptScope]);

  const resolvedTranscriptScope = useRef(resolvedTranscript?.scope);
  resolvedTranscriptScope.current = resolvedTranscript?.scope;
  useEffect(() => {
    if (
      !loadRequest ||
      explicitFixture ||
      unresolvedLinkedProject ||
      (hosted &&
        (!activeEntry || resolvedTranscriptScope.current === transcriptScope))
    )
      return;
    if (!authorization || !projectId) {
      setTranscriptStatus(
        "Connect and choose a project to load its transcript.",
      );
      return;
    }
    const controller = new AbortController();
    let canceled = false;
    const active = () =>
      !canceled &&
      !controller.signal.aborted &&
      latestTranscriptScope.current === transcriptScope;
    const auth = {
      authorization,
      csrfToken,
      onUnavailable: browserMode
        ? (reason?: AccountFailure) => {
            if (active()) loseSession(reason);
          }
        : managedResearch
          ? () => {
              if (active()) loseManagedConnection();
            }
          : undefined,
    };
    const requestJson = async (path: string, init: RequestInit = {}) => {
      const response = await cloudFetch(
        path,
        { ...init, signal: controller.signal },
        auth,
      );
      if (!response.ok) throw new Error("Research request failed.");
      return (await response.json()) as unknown;
    };
    const readBatch = (payload: unknown, expectedBatchId?: string) => {
      const batch = CreateTranscriptionBatchResponseSchema.parse(payload);
      const item = batch.items[0];
      if (
        batch.batch.projectId !== projectId ||
        (expectedBatchId && batch.batch.id !== expectedBatchId) ||
        batch.items.length !== 1 ||
        !item ||
        item.batchId !== batch.batch.id ||
        item.youtubeVideoId !== loadRequest.videoId
      )
        throw new Error("Batch identity mismatch.");
      return { batch, item };
    };
    async function hydrate() {
      try {
        setResolvedTranscript(undefined);
        if (browserMode) {
          setTranscriptStatus("Opening the published transcript.");
          const response = await cloudFetch(
            `/cloud-api/api/projects/${projectId}/transcripts/clip-evidence/${loadRequest!.videoId}`,
            { signal: controller.signal },
            auth,
          );
          if (!active()) return;
          if (response.status === 404) {
            setTranscriptStatus(
              "This project has no published English transcript for this video.",
            );
            return;
          }
          if (!response.ok) throw new Error("Research request failed.");
          const published = PublishedClipEvidenceTracksSchema.parse(
            await response.json(),
          );
          const transcript =
            hostedLoggingTracks(published)?.display ?? published.english;
          if (
            published.english.track.videoId !== loadRequest!.videoId ||
            published.english.track.kind !== "english" ||
            !languagesEquivalent(published.english.track.language, "en") ||
            transcript.track.videoId !== loadRequest!.videoId
          )
            throw new Error("Published transcript identity mismatch.");
          if (active()) {
            setResolvedTranscript({
              requestId: loadRequest!.id,
              projectId,
              transcript,
              scope: transcriptScope,
              published,
            });
            setTranscriptStatus(
              hostedLoggingTracks(published)
                ? "Verified published transcript ready."
                : "English transcript available for review. Logging needs the native and required preferred-language tracks. Use the desktop app for this video.",
            );
          }
          return;
        }
        setTranscriptStatus("Submitting the video for transcript review.");
        const initial = readBatch(
          await requestJson(
            `/cloud-api/api/projects/${projectId}/transcription-batches`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(
                immediateBatchRequest(loadRequest!.canonicalUrl),
              ),
            },
          ),
        );
        const reusedId = reusedBatchSource(
          projectId,
          initial.batch.batch,
          initial.item,
        );
        if (active() && reusedId)
          setReusedImmediateSource({
            scope: transcriptScope,
            sourceId: reusedId,
          });
        let item = initial.item;
        while (active()) {
          const progress = immediateProgress(item);
          if (progress.kind === "failed") {
            setTranscriptStatus(progress.message);
            return;
          }
          if (progress.kind === "ready") {
            if (progress.youtubeVideoId !== loadRequest!.videoId)
              throw new Error("Ready video identity mismatch.");
            setTranscriptStatus("Opening the verified transcript.");
            const payload = await requestJson(
              `/local-agent/api/projects/${projectId}/videos/${progress.catalogVideoId}/transcript`,
            );
            const verified = verifiedEnglishTranscript(payload, {
              youtubeVideoId: loadRequest!.videoId,
              transcriptVersionId: progress.transcriptVersionId,
            });
            if (active()) {
              setResolvedTranscript({
                requestId: loadRequest!.id,
                projectId,
                transcript: verified,
                scope: transcriptScope,
              });
              setTranscriptStatus("Verified English transcript ready.");
            }
            return;
          }
          setTranscriptStatus(progress.message);
          await new Promise((resolve) => window.setTimeout(resolve, 1_000));
          if (!active()) return;
          item = readBatch(
            await requestJson(
              `/cloud-api/api/projects/${projectId}/transcription-batches/${initial.batch.batch.id}`,
            ),
            initial.batch.batch.id,
          ).item;
        }
      } catch {
        if (active())
          setTranscriptStatus(
            browserMode
              ? "Unable to open the published transcript. Check project access and retry."
              : "Unable to load a verified transcript. Check the local Research service and retry.",
          );
      }
    }
    // Avoid StrictMode's throwaway effect creating a duplicate batch POST.
    const start = window.setTimeout(() => void hydrate(), 0);
    return () => {
      canceled = true;
      window.clearTimeout(start);
      controller.abort();
    };
  }, [
    loadRequest,
    projectId,
    authorization,
    csrfToken,
    transcriptScope,
    unresolvedLinkedProject,
    activeAdmission?.admissionEpoch,
    activeEntry?.visit,
  ]);
  currentDraft.current =
    hosted &&
    knownAdmission &&
    loadRequest &&
    transcript &&
    selection &&
    selectedScope.current === transcriptScope &&
    !loggedClipId
      ? {
          ...knownAdmission,
          request: loadRequest,
          selection,
          transcriptHash: transcript.track.contentSha256,
          notes: clipNotes,
          tags: clipTags,
          commandId: selectionCommandId,
        }
      : undefined;

  useEffect(() => {
    const draft = expiredDraft.current;
    if (
      !draft ||
      !sessionUserId ||
      projectLoad?.generation !== generation ||
      projectLoad.status !== "loaded"
    )
      return;
    if (
      draft.userId !== sessionUserId ||
      draft.projectId !== projectId ||
      draft.request.id !== loadRequest?.id
    ) {
      expiredDraft.current = undefined;
      return;
    }
    if (!activeAdmission) return;
    if (!sameAdmission(draft, activeAdmission)) {
      expiredDraft.current = undefined;
      return;
    }
    if (!transcript) return;
    expiredDraft.current = undefined;
    if (
      transcript.track.id === draft.selection.trackId &&
      transcript.track.version === draft.selection.transcriptVersion &&
      transcript.track.contentSha256 === draft.transcriptHash
    ) {
      selectedScope.current = transcriptScope;
      setSelection(draft.selection);
      setClipNotes(draft.notes);
      setClipTags(draft.tags);
      setSelectionCommandId(draft.commandId);
    } else {
      // A newer published transcript must not inherit an old exact range.
      setReloadNotice({
        scope: videoScope,
        message:
          "Published clip evidence changed. Reselect the range after the transcript reloads.",
        notes: draft.notes,
        tags: draft.tags,
      });
    }
  }, [
    sessionUserId,
    projectId,
    projectLoad,
    generation,
    transcript,
    loadRequest,
    transcriptScope,
    videoScope,
    activeAdmission,
  ]);

  const hasDerivedCaptionEnds =
    transcript?.track.source === "youtube-auto" &&
    transcript.tokens.some((token) => token.endTiming === "derived");
  const visibleSegments = useMemo(
    () => searchTranscript(transcript?.segments ?? [], query),
    [query, transcript],
  );
  const activeSegment = transcript
    ? segmentAtTime(
        transcript.segments,
        currentMs,
        allowsOverlappingCueTiming(transcript.track),
      )
    : undefined;
  const timedTokens = useMemo(
    () => timedTranscriptTokens(transcript?.tokens ?? []),
    [transcript],
  );
  const activeToken = tokenAtTime(timedTokens, currentMs);
  const exportPreset = useMemo(
    () =>
      ExportPresetSnapshotSchema.parse({
        presetVersion: 1,
        name: "Editing MP4",
        settings: {
          container: exportContainer,
          videoCodec: exportVideoCodec,
          videoRateControl: { mode: "crf", value: exportCrf },
          maxWidth: exportMaxWidth,
          frameRate: exportFrameRate,
          audioCodec: "aac",
          audioKilobitsPerSecond: exportAudioBitrate,
          omitSubtitleFilesForConfirmedEnglish: omitEnglishSubtitles,
          embedEnglishSubtitleTrack: embedEnglishSubtitles,
        },
      }),
    [
      embedEnglishSubtitles,
      exportAudioBitrate,
      exportContainer,
      exportCrf,
      exportFrameRate,
      exportMaxWidth,
      exportVideoCodec,
      omitEnglishSubtitles,
    ],
  );
  const selectedTokenIds = useMemo(() => {
    const ids = new Set<string>();
    if (!transcript || !selection?.firstTokenId || !selection.lastTokenId) {
      return ids;
    }
    const firstIndex = transcript.tokens.findIndex(
      (token) => token.id === selection.firstTokenId,
    );
    const lastIndex = transcript.tokens.findIndex(
      (token) => token.id === selection.lastTokenId,
    );
    if (firstIndex < 0 || lastIndex < 0) return ids;
    for (
      let index = Math.min(firstIndex, lastIndex);
      index <= Math.max(firstIndex, lastIndex);
      index += 1
    ) {
      ids.add(transcript.tokens[index]!.id);
    }
    return ids;
  }, [selection, transcript]);

  useEffect(() => setMatchIndex(0), [query, videoId]);

  function loadVideo() {
    loadVideoUrl(url);
  }

  function loadVideoUrl(nextUrl: string) {
    if (!accountScope.current(generation)) return;
    try {
      const normalized = normalizeYouTubeUrl(nextUrl);
      pendingTranscriptSeek.current = undefined;
      setSeekNotApplied(false);
      setVideoId(normalized.videoId);
      setLoadRequest({
        videoId: normalized.videoId,
        canonicalUrl: normalized.canonicalUrl,
        id: crypto.randomUUID(),
      });
      setResolvedTranscript(undefined);
      setTranscriptStatus("");
      setReloadNotice(undefined);
      setUrl(normalized.canonicalUrl);
      setCurrentMs(0);
      setLastSeekMs(undefined);
      setQuery("");
      setSelection(undefined);
      setSelectionError(undefined);
      setPreviewingSelection(false);
      setClipNotes("");
      setClipTags("");
      setSelectionCommandId(crypto.randomUUID());
      setClipActionBusy(false);
      setClipActionMessage(undefined);
      setLoggedClipId(undefined);
      setLoggedExportRequestId(undefined);
      setExportOnlyRequestId(undefined);
      setError(undefined);
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "Unable to load video.",
      );
    }
  }

  function changeExportBound(bound: "start" | "end", secondsText: string) {
    if (!selection || secondsText.trim() === "") return;
    const milliseconds = Math.round(Number(secondsText) * 1_000);
    try {
      const updatedSelection = updateTranscriptSelectionExportBounds(
        selection,
        {
          startMs: bound === "start" ? milliseconds : selection.exportStartMs,
          endMs: bound === "end" ? milliseconds : selection.exportEndMs,
        },
      );
      setSelection(updatedSelection);
      if (previewingSelection)
        playerRef.current?.playRange(
          updatedSelection.exportStartMs,
          updatedSelection.exportEndMs,
        );
      setSelectionError(undefined);
    } catch (caught) {
      setSelectionError(
        caught instanceof Error ? caught.message : "Invalid export bounds.",
      );
    }
  }

  function addExportHandles() {
    if (!selection) return;
    const updatedSelection = updateTranscriptSelectionExportBounds(selection, {
      startMs: Math.max(0, selection.exportStartMs - 500),
      endMs: selection.exportEndMs + 500,
    });
    setSelection(updatedSelection);
    if (previewingSelection)
      playerRef.current?.playRange(
        updatedSelection.exportStartMs,
        updatedSelection.exportEndMs,
      );
    setSelectionError(undefined);
  }

  function toggleSelectionPreview() {
    if (!selection) return;
    if (previewingSelection) {
      playerRef.current?.pause();
      setPreviewingSelection(false);
      return;
    }
    const played =
      playerRef.current?.playRange(
        selection.exportStartMs,
        selection.exportEndMs,
      ) ?? false;
    if (!played) {
      setSelectionError("The video player is not ready for preview yet.");
      return;
    }
    setPreviewingSelection(true);
    setSelectionError(undefined);
  }

  function setExportBoundFromPlayhead(bound: "start" | "end") {
    changeExportBound(bound, String(currentMs / 1_000));
  }

  async function createProjectFromSelection() {
    if (
      !canStartProjects ||
      !authorization ||
      !newProjectName.trim() ||
      !accountScope.current(generation)
    )
      return;
    const command = CreateProjectRequestSchema.safeParse({
      name: newProjectName,
      description: newProjectDescription,
    });
    if (!command.success) {
      setProjectMessage(
        command.error.issues[0]?.message ?? "Unable to validate project.",
      );
      return;
    }
    setProjectBusy(true);
    try {
      const response = await cloudFetch(
        "/cloud-api/api/projects",
        {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
          },
          body: JSON.stringify(command.data),
        },
        { authorization, csrfToken, onUnavailable: loseSession },
      );
      const payload = await response.json().catch(() => undefined);
      if (!response.ok) {
        const parsed = ApiErrorSchema.safeParse(payload);
        throw new Error(
          parsed.success
            ? parsed.data.error.message
            : "Unable to create project.",
        );
      }
      if (!accountScope.current(generation)) return;
      const project = {
        ...ProjectSchema.parse(payload),
        currentUserRole: "owner" as const,
        memberCount: 1,
      };
      setProjects((current) => [
        ...current.filter((candidate) => candidate.id !== project.id),
        project,
      ]);
      if (sourceReceipt) closeSourceReceipt();
      setProjectId(project.id);
      setNewProjectName("");
      setNewProjectDescription("");
      setCreatingProject(false);
      setProjectMessage(`Created and selected “${project.name}”.`);
    } catch (caught) {
      if (!accountScope.current(generation)) return;
      setProjectMessage(
        caught instanceof Error ? caught.message : "Unable to create project.",
      );
    } finally {
      if (accountScope.current(generation)) setProjectBusy(false);
    }
  }

  function selectedVideoSnapshot() {
    if (!videoId) return undefined;
    return {
      youtubeVideoId: videoId,
      canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
      title:
        videoId === demoVideoId
          ? "YouTube IFrame API demo"
          : `YouTube video ${videoId}`,
      ...(hosted
        ? loggingTracks
          ? { sourceLanguage: loggingTracks.original.track.language }
          : {}
        : transcript
          ? { sourceLanguage: transcript.track.language }
          : {}),
    };
  }

  async function queueClipOnly(): Promise<ClipCandidate | undefined> {
    const video = selectedVideoSnapshot();
    if (!authorization || !projectId || !video || !selection || !transcript)
      return undefined;
    if (
      hosted &&
      (!activeEntry ||
        activeEntryRef.current !== activeEntry ||
        selectedScope.current !== transcriptScope)
    )
      return undefined;
    const nativeEnglish = hostedNativeEnglishTrack(transcript);
    let evidence;
    try {
      evidence = hosted
        ? published && buildHostedPublishedEvidence(published, selection)
        : nativeEnglish && hostedClipLanguageEvidence(nativeEnglish, selection);
    } catch {
      evidence = undefined;
    }
    if (!evidence) {
      setClipActionMessage(
        "Logging needs the native-language and required preferred-language evidence. Use the desktop app for this video.",
      );
      return undefined;
    }
    setClipActionBusy(true);
    try {
      const command = CreateClipCandidateRequestSchema.safeParse({
        idempotencyKey: `queue:${selectionCommandId}`,
        video,
        selection,
        languageEvidence: evidence,
        notes: clipNotes,
        tags: clipTags
          .split(/[,\n]/u)
          .map((tag) => tag.trim())
          .filter(Boolean),
      });
      if (!command.success) {
        throw new Error(
          command.error.issues[0]?.message ?? "Unable to validate clip.",
        );
      }
      const body =
        hosted && published
          ? CreateHostedClipCandidateRequestSchema.parse({
              clip: command.data,
              transcriptVersionId: published.transcriptVersionId,
              ...(published.preferredTranslationVersionId
                ? {
                    preferredTranslationVersionId:
                      published.preferredTranslationVersionId,
                  }
                : {}),
            })
          : command.data;
      const response = await cloudFetch(
        `/cloud-api/api/projects/${projectId}/clips${hosted ? "/hosted" : ""}`,
        {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        },
        {
          authorization,
          csrfToken,
          onUnavailable: (reason?: AccountFailure) => {
            if (latestActionScope.current === actionScope) loseSession(reason);
          },
        },
      );
      const payload = await response.json().catch(() => undefined);
      if (latestActionScope.current !== actionScope) return undefined;
      const apiError = ApiErrorSchema.safeParse(payload);
      if (
        hosted &&
        response.status === 409 &&
        apiError.success &&
        apiError.data.error.code === "conflict"
      ) {
        setReloadNotice({
          scope: videoScope,
          message:
            "Published clip evidence changed. Reselect the range after the transcript reloads.",
          notes: clipNotes,
          tags: clipTags,
        });
        setResolvedTranscript(undefined);
        setSelection(undefined);
        selectedScope.current = undefined;
        setLoadRequest((current) =>
          current ? { ...current, id: crypto.randomUUID() } : current,
        );
        return undefined;
      }
      if (!response.ok) {
        const parsed = ApiErrorSchema.safeParse(payload);
        throw new Error(
          parsed.success ? parsed.data.error.message : "Unable to log clip.",
        );
      }
      const clip = ClipCandidateSchema.parse(payload);
      setLoggedClipId(clip.id);
      setClipActionMessage(
        `Logged to ${projects.find((project) => project.id === projectId)?.name ?? "the selected project"}. No export was requested.`,
      );
      return clip;
    } catch (caught) {
      if (latestActionScope.current !== actionScope) return undefined;
      setClipActionMessage(
        caught instanceof Error ? caught.message : "Unable to log clip.",
      );
      return undefined;
    } finally {
      if (latestActionScope.current === actionScope) setClipActionBusy(false);
    }
  }

  async function requestLoggedExport() {
    if (
      !authorization ||
      !projectId ||
      !selection ||
      !sourceRights ||
      sourceRights.youtubeVideoId !== videoId
    )
      return;
    const clipId =
      loggedClipId ?? (await queueClipOnly().then((clip) => clip?.id));
    if (!clipId || latestActionScope.current !== actionScope) return;
    const command = CreateClipExportRequestSchema.safeParse({
      idempotencyKey: `logged-export:${selectionCommandId}`,
      sourceLanguageClass: hosted
        ? loggingTracks
          ? languagesEquivalent(loggingTracks.original.track.language, "en")
            ? "confirmed_english"
            : "foreign"
          : "unknown"
        : "confirmed_english",
      preset: exportPreset,
      sourceRights,
    });
    if (!command.success) {
      setClipActionMessage(
        `Clip logged, but export could not be queued: ${command.error.issues[0]?.message ?? "invalid export request."}`,
      );
      return;
    }
    setClipActionBusy(true);
    try {
      const response = await cloudFetch(
        `/cloud-api/api/projects/${projectId}/clips/${clipId}/exports`,
        {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
          },
          body: JSON.stringify(command.data),
        },
        {
          authorization,
          csrfToken,
          onUnavailable: (reason?: AccountFailure) => {
            if (latestActionScope.current === actionScope) loseSession(reason);
          },
        },
      );
      const payload = await response.json().catch(() => undefined);
      if (latestActionScope.current !== actionScope) return;
      if (!response.ok) {
        const parsed = ApiErrorSchema.safeParse(payload);
        throw new Error(
          parsed.success
            ? `Clip logged, but export could not be queued: ${parsed.data.error.message}`
            : "Clip logged, but export could not be queued.",
        );
      }
      const exportRequest = ExportRequestSchema.parse(payload);
      setLoggedExportRequestId(exportRequest.id);
      setClipActionMessage(
        `Logged to ${projects.find((project) => project.id === projectId)?.name ?? "the selected project"} and queued an export with the ${exportRequest.preset.name} snapshot.`,
      );
    } catch (caught) {
      if (latestActionScope.current !== actionScope) return;
      setClipActionMessage(
        caught instanceof Error
          ? caught.message
          : "Clip logged, but export could not be queued.",
      );
    } finally {
      if (latestActionScope.current === actionScope) setClipActionBusy(false);
    }
  }

  async function requestExportOnly() {
    const video = selectedVideoSnapshot();
    if (
      browserMode ||
      !video ||
      !selection ||
      sourceRights?.youtubeVideoId !== video.youtubeVideoId
    )
      return;
    const command = CreateExportOnlyRequestSchema.safeParse({
      idempotencyKey: `export-only:${selectionCommandId}`,
      video,
      selection,
      sourceLanguageClass: "confirmed_english",
      preset: exportPreset,
      sourceRights,
    });
    if (!command.success) {
      setClipActionMessage(
        command.error.issues[0]?.message ?? "Unable to validate export.",
      );
      return;
    }
    setClipActionBusy(true);
    try {
      const response = await fetch("/local-agent/api/exports", {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
        },
        body: JSON.stringify(command.data),
      });
      const payload = await response.json().catch(() => undefined);
      if (!response.ok) {
        const parsed = ApiErrorSchema.safeParse(payload);
        throw new Error(
          parsed.success
            ? parsed.data.error.message
            : "Unable to queue local export.",
        );
      }
      const exportRequest = ExportRequestSchema.parse(payload);
      setExportOnlyRequestId(exportRequest.id);
      setClipActionMessage(
        `Queued a local export-only job with the ${exportRequest.preset.name} snapshot. Nothing was added to a project.`,
      );
    } catch (caught) {
      setClipActionMessage(
        caught instanceof Error
          ? caught.message
          : "Unable to queue local export.",
      );
    } finally {
      setClipActionBusy(false);
    }
  }

  async function copySelectionText() {
    if (
      !selection ||
      !accountScope.current(generation) ||
      (hosted && (!activeEntry || activeEntryRef.current !== activeEntry))
    )
      return;
    try {
      await navigator.clipboard.writeText(selection.text);
      if (!accountScope.current(generation)) return;
      setClipActionMessage("Copied the selected transcript text.");
    } catch {
      if (accountScope.current(generation))
        setClipActionMessage("The browser could not copy the selection.");
    }
  }

  const replayTranscriptSeek = useCallback(() => {
    const pending = pendingTranscriptSeek.current;
    pendingTranscriptSeek.current = undefined;
    if (!pending || pending.videoId !== videoId) return;
    const player = playerRef.current;
    if (!player?.seekTo(pending.startMs)) return;
    setSeekNotApplied(false);
    if (pending.play) player.play();
  }, [videoId]);

  function requestTranscriptSeek(
    startMs: number,
    precision: TranscriptSeekPrecision,
    play: boolean,
  ) {
    const player = playerRef.current;
    const applied = player?.seekTo(startMs) ?? false;
    // The player reports time only when it accepts the seek. Until then keep
    // the actual playback position and retain just this video's latest request.
    pendingTranscriptSeek.current =
      !applied && videoId ? { videoId, startMs, play } : undefined;
    setSeekNotApplied(!applied);
    setLastSeekMs(startMs);
    setLastSeekPrecision(precision);
    if (applied && play) player?.play();
  }

  function seekTo(startMs: number, precision: TranscriptSeekPrecision = "cue") {
    requestTranscriptSeek(startMs, precision, false);
  }

  function playFromToken(startMs: number, precision: TranscriptSeekPrecision) {
    requestTranscriptSeek(startMs, precision, true);
  }

  const [lastSeekPrecision, setLastSeekPrecision] =
    useState<TranscriptSeekPrecision>("cue");

  function moveMatch(direction: 1 | -1) {
    if (visibleSegments.length === 0) return;
    const next =
      (matchIndex + direction + visibleSegments.length) %
      visibleSegments.length;
    setMatchIndex(next);
    seekTo(visibleSegments[next]!.startMs, "cue");
  }

  const activeProject =
    authorization && !unresolvedLinkedProject
      ? projects.find((project) => project.id === projectId)
      : undefined;
  useEffect(() => {
    if (
      libraryAddressIntent &&
      (projectId !== libraryAddressIntent.projectId ||
        (activeProject?.id === libraryAddressIntent.projectId &&
          activeProject.state !== undefined))
    )
      clearLibraryAddress();
  }, [libraryAddressIntent, activeProject, projectId, clearLibraryAddress]);
  const handoff = useSourceBatchHandoff(
    projectId,
    authorization,
    csrfToken,
    Boolean(
      activeProject &&
      (!("currentUserRole" in activeProject) ||
        activeProject.currentUserRole !== "viewer"),
    ),
  );
  const bulkAddRequest = 0;
  const activeReceipt =
    sourceReceipt?.projectId === projectId ? sourceReceipt : undefined;
  const onUnavailable = managedResearch ? loseManagedConnection : loseSession;
  const requestAdmissionEpoch = activeAdmission?.admissionEpoch;
  const requestAdmissionRole = activeEntry?.role;
  const listedProjectRole = activeProject?.currentUserRole;
  const roleMismatch = Boolean(
    browserMode &&
    requestAdmissionRole &&
    listedProjectRole &&
    requestAdmissionRole !== listedProjectRole,
  );
  useEffect(() => {
    // The membership check can finish after the list was loaded. Read the
    // list again so the two independent role checks can agree.
    if (roleMismatch) void refreshAccountProjects();
  }, [
    roleMismatch,
    projectId,
    requestAdmissionRole,
    listedProjectRole,
    refreshAccountProjects,
  ]);
  const parked = accountDrafts.current?.projects;
  const projectDraftRegistry = useMemo(() => {
    if (!browserMode)
      return projectId && authorization
        ? new ProjectDraftRegistry()
        : undefined;
    if (!activeAdmission) return;
    const returning = parked?.get(projectId);
    const recovered = readmittedProjectExpiry.current;
    const registry = new ProjectDraftRegistry(
      recovered?.generation === generation &&
        sameAdmission(recovered.scope, activeAdmission)
        ? recovered.drafts
        : returning &&
            sameAdmission(returning.scope, activeAdmission) &&
            requestAdmissionRole !== "viewer" &&
            requestAdmissionRole === listedProjectRole
          ? returning.drafts
          : undefined,
    );
    if (!canEditSourceCaptions(requestAdmissionRole))
      registry.consume(DESCRIPTION_SAVE_DRAFT);
    return registry;
    // Identity/epoch/role, not the membership response object, define the owner.
  }, [
    generation,
    projectId,
    sessionUserId,
    requestAdmissionEpoch,
    requestAdmissionRole,
    listedProjectRole,
    authorization,
    managedCsrf,
  ]);
  // The legacy transcript editor already handles selection recovery on
  // sign-in. Advertise only the unsaved fields to the common leave guard.
  useLayoutEffect(() => {
    if (selection && !loggedClipId && (clipNotes || clipTags))
      return projectDraftRegistry?.bind(
        "transcript:metadata",
        { clipNotes, clipTags },
        "Clip draft",
      );
  }, [projectDraftRegistry, selection, loggedClipId, clipNotes, clipTags]);
  useDraftWarning(
    projectDraftRegistry,
    projectDraftLabels(pendingProjectExpiry.current?.drafts).length > 0 ||
      Array.from(parked?.keys() ?? []).some(
        (id) =>
          id !== projectId ||
          !activeAdmission ||
          !listedProjectRole ||
          roleMismatch,
      ),
  );
  useDraftWarning(accountDrafts.current?.registry, false);
  useLayoutEffect(() => {
    if (activeAdmission && !roleMismatch && listedProjectRole)
      parked?.delete(projectId);
    if (
      projectDraftRegistry &&
      readmittedProjectExpiry.current?.generation === generation &&
      sameAdmission(readmittedProjectExpiry.current.scope, activeAdmission)
    )
      readmittedProjectExpiry.current = undefined;
  }, [projectDraftRegistry, generation, activeAdmission]);
  draftRegistryRef.current =
    projectDraftRegistry && activeAdmission
      ? { generation, scope: activeAdmission, registry: projectDraftRegistry }
      : undefined;
  const projectRequestCurrent = useCallback(
    () =>
      accountScope.current(generation) &&
      currentSettingsProject.current === projectId &&
      activeEntry !== undefined &&
      activeEntryRef.current === activeEntry &&
      admissionRef.current?.role === requestAdmissionRole &&
      listedProjectRole === requestAdmissionRole &&
      latestProjects.current.find((project) => project.id === projectId)
        ?.currentUserRole === requestAdmissionRole,
    [
      accountScope,
      generation,
      projectId,
      sessionUserId,
      activeEntry,
      requestAdmissionRole,
      listedProjectRole,
    ],
  );
  async function refreshDescriptionSummary(project: (typeof projects)[number]) {
    const navigation = homeOpen.current;
    const active = () =>
      projectRequestCurrent() && homeOpen.current === navigation;
    if (!active()) return;
    try {
      const path =
        project.state === "archived"
          ? "/api/projects?state=archived"
          : "/api/projects";
      const summaries = ProjectSummarySchema.array().parse(
        await accountRequest(path, {}, true, active),
      );
      const summary = summaries.find(({ id }) => id === project.id);
      if (
        !summary ||
        summary.currentUserRole !== requestAdmissionRole ||
        !active()
      )
        return;
      setProjects((current) =>
        active()
          ? current.map((row) =>
              row.id === summary.id && row.version <= summary.version
                ? summary
                : row,
            )
          : current,
      );
    } catch {
      // Keep the last known summary if this background read cannot finish.
    }
  }
  const hideResearchTools =
    researchTab !== "sources" || Boolean(activeProject && activeReceipt);

  // RS-DF-10 (#253): the VERA header from TL1104 r2 replaces the interim top
  // bar, Sign out line and tabs once a signed-in member has a project open.
  const frameRole =
    (activeProject &&
      "currentUserRole" in activeProject &&
      ProjectRoleSchema.safeParse(activeProject.currentUserRole).data) ||
    "owner";
  useEffect(() => {
    if (browserMode && activeProject && frameRole === "viewer")
      captureExpiry.clear();
  }, [activeProject, frameRole, captureExpiry]);
  function switchProject(nextProjectId: string) {
    const current = draftRegistryRef.current;
    if (
      current &&
      current.generation === generation &&
      sameAdmission(current.scope, activeAdmission) &&
      current.scope.userId === accountDrafts.current?.userId &&
      requestAdmissionRole &&
      requestAdmissionRole !== "viewer" &&
      requestAdmissionRole === listedProjectRole &&
      current.registry.hasUnsaved()
    ) {
      accountDrafts.current.projects.set(current.scope.projectId, {
        scope: current.scope,
        drafts: current.registry.snapshot(),
      });
    }
    openFreshProject(nextProjectId);
  }
  function openFreshProject(nextProjectId: string) {
    clearLibraryAddress();
    draftRegistryRef.current?.registry.discardPending();
    pendingProjectExpiry.current = undefined;
    readmittedProjectExpiry.current = undefined;
    if (sourceReceipt || linkedProjectId) closeSourceReceipt();
    // A header switch opens another project's workspace, not the old
    // transcript URL in that project. Never rehydrate a private
    // legacy selection or issue an implicit source request there.
    homeOpen.current++;
    setAdmission(undefined);
    activeEntryRef.current = undefined;
    activeAdmissionRef.current = undefined;
    setAdmissionFailure(undefined);
    expiredDraft.current = undefined;
    captureExpiry.clear();
    renewalSelection.current = "";
    if (nextProjectId) {
      // Returning to Home must read the mode just used in this visit.
      latestHomeState.current = undefined;
      setHomeState((previous) =>
        previous
          ? { ...previous, confirmed: undefined, settled: undefined }
          : previous,
      );
    }
    currentSettingsProject.current = nextProjectId;
    latestTranscriptScope.current = "";
    latestActionScope.current = "";
    selectedScope.current = undefined;
    playerRef.current?.pause();
    setLoadRequest(undefined);
    setResolvedTranscript(undefined);
    setVideoId(undefined);
    setUrl("");
    setQuery("");
    setTranscriptStatus("");
    setReloadNotice(undefined);
    setReusedImmediateSource(undefined);
    pendingTranscriptSeek.current = undefined;
    setLastSeekMs(undefined);
    setSeekNotApplied(false);
    setSelection(undefined);
    setSelectionError(undefined);
    setClipActionMessage(undefined);
    setClipActionBusy(false);
    setLoggedClipId(undefined);
    setLoggedExportRequestId(undefined);
    setClipNotes("");
    setClipTags("");
    setTabCounts(undefined);
    setError(undefined);
    setConfirmedSourceRights(undefined);
    setExportOnlyRequestId(undefined);
    leftRead.current++;
    setProjectLeft(undefined);
    setProjectId(nextProjectId);
  }
  /** The open project was archived or closed: back to the project list, with
   * the reason and without anything that was being typed for it (#286). */
  function leaveProject(id: string, left: ProjectLeft) {
    if (
      !accountScope.current(generation) ||
      currentSettingsProject.current !== id
    )
      return;
    help.dismiss();
    setResearchTab("sources");
    openFreshProject("");
    for (const ref of [bulkDraft, modalBulkDraft])
      if (ref.current?.projectId === id) ref.current = undefined;
    const others = latestProjects.current.filter(
      (project) => project.id !== id,
    );
    latestProjects.current = others;
    setProjects(others);
    setProjectLeft(left);
    void refreshAccountProjects();
  }
  useProjectWatch({
    projectId:
      browserMode &&
      !explicitFixture &&
      sessionUserId &&
      !unresolvedLinkedProject
        ? projectId
        : "",
    archived: activeProject?.state === "archived",
    read: async (id, signal) => {
      const answer = await accountRequest(
        `/api/projects/${encodeURIComponent(id)}/${latestProjects.current.find((row) => row.id === id)?.administratorAccess ? "research-access" : "my-membership"}`,
        { signal },
        true,
      );
      // Answered as this person, so the sign-in can be confirmed again now.
      if (signInPaused && !signal.aborted) void loadSession();
      return answer;
    },
    onLeft: (id, kind) =>
      leaveProject(id, {
        kind,
        name:
          latestProjects.current.find((project) => project.id === id)?.name ??
          "This project",
        interrupted: true,
      }),
    onRestored: () => void refreshAccountProjects(),
  });
  const homeProjects = useMemo(
    () =>
      projects.flatMap((project) => {
        const summary = ProjectSummarySchema.safeParse(project);
        return summary.success && !summary.data.state ? [summary.data] : [];
      }),
    [projects],
  );
  const homeStatus =
    projectLoad?.generation === generation
      ? projectLoad.status === "loaded"
        ? "ready"
        : "failed"
      : "loading";
  const atHome =
    browserMode &&
    !explicitFixture &&
    !linkedBootstrapOwned &&
    (!activeProject || homeStatus !== "ready");
  const openProjectId = activeProject?.id;
  const homeShown = atHome && homeStatus === "ready";
  const homeSession =
    atHome && session?.authenticated && session.registered
      ? session.csrfToken
      : undefined;
  const registration = useAccountRegistrationCapability(
    homeSession !== undefined,
  );
  const registrationVisit = useRegistrationFirstVisit(
    registration?.enabled,
    homeSession,
  );
  const accountRequests = useAccountRequests(
    registration?.reviewEnabled,
    homeSession,
    reviewRequestId,
  );
  useEffect(() => {
    if (!browserMode || explicitFixture || !sessionUserId) return;
    if (openProjectId)
      keepReloadPlace({
        userId: sessionUserId,
        projectId: openProjectId,
        tab: researchTab,
      });
    else if (homeShown) keepReloadPlace(undefined);
  }, [sessionUserId, openProjectId, researchTab, homeShown]);
  const rosters = useHomeRosters(
    atHome && homeStatus === "ready" ? homeProjects : undefined,
    sessionUserId,
    generation,
    accountRequest,
  );
  const openingMode = (project: HomeProject) =>
    homeOpeningMode(
      project,
      homeModeScope,
      currentHome?.confirmed,
      currentHome?.settled,
    );
  function currentOpeningMode(id: string) {
    const listed = latestProjects.current.find((project) => project.id === id);
    const summary = ProjectSummarySchema.safeParse(listed);
    const state = latestHomeState.current;
    return summary.success
      ? homeOpeningMode(
          summary.data,
          { generation, projects: latestProjects.current },
          state?.confirmed,
          state?.settled,
        )
      : { status: "unavailable" as const };
  }
  async function openHomeProject(id: string, onAccepted?: () => void) {
    if (
      !accountScope.current(generation) ||
      currentSettingsProject.current ||
      latestLinkedScope.current ||
      latestProjects.current !== projects ||
      !admittedProject(latestProjects.current, id)
    )
      return;
    const mode = currentOpeningMode(id);
    if (!sessionUserId || mode.status !== "ready") return;
    const attempt = ++homeOpen.current;
    const read = projectRead.current;
    const active = () => {
      const current = currentOpeningMode(id);
      return (
        accountScope.current(generation) &&
        homeOpen.current === attempt &&
        projectRead.current === read &&
        latestProjects.current === projects &&
        !currentSettingsProject.current &&
        !latestLinkedScope.current &&
        admittedProject(latestProjects.current, id) &&
        current.status === "ready" &&
        current.mode === mode.mode
      );
    };
    if (!active()) return;
    onAccepted?.();
    if (mode.mode === "authoring") {
      // Authoring is its own page. The front door checks access there.
      if (active()) window.location.assign(`/p/${id}/authoring`);
      return;
    }
    try {
      const listed = latestProjects.current.find(
        (project) => project.id === id,
      );
      const administrator = Boolean(listed?.administratorAccess);
      const payload = await accountRequest(
        `/api/projects/${encodeURIComponent(id)}/${administrator ? "research-access" : "my-membership"}`,
      );
      if (!active()) return;
      if (archivedIn(payload)) {
        void explainLeaving(id);
        await refreshAccountProjects();
        return;
      }
      const fresh = latestProjects.current.find((project) => project.id === id);
      if (!fresh || Boolean(fresh.administratorAccess) !== administrator)
        throw new Error("Project access could not be verified.");
      const result = administrator
        ? administratorEntry(payload, {
            projectId: id,
            userId: sessionUserId,
            administrator,
          })
        : undefined;
      const entry = result ? researchEntry(result, generation) : undefined;
      const admitted =
        !administrator &&
        homeMemberAdmitted(payload, id, sessionUserId, fresh.currentUserRole)
          ? membershipAdmission(payload, id, sessionUserId)
          : undefined;
      const verified =
        entry ??
        (admitted && fresh.currentUserRole
          ? { generation, membership: admitted, role: fresh.currentUserRole }
          : undefined);
      if (!verified || verified.role !== fresh.currentUserRole)
        throw new Error("Project admission could not be verified.");
      setResearchTab("sources");
      openFreshProject(id);
      setAdmission(verified);
    } catch (error) {
      if (!active()) return;
      const name = latestProjects.current.find(
        (project) => project.id === id,
      )?.name;
      if (name && accessDenied(error)) setProjectLeft({ kind: "gone", name });
      await refreshAccountProjects();
    }
  }
  const projectActionScope = useMemo(
    () => ({ generation, projectId }),
    [generation, projectId],
  );
  const activeProjectActionScope = useRef(projectActionScope);
  activeProjectActionScope.current = projectActionScope;
  const accountReading: AccountReadingSource | undefined =
    browserMode && !explicitFixture && !signInPaused && sessionUserId
      ? {
          scopeKey: JSON.stringify([generation, sessionUserId]),
          client: createAccountReadingClient(
            accountRequest,
            sessionUserId,
            () => {
              const confirmed = previousSession.current;
              return (
                accountScope.current(generation) &&
                !accountOperation.current &&
                confirmed?.authenticated === true &&
                confirmed.registered &&
                confirmed.user.id === sessionUserId
              );
            },
          ),
        }
      : undefined;
  const discordSettings: DiscordSettingsSource | undefined =
    browserMode &&
    !explicitFixture &&
    !ownerEntry &&
    !signInPaused &&
    discordEnabled &&
    session?.authenticated &&
    session.registered &&
    session.ownSignInMethods
      ? {
          scopeKey: String(generation),
          methods: session.ownSignInMethods,
          connect: async (signal, isCurrent) => {
            const active = () => {
              const confirmed = previousSession.current;
              return (
                isCurrent() &&
                accountScope.current(generation) &&
                !accountOperation.current &&
                confirmed?.authenticated === true &&
                confirmed.registered &&
                confirmed.discordSignInEnabled === true &&
                confirmed.ownSignInMethods?.emailPassword === true &&
                confirmed.ownSignInMethods.discordUsername === null
              );
            };
            const url = await startDiscordLink(
              {
                authorization,
                csrfToken,
                isCurrent: active,
                onUnavailable: (reason) => {
                  if (active()) loseSession(reason);
                },
              },
              signal,
            );
            if (active()) window.location.assign(url);
          },
        }
      : undefined;
  const downtimeAuth = {
    authorization,
    csrfToken,
    onUnavailable: (reason?: AccountFailure) => {
      if (accountScope.current(generation)) loseSession(reason);
    },
  };
  const showDowntime = (updated: PlannedDowntimeProjection) => {
    if (!accountScope.current(generation)) return;
    sessionRead.current++;
    setSession((current) =>
      current?.authenticated &&
      session?.authenticated &&
      current.user?.id === session.user?.id &&
      current.csrfToken === session.csrfToken
        ? { ...current, plannedDowntime: updated }
        : current,
    );
  };
  const plannedDowntime: PlannedDowntimeSource | undefined =
    session?.authenticated && session.registered && session.plannedDowntime
      ? {
          scopeKey: JSON.stringify([
            generation,
            session.user.id,
            session.csrfToken,
          ]),
          drafts: accountDrafts.current?.registry,
          projection: session.plannedDowntime,
          save: async (command) => {
            if (!accountScope.current(generation))
              throw new Error("Account changed.");
            showDowntime(await savePlannedDowntime(command, downtimeAuth));
          },
        }
      : undefined;
  const authoringHref = activeProject
    ? ownerAuthoringAddress(
        ownerEntry,
        session,
        !explicitFixture && !signInPaused && projectRequestCurrent()
          ? memberProjectId(activeProject)
          : undefined,
      )
    : undefined;
  useAuthoringFilesAhead(sessionUserId, authoringHref !== undefined);
  const frameHeader =
    browserMode && session?.authenticated && session.user && activeProject ? (
      <ResearchFrameHeader
        keywordSettingsIntent={
          keywordSettings?.projectId === activeProject.id &&
          keywordSettings.generation === generation &&
          keywordSettings.admissionEpoch === activeAdmission?.admissionEpoch
            ? keywordSettings
            : undefined
        }
        viewSettings={{ size: researchTextSize, onSize: setResearchTextSize }}
        plannedDowntime={plannedDowntime}
        projectName={activeProject.name}
        authoringHref={authoringHref}
        projectSwitcher={{
          currentId: activeProject.id,
          projects,
          onChange: (nextProjectId) => {
            if (
              !accountScope.current(generation) ||
              currentSettingsProject.current !== activeProject.id ||
              !admittedProject(latestProjects.current, nextProjectId)
            )
              return;
            switchProject(nextProjectId);
          },
          actions: {
            canStartProjects,
            scopeKey: JSON.stringify([generation, activeProject.id]),
            onCreate: (command) =>
              createProjectFromHeader(
                command,
                () =>
                  activeProjectActionScope.current === projectActionScope &&
                  currentSettingsProject.current === activeProject.id,
              ),
            request: accountRequest,
            onRefresh: refreshAccountProjects,
          },
        }}
        role={frameRole}
        veraAdministrator={Boolean(
          activeEntry && activeProject.administratorAccess,
        )}
        authoringGated={session.registered && session.authoringGated}
        ownProjectNames={ownProjectNames}
        // All registered project members may read the scoped roster.
        settings={{
          projectId: activeProject.id,
          projectName: activeProject.name,
          projectDescription: activeProject.description,
          projectKind: activeProject.kind,
          selfUserId: session.user.id,
          veraAdministrator: Boolean(
            activeEntry && activeProject.administratorAccess,
          ),
          discordContact: Boolean(discordSettings),
          authoringSettings: authoringHref !== undefined,
          openToJoin: activeProject.visibility === "open_to_join",
          projectVersion: activeProject.version,
          archived: activeProject.state === "archived",
          isCurrent: () =>
            accountScope.current(generation) &&
            currentSettingsProject.current === activeProject.id,
          onChanged: () => void refreshAccountProjects(),
          onOpenKeywordSources: (keyword) => {
            if (
              !accountScope.current(generation) ||
              currentSettingsProject.current !== activeProject.id
            )
              return;
            if (sourceReceipt) closeSourceReceipt();
            setKeywordSources({
              projectId: activeProject.id,
              generation,
              id: keyword.id,
              label: keyword.label,
            });
            setResearchTab("sources");
          },
          onKeywordsChanged: () => {
            if (
              accountScope.current(generation) &&
              currentSettingsProject.current === activeProject.id
            )
              setReadAgain((value) => value + 1);
          },
          // Without this membership the read would be dropped, not delayed.
          onDescriptionOpen:
            requestAdmissionRole && requestAdmissionRole === listedProjectRole
              ? () => void refreshDescriptionSummary(activeProject)
              : undefined,
          auth: { authorization, csrfToken, onUnavailable: loseSession },
        }}
        personalSettings={youtubeComments.settings}
        discordSettings={discordSettings}
        accountReading={accountReading}
        account={{
          name: session.user.displayName,
        }}
        tab={researchTab}
        counts={
          tabCounts?.projectId === activeProject.id ? tabCounts.counts : {}
        }
        sync={signInPaused ? "failed" : projectSync}
        signOutBusy={sessionBusy}
        onTab={(tab) => {
          if (tab !== researchTab) projectDraftRegistry?.retainForNavigation();
          setKeywordSources(undefined);
          // The Sources tab returns to the list, even from an open source.
          if (tab === "sources" && sourceReceipt) closeSourceReceipt();
          if (tab !== "sources") captureExpiry.clear();
          setResearchTab(tab);
        }}
        {...(!explicitFixture
          ? {
              onGoHome: () => {
                if (
                  accountScope.current(generation) &&
                  currentSettingsProject.current === activeProject.id
                ) {
                  setResearchTab("sources");
                  switchProject("");
                  void refreshAccountProjects();
                }
              },
            }
          : {})}
        onSyncRetry={() => {
          // While the sign-in is unconfirmed every read is refused, so ask
          // about that first. Neither path reloads, so a draft survives.
          if (signInPaused) void loadSession();
          else if (roleMismatch) void refreshAccountProjects();
          else setReadAgain((value) => value + 1);
        }}
        onSignOut={() => void signOut()}
      />
    ) : null;

  async function createProjectFromHeader(
    command: { name: string; description: string },
    currentProjectScope: () => boolean = () => true,
  ) {
    if (!canStartProjects)
      throw new Error("Ask the VERA administrator to add you to a project.");
    const scope = linkedScope;
    const navigation = homeOpen.current;
    const active = () =>
      accountScope.current(generation) &&
      latestLinkedScope.current === scope &&
      homeOpen.current === navigation &&
      currentProjectScope();
    if (!active() || !sessionUserId || projectCreate.current.has(sessionUserId))
      throw new Error(
        "Account or project changed or creation is already pending.",
      );
    const parsed = CreateProjectRequestSchema.parse(command);
    const error = newProjectCheck(
      parsed.name,
      ownProjectNames,
      parsed.description,
    );
    if (error) throw new ProjectCreationError(error);
    const operation = { generation };
    projectCreate.current.set(sessionUserId, operation);
    const retryKey = JSON.stringify([sessionUserId, parsed.name.toLowerCase()]);
    try {
      // The existing create endpoint is not idempotent. A lost response may
      // have committed. Read the admitted list before another POST of that name.
      if (uncertainCreates.current.has(retryKey)) {
        let listed: ProjectSummary[];
        try {
          listed = ProjectSummarySchema.array().parse(
            await accountRequest("/api/projects"),
          );
        } catch {
          throw new ProjectCreationError("unknown");
        }
        if (!active()) throw new ProjectCreationError("unknown");
        // A project this lost request did create belongs to this person.
        const owned = listed.filter(ownsProject).map((project) => project.name);
        if (newProjectCheck(parsed.name, owned) === "taken") {
          throw new ProjectCreationError("taken");
        }
        uncertainCreates.current.delete(retryKey);
      }
      if (!active()) throw new Error("Account or project changed.");
      // Until a definitive response arrives, this attempt is uncertain.
      uncertainCreates.current.add(retryKey);
      let project: ProjectSummary;
      try {
        const response = await cloudFetch(
          "/cloud-api/api/projects",
          {
            method: "POST",
            headers: {
              accept: "application/json",
              "content-type": "application/json",
            },
            body: JSON.stringify(parsed),
          },
          {
            authorization,
            csrfToken,
            onUnavailable: (reason) => {
              if (active()) loseSession(reason);
            },
          },
        );
        const payload = await response.json().catch(() => undefined);
        if (!response.ok) {
          if (response.status >= 400 && response.status < 500) {
            uncertainCreates.current.delete(retryKey);
            const refusal = ApiErrorSchema.safeParse(payload);
            throw new ProjectCreationError(
              refusal.data?.error.code === "project_name_taken"
                ? "taken"
                : "failed",
            );
          }
          throw new ProjectCreationError("unknown");
        }
        // The catalog atomically inserts the project and its owner membership.
        project = {
          ...ProjectSchema.parse(payload),
          currentUserRole: "owner",
          memberCount: 1,
        };
        uncertainCreates.current.delete(retryKey);
      } catch (error) {
        if (
          error instanceof ProjectCreationError &&
          (error.reason === "failed" || error.reason === "taken")
        )
          throw error;
        // Keep the dialog draft; retry reconciles the admitted list first.
        throw new ProjectCreationError("unknown");
      }
      if (!active()) throw new Error("Account or project changed.");
      projectRead.current++;
      setProjectLoad({ generation, status: "loaded" });
      const next = [
        ...latestProjects.current.filter(
          (candidate) =>
            candidate.id !== project.id &&
            !(projectAccess === "denied" && candidate.id === scope?.projectId),
        ),
        project,
      ];
      latestProjects.current = next;
      setProjects(next);
      setResearchTab("sources");
      switchProject(project.id);
    } finally {
      if (projectCreate.current.get(sessionUserId) === operation)
        projectCreate.current.delete(sessionUserId);
    }
  }

  const plannedDowntimeBanner =
    session?.authenticated && session.user && session.plannedDowntime ? (
      <PlannedDowntimeBanner
        key={session.user.id}
        projection={session.plannedDowntime}
        dismiss={async (revision) =>
          showDowntime(await dismissPlannedDowntime(revision, downtimeAuth))
        }
      />
    ) : null;

  const discordAccountNotice =
    browserMode &&
    !explicitFixture &&
    discordEnabled &&
    !ownerEntry &&
    session?.authenticated &&
    session.registered &&
    discordNotice &&
    discordNotice.identity === sessionIdentity(session) ? (
      <DiscordAccountNotice message={discordNotice.message} />
    ) : null;
  const leaveLinkedProject = () => {
    if (
      !accountScope.current(generation) ||
      latestLinkedScope.current !== linkedScope
    )
      return;
    setResearchTab("sources");
    openFreshProject("");
  };
  // One element under one key through every pending check of a project
  // address, so the logo runs on and the words are announced once (#1316).
  const projectLoading = (
    <ProjectLoading
      key="project-loading"
      leave={
        accessPending && accessSlow && session?.authenticated
          ? {
              busy: sessionBusy,
              onGoHome: leaveLinkedProject,
              onSignOut: () => void signOut(),
            }
          : undefined
      }
    />
  );
  const projectLoadingPage = (
    <main className="shell">
      <ProjectLoadingBar key="project-loading-bar" />
      {projectLoading}
    </main>
  );
  if (browserMode && !session?.authenticated) {
    const alternate = showDiscordChoice(
      discordEnabled,
      accountScreen,
      ownerEntry,
    );
    const signIn = (provider: "email" | "discord") => {
      if (accountScreen === "unavailable") {
        void loadSession();
        return;
      }
      const loginUrl = hostedLoginUrl(
        provider,
        signInReturnTo(window.location),
      );
      if (
        accountScreen === "expired" &&
        (pendingProjectExpiry.current ||
          expiredDraft.current ||
          captureExpiry.hasPending)
      ) {
        window.open(loginUrl, "_blank", "noopener,noreferrer");
      } else {
        window.location.assign(loginUrl);
      }
    };
    const retained = pendingProjectExpiry.current;
    if (retained && accountScreen === "unavailable" && !ownerEntry) {
      return (
        <ProjectUnavailableStrip
          // Its boxes hold no words, so unlike the expiry backdrop it can stay
          // when the person switches tabs, and the strip keeps its place.
          presentation={retained.outagePresentation}
          hasClipDraft={Boolean(
            expiredDraft.current || captureExpiry.hasPending,
          )}
          status={unavailableStatus(unavailableCheck)}
          onRetry={() => void loadSession()}
        />
      );
    }
    if (retained && accountScreen === "expired" && !ownerEntry) {
      const drafts = projectDraftLabels(retained.drafts);
      if (captureExpiry.hasPending || expiredDraft.current)
        drafts.push("Clip draft");
      if (bulkDraft.current?.text.trim() || modalBulkDraft.current?.text.trim())
        drafts.push("Bulk source inputs");
      if (retained.url.trim()) drafts.push("Source address");
      const renew = (provider: "email" | "discord") => {
        if (pendingProjectExpiry.current !== retained) return;
        // Retire the backdrop before opening a new tab; never navigate away
        // from the in-memory draft or guess whether the pop-up succeeded.
        flushSync(() => {
          retained.presentation = undefined;
          retained.signInStarted = true;
          refreshExpiryNotice((value) => value + 1);
        });
        window.open(
          hostedLoginUrl(provider, window.location.pathname),
          "_blank",
          "noopener,noreferrer",
        );
      };
      return (
        <ProjectExpiryNotice
          presentation={retained.covered ? undefined : retained.presentation}
          displayName={retained.displayName}
          drafts={[...new Set(drafts)]}
          started={retained.signInStarted}
          onSignIn={() => renew("email")}
          onDiscordSignIn={alternate ? () => renew("discord") : undefined}
        />
      );
    }
    if (
      accountScreen === "checking" &&
      !explicitFixture &&
      (linkedProjectId !== undefined ||
        projectInAddress(window.location) !== undefined)
    )
      return projectLoadingPage;
    const polishSignIn =
      !ownerEntry &&
      (accountScreen === "welcome" ||
        accountScreen === "checking" ||
        accountScreen === "refused" ||
        accountScreen === "unavailable");
    return (
      <div
        className={
          polishSignIn
            ? "research-frame-page research-frame-page--signin-polish"
            : "research-frame-page"
        }
      >
        <HostedSignIn
          values={{
            ...signInValues(
              accountScreen,
              () => signIn("email"),
              unavailableCheck,
            ),
            ...((accountScreen === "expired" ||
              accountScreen === "unavailable") &&
            (expiredDraft.current || captureExpiry.hasPending)
              ? {
                  siBody:
                    accountScreen === "expired"
                      ? "Your unsaved clip edits are kept in this tab. Sign in again in the new tab, then return here."
                      : "Your unsaved clip edits are kept in this tab. This page checks again by itself, so leave it open.",
                }
              : {}),
            ...(ownerEntry &&
            accountScreen !== "unavailable" &&
            accountScreen !== "checking"
              ? {
                  siBody:
                    "Your session ended. Reopen VERA Research from the launcher.",
                  siBtnOn: false,
                  siFootOn: false,
                }
              : {}),
          }}
          onDiscord={alternate ? () => signIn("discord") : undefined}
          notice={
            discordNotice?.identity === undefined
              ? discordNotice?.message
              : undefined
          }
        />
      </div>
    );
  }
  if (browserMode && session?.authenticated && !session.registered) {
    return (
      <ProfileSetup
        name={displayName}
        invalid={profileInvalid}
        issue={sessionIssue}
        busy={sessionBusy}
        onName={(name) => {
          setDisplayName(name);
          setProfileInvalid(false);
          setSessionIssue(undefined);
        }}
        onSubmit={() => void registerProfile()}
        onSignOut={() => void signOut()}
      />
    );
  }
  if (atHome && session?.authenticated && session.registered) {
    return (
      <FirstProjectPage
        canStartProjects={canStartProjects}
        renderInstead={
          accountRequests.reviewing
            ? () => (
                <AccountRequestsReview
                  requests={accountRequests.requests}
                  projects={accountRequests.projects}
                  csrf={session.csrfToken}
                  onRefresh={accountRequests.refresh}
                  onClose={accountRequests.close}
                />
              )
            : registrationVisit.firstVisit
              ? ({ openNew }) => (
                  <RegistrationWelcome
                    name={session.user!.displayName}
                    addedBy={registrationVisit.addedBy}
                    projects={homeProjects}
                    status={homeStatus}
                    openingMode={openingMode}
                    canStartProjects={canStartProjects}
                    onOpen={(id) =>
                      void openHomeProject(id, registrationVisit.finish)
                    }
                    onNew={openNew}
                    onRetry={() => void refreshAccountProjects()}
                  />
                )
              : undefined
        }
        key={generation}
        drafts={accountDrafts.current?.registry}
        name={session.user.displayName}
        userId={sessionUserId}
        plannedDowntime={plannedDowntime}
        discordSettings={discordSettings}
        accountReading={accountReading}
        busy={sessionBusy}
        onSignOut={() => void signOut()}
        onCreate={async (command) => {
          await createProjectFromHeader(
            command,
            () => !currentSettingsProject.current && !latestLinkedScope.current,
          );
          if (registrationVisit.firstVisit) registrationVisit.finish();
        }}
        request={accountRequest}
        onRefresh={refreshAccountProjects}
        projects={homeProjects}
        status={homeStatus}
        activityPending={currentHome?.activitySettled?.projects !== projects}
        openingMode={openingMode}
        authoringGated={homeAuthoringGate(
          homeModeScope,
          currentHome?.confirmed,
        )}
        rosters={rosters}
        own={own}
        ownProjectNames={ownProjectNames}
        onOpen={(id) => void openHomeProject(id)}
        onBeginCreate={() => {
          homeOpen.current++;
        }}
        personalSettings={youtubeComments.settings}
        accountNotice={
          <>
            {youtubeComments.overlay}
            {!accountRequests.reviewing && (
              <AccountRegistrationNotice
                count={accountRequests.waitingCount}
                mailProblem={accountRequests.mailProblem}
                onReview={accountRequests.review}
              />
            )}
            {plannedDowntimeBanner}
            {discordAccountNotice}
            {projectLeft && homeStatus === "ready" && (
              <ProjectLeftNotice
                left={projectLeft}
                onDismiss={() => {
                  setProjectLeft(undefined);
                  requestAnimationFrame(() =>
                    document
                      .querySelector<HTMLElement>("[data-newp-btn]")
                      ?.focus(),
                  );
                }}
              />
            )}
          </>
        }
        accountControls={
          sessionIssue ? (
            <div className="session-panel" role="status">
              {sessionIssue && <p role="alert">{sessionIssue}</p>}
            </div>
          ) : null
        }
      />
    );
  }
  if (
    unresolvedLinkedProject &&
    projectAccess !== "denied" &&
    session?.authenticated &&
    session.user
  ) {
    // A retry keeps the card it was pressed on.
    if (accessPending && linkedRetry === 0) return projectLoadingPage;
    return (
      <ResearchAccessCheckPage
        account={{ name: session.user.displayName }}
        discordSettings={discordSettings}
        accountReading={accountReading}
        failed={projectAccess !== "pending"}
        accountNotice={discordAccountNotice}
        signOutBusy={sessionBusy}
        onRetry={() => setLinkedRetry((value) => value + 1)}
        onGoHome={leaveLinkedProject}
        onSignOut={() => void signOut()}
      />
    );
  }
  if (projectAccess === "denied" && session?.authenticated && session.user)
    return (
      <ResearchNoAccessPage
        canStartProjects={canStartProjects}
        key={generation}
        drafts={accountDrafts.current?.registry}
        account={{ name: session.user.displayName }}
        discordSettings={discordSettings}
        accountReading={accountReading}
        accountNotice={
          browserMode ? (
            <>
              {plannedDowntimeBanner}
              {discordAccountNotice}
            </>
          ) : null
        }
        auth={{
          authorization,
          csrfToken,
          onUnavailable: (reason?: AccountFailure) => {
            if (latestLinkedScope.current === linkedScope) loseSession(reason);
          },
        }}
        ownProjectNames={ownProjectNames}
        signOutBusy={sessionBusy}
        onGoHome={() => {
          // "Your projects": leave the denied link, never select another project.
          if (
            !accountScope.current(generation) ||
            latestLinkedScope.current !== linkedScope
          )
            return;
          setResearchTab("sources");
          openFreshProject("");
          const own = projects.filter(
            (project) => project.id !== linkedProjectId,
          );
          latestProjects.current = own;
          setProjects(own);
          setProjectLoad({ generation, status: "loaded" });
        }}
        onSignOut={() => void signOut()}
        onCreateProject={createProjectFromHeader}
      />
    );
  if (hosted && activeProject && !activeEntry && admissionUnavailable)
    return (
      <main className="shell">
        {frameHeader}
        {discordAccountNotice}
        <div role="alert">
          Unable to check project access.{" "}
          <button
            type="button"
            onClick={() => {
              if (
                sessionUserId &&
                (captureExpiry.projectFor(sessionUserId) === projectId ||
                  pendingProjectExpiry.current?.scope.projectId === projectId)
              )
                void refreshAccountProjects();
              else setAdmissionRetry((value) => value + 1);
            }}
          >
            Retry
          </button>
        </div>
      </main>
    );
  // Until this project is admitted, nothing of the older workspace below may
  // show. The first two slots match the page's, so the header stays mounted.
  if (hosted && activeProject && !activeEntry)
    return (
      <main className="shell" ref={projectView}>
        {youtubeComments.overlay}
        <ProjectDraftContext.Provider value={projectDraftRegistry}>
          {frameHeader}
        </ProjectDraftContext.Provider>
        {sessionIssue && (
          <div className="session-panel" role="status">
            <p role="alert">{sessionIssue}</p>
          </div>
        )}
        {plannedDowntimeBanner}
        {discordAccountNotice}
        {projectLoading}
      </main>
    );
  // A signed-in project has its own screens for all of this. Only the
  // development and fixture pages still load one video by its address (#1316).
  const hideVideoLoader = hideResearchTools || (hosted && Boolean(frameHeader));
  return (
    <main className="shell" ref={projectView}>
      {youtubeComments.overlay}
      <ProjectDraftContext.Provider value={projectDraftRegistry}>
        {frameHeader}
      </ProjectDraftContext.Provider>
      {browserMode &&
        session?.authenticated &&
        (!frameHeader || sessionIssue) && (
          <div className="session-panel" role="status">
            {!frameHeader && (
              <>
                Signed in as {session.user?.displayName ?? "Invited member"}.
                {accountReading && (
                  <FallbackAccountSettings
                    key={accountReading.scopeKey}
                    reading={accountReading}
                    source={discordSettings}
                    name={session.user?.displayName ?? ""}
                  />
                )}
                <button
                  type="button"
                  disabled={sessionBusy}
                  onClick={() => void signOut()}
                >
                  Sign out
                </button>
              </>
            )}
            {sessionIssue && <p role="alert">{sessionIssue}</p>}
          </div>
        )}
      {!frameHeader && (
        <header className="topbar">
          <div>
            <h1>
              {explicitFixture ? "Navigate video by transcript" : "Research"}
            </h1>
          </div>
        </header>
      )}
      {browserMode && plannedDowntimeBanner}
      {discordAccountNotice}
      {activeProject?.state === "archived" && (
        <p
          style={css(
            "margin:8px 28px 0;padding:8px 12px;border:1px solid #303640;border-radius:6px;color:#c3c8d0;background:#171a20;font:400 12px/1.45 Inter,sans-serif",
          )}
          role="status"
          data-archived-project-note
        >
          {activeProject.archivedByDisplayName
            ? `Archived by ${activeProject.archivedByDisplayName}.`
            : "This project is archived."}{" "}
          Everyone has read access only. A Producer can bring it back from the
          projects list.
        </p>
      )}

      {managedResearch && managedIssue && (
        <div className="session-panel" role="alert">
          {managedIssue}{" "}
          <button type="button" onClick={() => void connectManaged()}>
            Reconnect
          </button>
        </div>
      )}

      {!frameHeader && projects.length > 0 && (
        <label className="project-picker" htmlFor="batch-project">
          <span>Target project</span>
          <select
            id="batch-project"
            value={projectId}
            onChange={(event) => {
              if (sourceReceipt) closeSourceReceipt();
              setProjectId(event.target.value);
            }}
          >
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {!frameHeader && (
        <nav className="research-tabs" aria-label="Research">
          <button
            type="button"
            aria-current={researchTab === "sources" ? "page" : undefined}
            onClick={() => {
              projectDraftRegistry?.retainForNavigation();
              setResearchTab("sources");
            }}
          >
            Sources
          </button>
          <button
            type="button"
            disabled={!activeProject}
            aria-current={researchTab === "library" ? "page" : undefined}
            onClick={() => {
              projectDraftRegistry?.retainForNavigation();
              setResearchTab("library");
            }}
          >
            Library
          </button>
        </nav>
      )}
      {activeProject && (!hosted || activeEntry) && (
        <ProjectDraftContext.Provider value={projectDraftRegistry}>
          <VeraAdministratorContext.Provider
            value={activeProject.veraAdministrator}
          >
            <ResearchProject
              viewSettings={{
                size: researchTextSize,
                onSize: setResearchTextSize,
              }}
              key={JSON.stringify([
                generation,
                projectId,
                authorization,
                csrfToken,
                activeAdmission?.admissionEpoch,
                activeEntry?.visit ? "administrator-visit" : undefined,
              ])}
              project={activeProject}
              personalMarkers={!hosted || Boolean(activeAdmission)}
              userId={session?.authenticated ? session.user?.id : undefined}
              onCounts={(counts) => {
                if (accountScope.current(generation))
                  setTabCounts({ projectId, counts });
              }}
              onSync={(sync) => {
                if (accountScope.current(generation)) setProjectSync(sync);
              }}
              readAgain={readAgain}
              keywordSources={
                keywordSources?.projectId === projectId &&
                keywordSources.generation === generation
                  ? keywordSources
                  : undefined
              }
              onClearKeywordSources={() => setKeywordSources(undefined)}
              onEditKeywords={
                activeProject.state === "archived"
                  ? undefined
                  : () => {
                      if (
                        !accountScope.current(generation) ||
                        currentSettingsProject.current !== activeProject.id ||
                        activeProject.state === "archived" ||
                        !["owner", "administrator"].includes(frameRole) ||
                        (hosted && admission?.role !== frameRole)
                      )
                        return;
                      setKeywordSettings({
                        projectId: activeProject.id,
                        generation,
                        admissionEpoch: activeAdmission?.admissionEpoch,
                      });
                    }
              }
              viewer={frameRole === "viewer"}
              auth={{
                authorization,
                csrfToken,
                onUnavailable,
                isCurrent: hosted ? projectRequestCurrent : undefined,
              }}
              browserSession={browserMode || managedResearch}
              localImport={managedResearch}
              canWrite={
                frameRole !== "viewer" &&
                (!hosted || admission?.role === frameRole)
              }
              canHide={
                (frameRole === "owner" || frameRole === "administrator") &&
                (!hosted || admission?.role === frameRole)
              }
              tab={researchTab}
              libraryAddressIntent={admittedLibraryAddress(
                libraryAddressIntent,
                activeProject,
                activeAdmission,
                sessionUserId,
                projectRequestCurrent(),
              )}
              onLibraryAddressHandled={clearLibraryAddress}
              sourceId={activeReceipt?.sourceId}
              sourceTarget={
                activeReceipt && sourceTarget?.receipt === activeReceipt
                  ? sourceTarget.target
                  : undefined
              }
              captureRecovery={
                browserMode &&
                sessionUserId &&
                activeAdmission &&
                activeReceipt &&
                researchTab === "sources" &&
                frameRole !== "viewer" &&
                admission?.role === frameRole &&
                projectLoad?.generation === generation &&
                projectLoad.status === "loaded"
                  ? {
                      record(draft) {
                        if (
                          accountScope.current(generation) &&
                          activeAdmissionRef.current === activeAdmission &&
                          currentSettingsProject.current === projectId &&
                          latestCaptureReceipt.current?.projectId ===
                            projectId &&
                          latestCaptureReceipt.current?.sourceId ===
                            activeReceipt.sourceId &&
                          (!draft ||
                            (draft.projectId === projectId &&
                              draft.sourceId === activeReceipt.sourceId))
                        )
                          captureExpiry.record(
                            generation,
                            sessionUserId,
                            draft,
                            activeAdmission.admissionEpoch,
                          );
                      },
                      take(identity) {
                        if (
                          accountScope.current(generation) &&
                          activeAdmissionRef.current === activeAdmission &&
                          currentSettingsProject.current === projectId &&
                          latestCaptureReceipt.current?.projectId ===
                            projectId &&
                          latestCaptureReceipt.current?.sourceId ===
                            activeReceipt.sourceId
                        )
                          return captureExpiry.take(
                            generation,
                            sessionUserId,
                            identity,
                            activeAdmission.admissionEpoch,
                          );
                        return undefined;
                      },
                      discard() {
                        if (
                          accountScope.current(generation) &&
                          activeAdmissionRef.current === activeAdmission &&
                          currentSettingsProject.current === projectId &&
                          latestCaptureReceipt.current?.sourceId ===
                            activeReceipt.sourceId
                        )
                          captureExpiry.clear();
                      },
                    }
                  : undefined
              }
              onOpenSource={(id, target) =>
                openSourceReceipt(projectId, id, target)
              }
              onCloseSource={closeSourceReceipt}
              onOpenLibrary={() => {
                if (!accountScope.current(generation)) return;
                closeSourceReceipt();
                setResearchTab("library");
              }}
              onOpenSources={() => {
                if (!accountScope.current(generation)) return;
                closeSourceReceipt();
                setResearchTab("sources");
              }}
              bulkDraft={
                modalBulkDraft.current &&
                sameAdmission(modalBulkDraft.current, activeAdmission)
                  ? modalBulkDraft.current.text
                  : ""
              }
              onBulkDraftChange={(text) => {
                if (
                  activeAdmission &&
                  accountScope.current(generation) &&
                  currentSettingsProject.current === projectId &&
                  admissionRef.current === admission &&
                  activeAdmissionRef.current === activeAdmission
                )
                  modalBulkDraft.current = { ...activeAdmission, text };
              }}
            />
          </VeraAdministratorContext.Provider>
        </ProjectDraftContext.Provider>
      )}
      {!frameHeader && activeProject && researchTab === "library" && (
        <button
          type="button"
          onClick={() => {
            if (!accountScope.current(generation)) return;
            closeSourceReceipt();
            setResearchTab("sources");
            window.requestAnimationFrame(() => {
              const heading = document.getElementById("queue-title");
              heading?.scrollIntoView();
              heading?.focus();
            });
          }}
        >
          Clip queue
        </button>
      )}
      <form
        className="loader"
        hidden={hideVideoLoader}
        onSubmit={(event) => {
          event.preventDefault();
          loadVideo();
        }}
      >
        <label htmlFor="video-url">YouTube URL or video ID</label>
        <div className="loader-row">
          <input
            id="video-url"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            aria-invalid={Boolean(error)}
          />
          <button type="submit">Load video</button>
        </div>
        <p className={error ? "form-message error" : "form-message"}>
          {error ??
            (explicitFixture
              ? "Explicit navigation test fixture; not a real video transcript."
              : transcriptStatus ||
                "Paste an authorized YouTube link to load its verified transcript.")}
        </p>
        {reusedImmediateSource?.scope === transcriptScope && (
          <p role="status">
            Already in this project.{" "}
            <button
              type="button"
              onClick={() =>
                openSourceReceipt(projectId, reusedImmediateSource.sourceId)
              }
            >
              Open source
            </button>
          </p>
        )}
      </form>

      <section
        className="workspace"
        hidden={hideVideoLoader}
        aria-label="Research workspace"
      >
        <article className="panel transcript-panel">
          {reloadNotice?.scope === videoScope ? (
            <div role="status">
              <p>{reloadNotice.message}</p>
              {reloadNotice.notes && (
                <p>Retained notes: {reloadNotice.notes}</p>
              )}
              {reloadNotice.tags && <p>Retained tags: {reloadNotice.tags}</p>}
            </div>
          ) : null}
          <div className="panel-heading">
            <div>
              <span>
                {hosted &&
                transcript &&
                !languagesEquivalent(transcript.track.language, "en")
                  ? `${transcript.track.language} transcript`
                  : "English transcript"}
              </span>
              {transcript ? (
                <span className="precision">
                  {hasDerivedCaptionEnds
                    ? "Exact caption word starts · derived ends (estimates)"
                    : `${transcript.track.timingPrecision} timing`}
                </span>
              ) : null}
            </div>
            <button
              className="quiet-button"
              type="button"
              onClick={() => setFollow((value) => !value)}
              aria-pressed={follow}
            >
              {follow ? "Following" : "Resume follow"}
            </button>
          </div>

          {transcript ? (
            <>
              {explicitFixture && (
                <div className="fixture-warning">
                  {timedCaptionDemo
                    ? "Timed auto-caption test fixture—not the video's transcript or an acoustic alignment."
                    : "Navigation fixture for the API demo—not a transcript of the video."}
                </div>
              )}
              <div className="search-field">
                <label htmlFor="transcript-search">Search transcript</label>
                <input
                  id="transcript-search"
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Find exact text"
                />
                <span className="search-navigation">
                  <span>
                    {visibleSegments.length === 0
                      ? "0 matches"
                      : `${matchIndex + 1} of ${visibleSegments.length}`}
                  </span>
                  <button
                    type="button"
                    disabled={visibleSegments.length === 0}
                    onClick={() => moveMatch(-1)}
                  >
                    Previous match
                  </button>
                  <button
                    type="button"
                    disabled={visibleSegments.length === 0}
                    onClick={() => moveMatch(1)}
                  >
                    Next match
                  </button>
                </span>
              </div>
              {visibleSegments.length > 0 ? (
                <VirtualTranscript
                  segments={visibleSegments}
                  tokens={transcript.tokens}
                  {...(activeSegment
                    ? { activeSegmentId: activeSegment.id }
                    : {})}
                  {...(activeToken ? { activeTokenId: activeToken.id } : {})}
                  selectedTokenIds={selectedTokenIds}
                  follow={follow}
                  onFollowSuspended={() => setFollow(false)}
                  onSeek={seekTo}
                  onActivateToken={playFromToken}
                  onSelect={(anchor, focus) => {
                    if (hosted && !activeEntry) return;
                    const nextSelection = deriveTranscriptSelection({
                      transcript,
                      anchor,
                      focus,
                    });
                    if (previewingSelection) {
                      if (
                        !playerRef.current?.playRange(
                          nextSelection.exportStartMs,
                          nextSelection.exportEndMs,
                        )
                      )
                        setPreviewingSelection(false);
                    } else {
                      playerRef.current?.pause();
                    }
                    selectedScope.current = transcriptScope;
                    setReloadNotice(undefined);
                    setSelection(nextSelection);
                    setClipNotes(
                      reloadNotice?.scope === videoScope
                        ? (reloadNotice.notes ?? "")
                        : "",
                    );
                    setClipTags(
                      reloadNotice?.scope === videoScope
                        ? (reloadNotice.tags ?? "")
                        : "",
                    );
                    setSelectionCommandId(crypto.randomUUID());
                    setClipActionBusy(false);
                    setClipActionMessage(undefined);
                    setLoggedClipId(undefined);
                    setLoggedExportRequestId(undefined);
                    setExportOnlyRequestId(undefined);
                    setSelectionError(undefined);
                  }}
                />
              ) : (
                <p className="no-results">No transcript matches.</p>
              )}
            </>
          ) : (
            <div className="empty-state">
              <span className="step">01</span>
              <h2>
                {videoId
                  ? browserMode
                    ? "Published transcript"
                    : "Preparing transcript"
                  : "Load a video"}
              </h2>
              <p>
                {videoId
                  ? transcriptStatus ||
                    "Connect and choose a project to load its transcript."
                  : "Paste an authorized YouTube URL to review its transcript."}
              </p>
            </div>
          )}
        </article>

        <aside className="panel video-panel">
          {videoId ? (
            <YouTubePlayer
              ref={playerRef}
              videoId={videoId}
              onRangeInterrupted={() => setPreviewingSelection(false)}
              onReady={replayTranscriptSeek}
              onTimeChange={setCurrentMs}
            />
          ) : (
            <div className="video-placeholder">16:9 YouTube player</div>
          )}
          <div className="video-details">
            <p className="eyebrow">Playback position</p>
            <strong>{formatTime(currentMs)}</strong>
            <p className="muted">
              {lastSeekMs === undefined
                ? "Click a timed word or cue to seek."
                : lastSeekPrecision === "caption-start"
                  ? `Exact caption start requested ${formatPreciseTime(lastSeekMs)}; word end is derived (estimate).`
                  : lastSeekPrecision === "estimated"
                    ? `Estimated word requested ${formatTime(lastSeekMs)}.`
                    : `${lastSeekPrecision === "word" ? "Word" : "Cue"} requested ${formatTime(lastSeekMs)}.`}
            </p>
            {seekNotApplied ? (
              <p className="muted" role="status">
                Seek has not been applied.
              </p>
            ) : null}
          </div>
          {selection ? (
            <section className="selection-panel" aria-label="Clip selection">
              <div className="selection-heading">
                <div>
                  <p className="eyebrow">Selected passage</p>
                  <strong>
                    {selection.endTiming === "derived"
                      ? "Exact caption start · derived end (estimate)"
                      : `${selection.timingPrecision} bounds`}
                  </strong>
                </div>
                <button
                  type="button"
                  className="quiet-button"
                  onClick={() => {
                    playerRef.current?.pause();
                    setPreviewingSelection(false);
                    selectedScope.current = undefined;
                    setSelectionCommandId(crypto.randomUUID());
                    setSelection(undefined);
                    setSelectionError(undefined);
                    setClipNotes("");
                    setClipTags("");
                    setClipActionBusy(false);
                    setClipActionMessage(undefined);
                    setLoggedClipId(undefined);
                    setLoggedExportRequestId(undefined);
                    setExportOnlyRequestId(undefined);
                  }}
                >
                  Clear
                </button>
              </div>
              <blockquote>{selection.text}</blockquote>
              <div className="selection-project">
                <div className="selection-project-heading">
                  <label htmlFor="selection-project">Logging project</label>
                  {canStartProjects && (
                    <button
                      type="button"
                      className="quiet-button"
                      disabled={!authorization || Boolean(loggedClipId)}
                      onClick={() => setCreatingProject((current) => !current)}
                    >
                      {creatingProject ? "Cancel new project" : "New project"}
                    </button>
                  )}
                </div>
                <select
                  id="selection-project"
                  value={projectId}
                  disabled={projects.length === 0 || Boolean(loggedClipId)}
                  onChange={(event) => {
                    if (sourceReceipt) closeSourceReceipt();
                    setProjectId(event.target.value);
                  }}
                >
                  <option value="">Choose a project</option>
                  {projects.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.name}
                    </option>
                  ))}
                </select>
                {canStartProjects && creatingProject ? (
                  <div className="quick-project-form">
                    <label>
                      Project name
                      <input
                        value={newProjectName}
                        maxLength={160}
                        onChange={(event) =>
                          setNewProjectName(event.target.value)
                        }
                      />
                    </label>
                    <label>
                      Description (optional)
                      <textarea
                        value={newProjectDescription}
                        maxLength={2_000}
                        rows={2}
                        onChange={(event) =>
                          setNewProjectDescription(event.target.value)
                        }
                      />
                    </label>
                    <button
                      type="button"
                      className="handle-button"
                      disabled={projectBusy || !newProjectName.trim()}
                      onClick={() => void createProjectFromSelection()}
                    >
                      Create and select project
                    </button>
                  </div>
                ) : null}
                <p className="form-message" role="status">
                  {projectMessage ??
                    (authorization
                      ? projects.length
                        ? "Logging actions will show this destination explicitly."
                        : "Connect below to load projects, or create one here."
                      : "Connect a development session below to choose or create a logging project.")}
                </p>
              </div>
              <div className="clip-research-fields">
                <label>
                  Notes / intended use
                  <textarea
                    rows={3}
                    maxLength={20_000}
                    value={clipNotes}
                    disabled={Boolean(loggedClipId) || clipActionBusy}
                    onChange={(event) => {
                      setClipNotes(event.target.value);
                      setSelectionCommandId(crypto.randomUUID());
                    }}
                    placeholder="How might this clip support the essay?"
                  />
                </label>
                <label>
                  Clip tags
                  <input
                    value={clipTags}
                    disabled={Boolean(loggedClipId) || clipActionBusy}
                    onChange={(event) => {
                      setClipTags(event.target.value);
                      setSelectionCommandId(crypto.randomUUID());
                    }}
                    placeholder="topic, person, argument"
                  />
                  <span>Separate reusable project tags with commas.</span>
                </label>
              </div>
              <p className="immutable-bounds">
                Transcript selection:{" "}
                {formatPreciseTime(selection.transcriptStartMs)}–
                {formatPreciseTime(selection.transcriptEndMs)}
                {selection.endTiming === "derived"
                  ? " (source-reported word start; last-word end derived, not exact)"
                  : null}
              </p>
              <div className="export-bounds">
                <label>
                  Export start (seconds)
                  <input
                    type="number"
                    min="0"
                    step="0.1"
                    disabled={Boolean(loggedClipId)}
                    value={(selection.exportStartMs / 1_000).toFixed(3)}
                    onChange={(event) =>
                      changeExportBound("start", event.target.value)
                    }
                  />
                </label>
                <label>
                  Export end (seconds)
                  <input
                    type="number"
                    min="0.001"
                    step="0.1"
                    disabled={Boolean(loggedClipId)}
                    value={(selection.exportEndMs / 1_000).toFixed(3)}
                    onChange={(event) =>
                      changeExportBound("end", event.target.value)
                    }
                  />
                </label>
              </div>
              <div className="selection-controls">
                <button
                  type="button"
                  className="handle-button"
                  onClick={toggleSelectionPreview}
                >
                  {previewingSelection ? "Stop preview" : "Loop preview"}
                </button>
                <button
                  type="button"
                  className="handle-button"
                  disabled={Boolean(loggedClipId)}
                  onClick={addExportHandles}
                >
                  Add 0.5s handles
                </button>
                <button
                  type="button"
                  className="handle-button"
                  disabled={
                    Boolean(loggedClipId) ||
                    currentMs > selection.transcriptStartMs ||
                    currentMs >= selection.exportEndMs
                  }
                  onClick={() => setExportBoundFromPlayhead("start")}
                >
                  Set start from playhead
                </button>
                <button
                  type="button"
                  className="handle-button"
                  disabled={
                    Boolean(loggedClipId) ||
                    currentMs < selection.transcriptEndMs ||
                    currentMs <= selection.exportStartMs
                  }
                  onClick={() => setExportBoundFromPlayhead("end")}
                >
                  Set end from playhead
                </button>
              </div>
              <details className="export-settings-panel">
                <summary>Export settings — {exportPreset.name}</summary>
                <div className="export-settings-grid">
                  <label>
                    Container
                    <select
                      value={exportContainer}
                      onChange={(event) => {
                        const container = event.target.value as
                          "mp4" | "mov" | "mkv";
                        setExportContainer(container);
                        if (
                          container === "mp4" &&
                          exportVideoCodec === "prores"
                        )
                          setExportVideoCodec("h264");
                      }}
                    >
                      <option value="mp4">MP4</option>
                      <option value="mov">MOV</option>
                      <option value="mkv">MKV</option>
                    </select>
                  </label>
                  <label>
                    Video codec
                    <select
                      value={exportVideoCodec}
                      onChange={(event) => {
                        const codec = event.target.value as
                          "h264" | "hevc" | "prores";
                        setExportVideoCodec(codec);
                        if (codec === "prores" && exportContainer === "mp4")
                          setExportContainer("mov");
                      }}
                    >
                      <option value="h264">H.264</option>
                      <option value="hevc">HEVC</option>
                      <option value="prores">ProRes</option>
                    </select>
                  </label>
                  <label>
                    Quality (CRF)
                    <input
                      type="number"
                      min="0"
                      max="51"
                      value={exportCrf}
                      onChange={(event) => {
                        const value = Number(event.target.value);
                        if (
                          Number.isInteger(value) &&
                          value >= 0 &&
                          value <= 51
                        )
                          setExportCrf(value);
                      }}
                    />
                  </label>
                  <label>
                    Maximum width
                    <input
                      type="number"
                      min="320"
                      max="7680"
                      step="2"
                      value={exportMaxWidth}
                      onChange={(event) => {
                        const value = Number(event.target.value);
                        if (
                          Number.isInteger(value) &&
                          value >= 320 &&
                          value <= 7_680
                        )
                          setExportMaxWidth(value);
                      }}
                    />
                  </label>
                  <label>
                    Frame rate
                    <select
                      value={exportFrameRate}
                      onChange={(event) =>
                        setExportFrameRate(
                          event.target.value as
                            "source" | "23.976" | "24" | "25" | "29.97" | "30",
                        )
                      }
                    >
                      <option value="source">Source</option>
                      <option value="23.976">23.976</option>
                      <option value="24">24</option>
                      <option value="25">25</option>
                      <option value="29.97">29.97</option>
                      <option value="30">30</option>
                    </select>
                  </label>
                  <label>
                    AAC audio (kbps)
                    <input
                      type="number"
                      min="64"
                      max="1536"
                      step="16"
                      value={exportAudioBitrate}
                      onChange={(event) => {
                        const value = Number(event.target.value);
                        if (
                          Number.isInteger(value) &&
                          value >= 64 &&
                          value <= 1_536
                        )
                          setExportAudioBitrate(value);
                      }}
                    />
                  </label>
                </div>
                <label className="export-checkbox">
                  <input
                    type="checkbox"
                    checked={omitEnglishSubtitles}
                    onChange={(event) =>
                      setOmitEnglishSubtitles(event.target.checked)
                    }
                  />
                  Omit subtitle files for confirmed-English videos
                </label>
                <label className="export-checkbox">
                  <input
                    type="checkbox"
                    checked={embedEnglishSubtitles}
                    onChange={(event) =>
                      setEmbedEnglishSubtitles(event.target.checked)
                    }
                  />
                  Embed an English soft-subtitle track
                </label>
              </details>
              <label className="export-checkbox">
                <input
                  type="checkbox"
                  checked={sourceRightsConfirmed}
                  onChange={(event) =>
                    setConfirmedSourceRights(
                      event.target.checked && videoId && sourceRightsScope
                        ? {
                            scope: sourceRightsScope,
                            snapshot: exportSourceRights(videoId),
                          }
                        : undefined,
                    )
                  }
                />
                I confirm I am authorized to process this exact YouTube source
                for export.
              </label>
              <div className="selection-actions">
                <button
                  type="button"
                  className="primary-action"
                  disabled={
                    clipActionBusy ||
                    Boolean(loggedClipId) ||
                    !authorization ||
                    !projectId
                  }
                  onClick={() => void queueClipOnly()}
                >
                  {loggedClipId ? "Logged" : "Queue / log only"}
                </button>
                <button
                  type="button"
                  disabled={
                    clipActionBusy ||
                    Boolean(loggedExportRequestId) ||
                    !sourceRightsConfirmed ||
                    !authorization ||
                    !projectId
                  }
                  onClick={() => void requestLoggedExport()}
                >
                  {loggedExportRequestId ? "Export queued" : "Export + log"}
                </button>
                <button
                  type="button"
                  disabled={
                    browserMode ||
                    clipActionBusy ||
                    !sourceRightsConfirmed ||
                    Boolean(exportOnlyRequestId)
                  }
                  onClick={() => void requestExportOnly()}
                >
                  {browserMode
                    ? "Local export unavailable in browser"
                    : exportOnlyRequestId
                      ? "Export-only queued"
                      : "Export only"}
                </button>
                <button type="button" onClick={() => void copySelectionText()}>
                  Copy
                </button>
              </div>
              <span className="selection-action-help">
                Queue-only starts no media work. Export-only creates no project
                research record.
              </span>
              <p className="form-message" role="status">
                {clipActionMessage ??
                  (!projectId
                    ? "Choose a visible project before logging this selection."
                    : "Ready to log this selection without exporting it.")}
              </p>
              <p
                className={
                  selectionError ? "form-message error" : "form-message"
                }
              >
                {selectionError ??
                  "Export padding is adjustable; the transcript selection remains unchanged."}
              </p>
            </section>
          ) : null}
        </aside>
      </section>
      <ProjectDraftContext.Provider value={projectDraftRegistry}>
        {!frameHeader && (
          <BatchWorkspace
            key={JSON.stringify([generation, activeAdmission?.admissionEpoch])}
            initialInputs={
              bulkDraft.current &&
              sameAdmission(bulkDraft.current, activeAdmission)
                ? bulkDraft.current.text
                : ""
            }
            onDraftChange={(text) => {
              if (
                activeAdmission &&
                accountScope.current(generation) &&
                currentSettingsProject.current === projectId &&
                admissionRef.current === admission &&
                activeAdmissionRef.current === activeAdmission
              )
                bulkDraft.current = { ...activeAdmission, text };
            }}
            hidden={hideResearchTools}
            batchScope={handoff.scope}
            bulkAddRequest={bulkAddRequest}
            {...(handoff.request
              ? { externalInputsRequest: handoff.request }
              : {})}
            authorization={authorization}
            browserSession={browserMode || managedResearch}
            canStartProjects={canStartProjects}
            autoConnect={!browserMode && !linkedBootstrapOwned}
            csrfToken={csrfToken}
            onAuthUnavailable={
              managedResearch ? loseManagedConnection : loseSession
            }
            onAuthorizationChange={(value) => {
              setDevAuthorization(value);
              setProjects([]);
              setProjectId(sourceReceipt?.projectId ?? "");
              setProjectMessage(undefined);
            }}
            onOpenSource={(sourceId) => {
              if (accountScope.current(generation))
                openSourceReceipt(projectId, sourceId);
            }}
            onOpenVideo={(canonicalUrl) => {
              if (!accountScope.current(generation)) return;
              if (sourceReceipt) closeSourceReceipt();
              loadVideoUrl(canonicalUrl);
              window.scrollTo({ top: 0, behavior: "smooth" });
            }}
            onProjectChange={(nextProjectId) => {
              if (!accountScope.current(generation)) return;
              if (sourceReceipt && sourceReceipt.projectId !== nextProjectId)
                closeSourceReceipt();
              setProjectId(nextProjectId);
            }}
            onProjectsChange={(next) => {
              if (accountScope.current(generation)) setProjects(next);
            }}
            projectId={projectId}
            projects={projects}
            hideProjectPicker={Boolean(projects.length)}
            membersInHeader={Boolean(frameHeader)}
          />
        )}
        {!frameHeader && (
          <StillsWorkspace
            canWrite={Boolean(activeProject && frameRole !== "viewer")}
            hidden={hideResearchTools}
            key={JSON.stringify([
              "stills",
              projectId,
              authorization,
              session?.authenticated ? session.user?.id : null,
            ])}
            authorization={authorization}
            browserSession={browserMode || managedResearch}
            csrfToken={csrfToken}
            onAuthUnavailable={
              managedResearch ? loseManagedConnection : loseSession
            }
            projectId={projectId}
            projects={projects}
          />
        )}
        {!frameHeader && (
          <TypedQuotesWorkspace
            hidden={hideResearchTools}
            key={JSON.stringify([
              "quotes",
              projectId,
              authorization,
              session?.authenticated ? session.user?.id : null,
            ])}
            authorization={authorization}
            browserSession={browserMode || managedResearch}
            csrfToken={csrfToken}
            onAuthUnavailable={
              managedResearch ? loseManagedConnection : loseSession
            }
            projectId={projectId}
            projects={projects}
          />
        )}
      </ProjectDraftContext.Provider>
    </main>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    {location.search === "?account-request" ? (
      <AccountRegistrationPage />
    ) : location.search === "?choose-registration-password" ? (
      <ChooseRegistrationPasswordPage />
    ) : ["?chrome-pair", "?chrome-connections"].includes(location.search) ? (
      <ChromePairing />
    ) : (
      <App />
    )}
  </React.StrictMode>,
);
