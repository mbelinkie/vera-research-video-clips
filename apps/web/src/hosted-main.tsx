import { reusedBatchSource } from "./transcription-action-batch.ts";
import {
  PlannedDowntimeAccount,
  PlannedDowntimeBanner,
} from "./planned-downtime.tsx";
import { useSourceBatchHandoff } from "./source-batch-handoff.ts";
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ResearchFrameHeader } from "./research-frame-header.tsx";
import { ResearchNoAccessPage } from "./research-no-access-page.tsx";
import {
  linkedProjectAccess,
  useProjectAccess,
  type ProjectAccessScope,
} from "./research-project-access.ts";
import { z } from "zod";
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
  ProjectSchema,
  PublishedClipEvidenceTracksSchema,
  CreateHostedClipCandidateRequestSchema,
  languagesEquivalent,
  type PublishedClipEvidenceTracks,
  type ClipCandidate,
  type NormalizedTranscript,
  type Project,
  type TranscriptSelection,
} from "@research-video/contracts";
import { normalizeYouTubeUrl } from "@research-video/providers";
import {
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
import { SignedOutPanel } from "./signed-out-panel.tsx";
import { ChromePairing } from "./chrome-pairing.tsx";
import { ResearchProject, type ResearchTab } from "./research-project.tsx";
import { BatchWorkspace } from "./batch-workspace.tsx";
import { StillsWorkspace } from "./stills-workspace.tsx";
import { TypedQuotesWorkspace } from "./typed-quotes-workspace.tsx";
import {
  browserMode,
  readBrowserSession,
  cloudFetch,
  managedResearch,
  managedResearchSession,
  savePlannedDowntime,
  type BrowserSession,
  type UnavailableReason,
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
  sourceReceiptReturnTo,
  type SourceReceipt,
} from "./youtube-source-view.tsx";

const demoVideoId = "M7lc1UVf-VE";
const demoUrl = `https://www.youtube.com/watch?v=${demoVideoId}`;
// Explicit fixture-only route for deterministic browser acceptance, not live YouTube ingestion.
const fixtureMode = new URLSearchParams(window.location.search).get("fixture");
const explicitFixture =
  fixtureMode === "english-word" || fixtureMode === "auto-word-timed";
const timedCaptionDemo = fixtureMode === "auto-word-timed";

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

function App() {
  const [researchTab, setResearchTab] = useState<ResearchTab>("sources");
  const [tabCounts, setTabCounts] = useState<{
    projectId: string;
    counts: { sources: number; library: number };
  }>();
  const [sourceReceipt, setSourceReceipt] = useState<SourceReceipt | undefined>(
    () => parseYouTubeSourceReceipt(window.location.search),
  );
  // Only URL bootstrap needs an independent membership check. In-app source
  // navigation already belongs to the selected, listed project.
  const [linkedProjectId, setLinkedProjectId] = useState(() =>
    browserMode && !explicitFixture ? sourceReceipt?.projectId : undefined,
  );
  const [linkedBootstrapOwned, setLinkedBootstrapOwned] = useState(() =>
    Boolean(linkedProjectId),
  );
  const [linkedRetry, setLinkedRetry] = useState(0);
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
  // A credential lifetime is distinct from the credential value: an old
  // request must not affect a newly mounted workspace, even if a status
  // refresh returned the same credentials.
  const activeCredential = useRef<
    { key: string; generation: number } | undefined
  >(undefined);
  const attemptedCredential = useRef<string | undefined>(undefined);
  const [credential, setCredential] = useState<{
    key: string;
    generation: number;
  }>();
  const [checkingSession, setCheckingSession] = useState(false);
  const [session, setSession] = useState<BrowserSession>();
  const [ownerEntry, setOwnerEntry] = useState(false);
  const [sessionIssue, setSessionIssue] = useState<string>();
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

  function openSourceReceipt(nextProjectId: string, sourceId: string) {
    const receipt = parseYouTubeSourceReceipt(
      `?projectId=${encodeURIComponent(nextProjectId)}&sourceId=${encodeURIComponent(sourceId)}`,
    );
    if (!receipt) return;
    setResearchTab("sources");
    setSourceReceipt(receipt);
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
      sourceReceiptReturnTo(
        window.location.pathname,
        `?projectId=${encodeURIComponent(receipt.projectId)}&sourceId=${encodeURIComponent(receipt.sourceId)}`,
      ),
    );
  }

  function closeSourceReceipt() {
    latestLinkedScope.current = undefined;
    setLinkedProjectId(undefined);
    setSourceReceipt(undefined);
    const next = new URL(window.location.href);
    next.searchParams.delete("projectId");
    next.searchParams.delete("sourceId");
    window.history.replaceState(
      {},
      "",
      `${next.pathname}${next.search}${next.hash}`,
    );
  }

  const clearPrivateState = useCallback(() => {
    latestLinkedScope.current = undefined;
    latestTranscriptScope.current = "";
    latestActionScope.current = "";
    setResearchTab("sources");
    setProjects([]);
    setLinkedProjectId(undefined);
    setLinkedBootstrapOwned(false);
    setProjectId("");
    setSourceReceipt(undefined);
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
  }, []);
  const loseSession = useCallback(() => {
    sessionRead.current++;
    activeCredential.current = undefined;
    setCredential(undefined);
    setCheckingSession(false);
    clearPrivateState();
    setSession(undefined);
    setOwnerEntry(false);
    setSessionIssue(
      "Research is unavailable or your session ended. It runs on the host's laptop, which may be asleep or offline; your saved work is safe. Try again later, or sign in again.",
    );
  }, [clearPrivateState]);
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
  const loadSession = useCallback(async () => {
    const read = ++sessionRead.current;
    try {
      const { session: loaded, ownerEntry: localEntry } =
        await readBrowserSession();
      if (read !== sessionRead.current) return;
      const userId = loaded.authenticated ? loaded.user?.id : undefined;
      const key = loaded.authenticated
        ? JSON.stringify([userId, loaded.csrfToken])
        : undefined;
      if (activeCredential.current?.key !== key) {
        // A renewed session for the same user keeps the open project and
        // link; only a different user (or sign-out) drops private state.
        if (
          activeCredential.current &&
          JSON.parse(activeCredential.current.key)[0] !== userId
        )
          clearPrivateState();
        const next = key === undefined ? undefined : { key, generation: read };
        activeCredential.current = next;
        setCredential(next);
      }
      if (attemptedCredential.current !== key)
        attemptedCredential.current = undefined;
      setOwnerEntry(localEntry);
      setSession(loaded);
      setSessionIssue(undefined);
      setCheckingSession(false);
    } catch {
      if (read === sessionRead.current) loseSession();
    }
  }, [clearPrivateState, loseSession]);

  const onProtectedUnavailable = useCallback(
    (reason: UnavailableReason) => {
      if (!browserMode) {
        loseSession();
        return;
      }
      // Retire the issuing lifetime synchronously, before the asynchronous
      // status read. Parallel failures and callbacks from unmounted children
      // cannot invalidate the new read or a replacement session.
      if (!credential || activeCredential.current !== credential) return;
      if (
        reason !== "unauthorized" ||
        attemptedCredential.current === credential.key
      ) {
        loseSession();
        return;
      }
      attemptedCredential.current = credential.key;
      activeCredential.current = undefined;
      setCredential(undefined);
      clearPrivateState();
      setSession(undefined);
      setOwnerEntry(false);
      setSessionIssue(undefined);
      setCheckingSession(true);
      void loadSession();
    },
    [credential, clearPrivateState, loadSession, loseSession],
  );
  useEffect(() => {
    if (!browserMode) return;
    void loadSession();
    const check = () => void loadSession();
    const poll = window.setInterval(check, 60_000);
    window.addEventListener("focus", check);
    return () => {
      sessionRead.current++;
      window.clearInterval(poll);
      window.removeEventListener("focus", check);
    };
  }, [loadSession]);
  async function registerProfile() {
    if (!csrfToken || !displayName.trim()) return;
    const command = RegisterUserRequestSchema.safeParse({
      displayName: displayName.trim(),
    });
    if (!command.success) {
      setSessionIssue("Enter a valid display name.");
      return;
    }
    setSessionBusy(true);
    try {
      const response = await cloudFetch(
        "/cloud-api/api/session/register",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(command.data),
        },
        { authorization, csrfToken, onUnavailable: onProtectedUnavailable },
      );
      if (!response.ok) throw new Error();
      if (activeCredential.current === credential) await loadSession();
    } catch {
      if (activeCredential.current === credential)
        setSessionIssue("Unable to create profile. Please retry.");
    } finally {
      setSessionBusy(false);
    }
  }
  async function signOut() {
    if (!csrfToken) return;
    setSessionBusy(true);
    try {
      const response = await cloudFetch(
        "/cloud-api/auth/logout",
        { method: "POST" },
        { authorization, csrfToken, onUnavailable: onProtectedUnavailable },
      );
      const result = (await response.json()) as { logoutUrl?: string };
      if (!response.ok || !result.logoutUrl) throw new Error();
      if (activeCredential.current !== credential) return;
      sessionRead.current++;
      activeCredential.current = undefined;
      attemptedCredential.current = undefined;
      setCredential(undefined);
      setCheckingSession(false);
      clearPrivateState();
      setSession({ authenticated: false, registered: false });
      window.location.assign(result.logoutUrl);
    } catch {
      if (activeCredential.current === credential) loseSession();
    } finally {
      setSessionBusy(false);
    }
  }
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState(
    () => sourceReceipt?.projectId ?? "",
  );
  const sessionUserId =
    session?.authenticated && session.registered ? session.user?.id : undefined;
  const linkedScope = useMemo<ProjectAccessScope | undefined>(
    () =>
      linkedProjectId && sessionUserId && authorization
        ? { projectId: linkedProjectId, userId: sessionUserId }
        : undefined,
    [linkedProjectId, sessionUserId, authorization, csrfToken, linkedRetry],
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
    onUnavailable: (reason) => {
      if (latestLinkedScope.current === linkedScope)
        onProtectedUnavailable(reason);
    },
  });
  useEffect(() => {
    if (!linkedScope) return;
    const controller = new AbortController();
    const active = () =>
      !controller.signal.aborted && latestLinkedScope.current === linkedScope;
    void (async () => {
      try {
        const response = await cloudFetch(
          "/cloud-api/api/projects",
          {
            signal: controller.signal,
            headers: { accept: "application/json" },
          },
          {
            authorization,
            csrfToken,
            onUnavailable: (reason) => {
              if (active()) onProtectedUnavailable(reason);
            },
          },
        );
        if (!response.ok) throw new Error("Unable to load projects.");
        const loaded = ProjectSchema.and(
          z.object({ currentUserRole: ProjectRoleSchema.optional() }),
        )
          .array()
          .parse(await response.json());
        if (!active()) return;
        setProjects(loaded);
        setLinkedList({ scope: linkedScope, status: "loaded" });
      } catch {
        if (active()) setLinkedList({ scope: linkedScope, status: "unknown" });
      }
    })();
    return () => controller.abort();
  }, [linkedScope, authorization, csrfToken, onProtectedUnavailable]);
  const projectAccess = linkedScope
    ? linkedProjectAccess(
        membershipAccess,
        linkedList?.scope === linkedScope ? linkedList.status : "pending",
        projects.some((project) => project.id === linkedScope.projectId),
      )
    : "unknown";
  const unresolvedLinkedProject = Boolean(
    linkedProjectId && projectAccess !== "member",
  );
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
    loadRequest?.videoId,
    projectId,
    authorization,
    browserMode && session?.authenticated ? session.user?.id : undefined,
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
  latestActionScope.current = actionScope;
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

  useEffect(() => {
    if (!loadRequest || explicitFixture || unresolvedLinkedProject) return;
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
        ? (reason: UnavailableReason) => {
            if (active()) onProtectedUnavailable(reason);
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
    onProtectedUnavailable,
  ]);
  const hasDerivedCaptionEnds =
    transcript?.track.source === "youtube-auto" &&
    transcript.tokens.some((token) => token.endTiming === "derived");
  const visibleSegments = useMemo(
    () => searchTranscript(transcript?.segments ?? [], query),
    [query, transcript],
  );
  const activeSegment = transcript
    ? segmentAtTime(transcript.segments, currentMs)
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
    if (!authorization || !newProjectName.trim()) return;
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
        { authorization, csrfToken, onUnavailable: onProtectedUnavailable },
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
      if (browserMode && activeCredential.current !== credential) return;
      const project = {
        ...ProjectSchema.parse(payload),
        currentUserRole: "owner" as const,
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
      setProjectMessage(
        caught instanceof Error ? caught.message : "Unable to create project.",
      );
    } finally {
      setProjectBusy(false);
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
    if (hosted && selectedScope.current !== transcriptScope) return undefined;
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
          onUnavailable: (reason) => {
            if (latestActionScope.current === actionScope)
              onProtectedUnavailable(reason);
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
          onUnavailable: (reason) => {
            if (latestActionScope.current === actionScope)
              onProtectedUnavailable(reason);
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
    if (!selection) return;
    try {
      await navigator.clipboard.writeText(selection.text);
      setClipActionMessage("Copied the selected transcript text.");
    } catch {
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
  const [bulkAddRequest, setBulkAddRequest] = useState(0);
  const activeReceipt =
    sourceReceipt?.projectId === projectId ? sourceReceipt : undefined;
  const onUnavailable = managedResearch
    ? loseManagedConnection
    : onProtectedUnavailable;
  const hideResearchTools =
    researchTab !== "sources" || Boolean(activeProject && activeReceipt);

  // RS-DF-10 (#253): the VERA header from TL1104 r2 replaces the interim top
  // bar, Sign out line and tabs once a signed-in member has a project open.
  const frameRole =
    (activeProject &&
      "currentUserRole" in activeProject &&
      ProjectRoleSchema.safeParse(activeProject.currentUserRole).data) ||
    "owner";
  const frameHeader =
    browserMode && session?.authenticated && session.user && activeProject ? (
      <ResearchFrameHeader
        projectName={activeProject.name}
        role={frameRole}
        // All registered project members may read the scoped roster.
        settings={{
          projectId: activeProject.id,
          projectName: activeProject.name,
          selfUserId: session.user.id,
          openToJoin: activeProject.visibility === "open_to_join",
          auth: {
            authorization,
            csrfToken,
            onUnavailable: onProtectedUnavailable,
          },
        }}
        account={{
          name: session.user.displayName,
        }}
        tab={researchTab}
        counts={
          tabCounts?.projectId === activeProject.id ? tabCounts.counts : {}
        }
        sync={sessionIssue ? "failed" : "synced"}
        signOutBusy={sessionBusy}
        onTab={(tab) => setResearchTab(tab)}
        onSyncRetry={() => window.location.reload()}
        onSignOut={() => void signOut()}
      />
    ) : null;

  async function createProjectFromHeader(command: {
    name: string;
    description: string;
  }) {
    const scope = linkedScope;
    const active = () =>
      latestLinkedScope.current === scope &&
      (!browserMode || activeCredential.current === credential);
    const parsed = CreateProjectRequestSchema.parse(command);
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
          if (active()) onProtectedUnavailable(reason);
        },
      },
    );
    const payload = await response.json().catch(() => undefined);
    if (!response.ok) throw new Error("Unable to create project.");
    const project = {
      ...ProjectSchema.parse(payload),
      currentUserRole: "owner" as const,
    };
    if (!active()) return;
    // The design opens the new project in Research.
    closeSourceReceipt();
    setResearchTab("sources");
    setProjects((current) => [
      ...current.filter(
        (candidate) =>
          candidate.id !== project.id && candidate.id !== scope?.projectId,
      ),
      project,
    ]);
    setProjectId(project.id);
  }

  if (browserMode && (!session?.authenticated || !session.registered)) {
    return (
      <main className="shell">
        <div
          className="panel"
          style={{ maxWidth: 650, margin: "5rem auto", padding: 32 }}
        >
          <p className="eyebrow">
            VERA Research · {ownerEntry ? "local access" : "invited access"}
          </p>
          <h1>Research workspace</h1>
          {sessionIssue && <p role="alert">{sessionIssue}</p>}
          {checkingSession ? (
            <p role="status">Checking your session…</p>
          ) : !session ? (
            <button onClick={() => void loadSession()}>Retry connection</button>
          ) : !session.authenticated ? (
            <SignedOutPanel
              ownerEntry={ownerEntry}
              returnTo={sourceReceiptReturnTo(
                window.location.pathname,
                window.location.search,
              )}
            />
          ) : (
            <>
              <p>Welcome. Choose a display name to finish your profile.</p>
              <label htmlFor="onboarding-name">Display name</label>
              <input
                id="onboarding-name"
                maxLength={160}
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
              />
              <button
                disabled={sessionBusy || !displayName.trim()}
                onClick={() => void registerProfile()}
              >
                Create profile
              </button>
              <button disabled={sessionBusy} onClick={() => void signOut()}>
                Sign out
              </button>
            </>
          )}
        </div>
      </main>
    );
  }
  if (unresolvedLinkedProject && projectAccess !== "denied") {
    return (
      <main className="shell">
        <div
          className="panel"
          style={{ maxWidth: 650, margin: "5rem auto", padding: 32 }}
        >
          <h1>Research workspace</h1>
          {projectAccess === "pending" ? (
            <p role="status">Checking project access…</p>
          ) : (
            <>
              <p role="alert">Unable to check project access. Please retry.</p>
              <button
                type="button"
                onClick={() => setLinkedRetry((value) => value + 1)}
              >
                Retry
              </button>
              <button
                type="button"
                onClick={() => {
                  closeSourceReceipt();
                  setLinkedBootstrapOwned(false);
                  setProjectId("");
                }}
              >
                Go to your projects
              </button>
            </>
          )}
        </div>
      </main>
    );
  }
  if (projectAccess === "denied" && session?.authenticated && session.user)
    return (
      <ResearchNoAccessPage
        account={{ name: session.user.displayName }}
        auth={{
          authorization,
          csrfToken,
          onUnavailable: (reason) => {
            if (latestLinkedScope.current === linkedScope)
              onProtectedUnavailable(reason);
          },
        }}
        ownProjectNames={projects
          .filter((project) => project.id !== linkedProjectId)
          .map((project) => project.name)}
        signOutBusy={sessionBusy}
        onGoHome={() => {
          // "Your projects": leave the link and open the member's own.
          closeSourceReceipt();
          setResearchTab("sources");
          const own = projects.filter(
            (project) => project.id !== linkedProjectId,
          );
          setProjects(own);
          setProjectId(own[0]?.id ?? "");
        }}
        onSignOut={() => void signOut()}
        onCreateProject={createProjectFromHeader}
      />
    );
  return (
    <main className="shell">
      {frameHeader}
      {browserMode &&
        session?.authenticated &&
        (!frameHeader ||
          (session.user && session.plannedDowntime) ||
          sessionIssue) && (
          <div className="session-panel" role="status">
            {!frameHeader && (
              <>
                Signed in as {session.user?.displayName ?? "Invited member"}.
                <button
                  type="button"
                  disabled={sessionBusy}
                  onClick={() => void signOut()}
                >
                  Sign out
                </button>
              </>
            )}
            {session.user && session.plannedDowntime && (
              <PlannedDowntimeAccount
                key={session.user.id}
                projection={session.plannedDowntime}
                save={async (command) => {
                  const updated = await savePlannedDowntime(command, {
                    authorization,
                    csrfToken,
                    onUnavailable: onProtectedUnavailable,
                  });
                  if (activeCredential.current !== credential) return;
                  sessionRead.current++;
                  setSession((current) =>
                    current?.authenticated &&
                    current.user?.id === session.user?.id &&
                    current.csrfToken === session.csrfToken
                      ? { ...current, plannedDowntime: updated }
                      : current,
                  );
                }}
              />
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
      {browserMode &&
        session?.authenticated &&
        session.user &&
        session.plannedDowntime && (
          <PlannedDowntimeBanner
            key={session.user.id}
            userId={session.user.id}
            projection={session.plannedDowntime}
          />
        )}

      {managedResearch && managedIssue && (
        <div className="session-panel" role="alert">
          {managedIssue}{" "}
          <button type="button" onClick={() => void connectManaged()}>
            Reconnect
          </button>
        </div>
      )}

      {projects.length > 0 && (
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
            onClick={() => setResearchTab("sources")}
          >
            Sources
          </button>
          <button
            type="button"
            disabled={!activeProject}
            aria-current={researchTab === "library" ? "page" : undefined}
            onClick={() => setResearchTab("library")}
          >
            Library
          </button>
        </nav>
      )}
      {activeProject && (
        <ResearchProject
          key={JSON.stringify([projectId, authorization, csrfToken])}
          project={activeProject}
          userId={session?.authenticated ? session.user?.id : undefined}
          onCounts={(counts) => setTabCounts({ projectId, counts })}
          auth={{ authorization, csrfToken, onUnavailable }}
          browserSession={browserMode || managedResearch}
          localImport={managedResearch}
          canWrite={frameRole !== "viewer"}
          canHide={frameRole === "owner" || frameRole === "administrator"}
          tab={researchTab}
          sourceId={activeReceipt?.sourceId}
          onOpenSource={(id) => openSourceReceipt(projectId, id)}
          onCloseSource={closeSourceReceipt}
          onAddYouTube={(nextUrl) => {
            if (nextUrl) loadVideoUrl(nextUrl);
          }}
          onBulkAdd={() => setBulkAddRequest((value) => value + 1)}
          onSearchCandidatesSelected={handoff.select}
          onReviewVideo={(source) => {
            const videoUrl =
              source.sourceIdentity?.canonicalUrl ??
              source.bibliography.url?.value;
            if (videoUrl) {
              closeSourceReceipt();
              loadVideoUrl(videoUrl);
              window.requestAnimationFrame(() =>
                document.getElementById("video-url")?.focus(),
              );
            }
          }}
          legacyLibrary={
            <button
              type="button"
              onClick={() => {
                closeSourceReceipt();
                setResearchTab("sources");
                window.requestAnimationFrame(() =>
                  document.getElementById("queue-title")?.scrollIntoView(),
                );
              }}
            >
              Clip queue and CSV export
            </button>
          }
        />
      )}
      <form
        className="loader"
        hidden={hideResearchTools}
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
        hidden={hideResearchTools}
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
                  <button
                    type="button"
                    className="quiet-button"
                    disabled={!authorization || Boolean(loggedClipId)}
                    onClick={() => setCreatingProject((current) => !current)}
                  >
                    {creatingProject ? "Cancel new project" : "New project"}
                  </button>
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
                {creatingProject ? (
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
      <BatchWorkspace
        key={`batch:${sessionUserId}`}
        hidden={hideResearchTools}
        batchScope={handoff.scope}
        bulkAddRequest={bulkAddRequest}
        {...(handoff.request ? { externalInputsRequest: handoff.request } : {})}
        authorization={authorization}
        browserSession={browserMode || managedResearch}
        autoConnect={!linkedBootstrapOwned}
        csrfToken={csrfToken}
        onAuthUnavailable={
          managedResearch ? loseManagedConnection : onProtectedUnavailable
        }
        onAuthorizationChange={(value) => {
          setDevAuthorization(value);
          setProjects([]);
          setProjectId(sourceReceipt?.projectId ?? "");
          setProjectMessage(undefined);
        }}
        onOpenSource={(sourceId) => openSourceReceipt(projectId, sourceId)}
        onOpenVideo={(canonicalUrl) => {
          if (sourceReceipt) closeSourceReceipt();
          loadVideoUrl(canonicalUrl);
          window.scrollTo({ top: 0, behavior: "smooth" });
        }}
        onProjectChange={(nextProjectId) => {
          if (browserMode && activeCredential.current !== credential) return;
          if (sourceReceipt && sourceReceipt.projectId !== nextProjectId)
            closeSourceReceipt();
          setProjectId(nextProjectId);
        }}
        onProjectsChange={(nextProjects) => {
          if (!browserMode || activeCredential.current === credential)
            setProjects(nextProjects);
        }}
        projectId={projectId}
        projects={projects}
        hideProjectPicker={Boolean(projects.length)}
      />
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
          managedResearch ? loseManagedConnection : onProtectedUnavailable
        }
        projectId={projectId}
        projects={projects}
      />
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
          managedResearch ? loseManagedConnection : onProtectedUnavailable
        }
        projectId={projectId}
        projects={projects}
      />
    </main>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    {["?chrome-pair", "?chrome-connections"].includes(location.search) ? (
      <ChromePairing />
    ) : (
      <App />
    )}
  </React.StrictMode>,
);
