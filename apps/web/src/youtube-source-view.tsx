import {
  exactTargetSelection,
  rebuiltTargetTime,
  savedRangeOutside,
  type RebuiltSourceTarget,
} from "./source-route.ts";
import { transcriptEvidenceSelection } from "./clip-request.ts";
import type { LibraryClip } from "./library-clip-metadata.ts";
import type { UnavailableHandler } from "./browser-api.ts";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";

import {
  YouTubeSourceDetailsSchema,
  type YouTubeSourceDetails,
  type TranscriptSelection,
  type NormalizedTranscript,
  type PublishedClipEvidenceTracks,
} from "@research-video/contracts";
import { normalizeYouTubeUrl } from "@research-video/providers";

import {
  captureExcerpt,
  captureWordHint,
  completeCaptureRange,
  formatCaptureTime,
  formatCaptureTopics,
  parseCaptureTime,
  type CaptureMarks,
  type CaptureBound,
} from "./lifted/capture-frame-values.ts";
import {
  CaptureFrameTools,
  type CaptureLogContext,
} from "./capture-frame-tools.tsx";
import { ApproximateTimes, approximateTimes } from "./approximate-times.tsx";
import { useCompact } from "./video-source-head.tsx";
import {
  draftWithWordTiming,
  expiryTimingSnapshot,
  recoverExpirySelection,
  isWordTimingUpgrade,
} from "./transcript-timing-upgrade.ts";
import { hostedSelectionTrack } from "./clip-request.ts";
import { ProjectDraftContext } from "./project-expiry-drafts.tsx";
import type {
  CaptureRecordedDraft,
  CaptureRecoveryBinding,
} from "./capture-expiry-draft.ts";
import {
  captureLoggingTracks,
  captureSaveCommand,
  type CaptureSaveInput,
  type DesktopPreferredEvidencePolicy,
} from "./capture-frame-save.ts";
import type { RailClip, RailMoment } from "./lifted/video-rail-list-values.ts";
import {
  captureTranscriptText,
  type TranscriptLoad,
} from "./lifted/video-transcript-values.ts";
import {
  readResearch,
  researchRequest,
  ResearchScopeError,
  ResearchRequestError,
  projectPath,
} from "./research-library-data.ts";
import { useResearchRead } from "./research-refresh.ts";
import {
  currentPlaybackVideoId,
  hydratedCaptureAuthority,
} from "./scoped-youtube-playback.ts";
import { ZodError } from "zod";
import {
  captureTransportRefusal,
  transportDurationMs,
} from "./lifted/video-transport-values.ts";
import { VideoTransport } from "./video-transport.tsx";
import { YouTubePlayer, type YouTubePlayerHandle } from "./youtube-player.tsx";

type SourceReceipt = Readonly<{
  projectId: string;
  sourceId: string;
}>;

type YouTubeSourceViewProps = Readonly<{
  receipt: SourceReceipt;
  /** Only an authorized, project-scoped admission/lookup may supply a seed. */
  playbackSeed?: string | undefined;
  expectedVideoId?: string | undefined;
  onRefused?(message: string): void;
  sourceTarget?: RebuiltSourceTarget | undefined;
  handledSourceTarget?: RefObject<string | undefined> | undefined;
  targetTranscriptState?: TranscriptLoad["state"] | undefined;
  targetTrackVerified?: boolean | undefined;
  authorization: string;
  csrfToken?: string;
  projectName?: string;
  onAuthUnavailable?: UnavailableHandler;
  isCurrent?: (() => boolean) | undefined;
  onClose(): void;
  nested?: boolean;
  /**
   * Called with the loaded details, or undefined while there are none. Set in
   * Research, which shows the lifted video source view (RS-DF-13).
   */
  onDetails?(details: YouTubeSourceDetails | undefined): void;
  /** The source's recorded length (Research), until the player has its own. */
  durationMs?: number | undefined;
  /** Research's rail (RS-DF-13c): the video's logged clips and who logged them. */
  refresh?: number;
  rail?: {
    clips: readonly RailClip[] | undefined;
    clipsError?: string | undefined;
    userId?: string | undefined;
    memberName(id: string): string;
  };
  /** Research's source actions, above the shared reason. */
  toolbar?: ReactNode;
  /**
   * Research's transcript column (RS-DF-13d), left of the rail. It plays from
   * a time through the rail's transport. The records go below the body.
   */
  desktopPreferredEvidence?: DesktopPreferredEvidencePolicy | undefined;
  capturePublication?: PublishedClipEvidenceTracks | undefined;
  captureTranscript?: NormalizedTranscript | undefined;
  captureTextLoad?: Extract<TranscriptLoad, { state: "ready" }> | undefined;
  captureScope?: string | undefined;
  captureLog?: CaptureLogContext | undefined;
  /** Research: open a clip logged here in Library. */
  onViewInLibrary?: ((clip: LibraryClip) => void) | undefined;
  captureRecovery?: CaptureRecoveryBinding | undefined;
  transcript?(playback: {
    ph: number;
    playing: boolean;
    /** Changes each time someone asks to go somewhere in the video. */
    sought: number;
    momentCueRef: RefObject<((ms: number) => void) | undefined>;
    keywordTarget?:
      | {
          intentId: string;
          aliasPhrase: string;
          seekMs?: number;
          segmentIds?: string[] | undefined;
        }
      | undefined;
    seek(ms: number): void;
    capture: {
      marks: CaptureMarks;
      selection?: TranscriptSelection | undefined;
      durationMs: number | undefined;
      /** Absent when this person can't log clips here. */
      logging?: { track: NormalizedTranscript | undefined } | undefined;
      select(selection: TranscriptSelection): void;
      clear(): void;
    };
  }): ReactNode;
}>;

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export function parseYouTubeSourceReceipt(
  search: string,
): SourceReceipt | undefined {
  const parameters = new URLSearchParams(search);
  const projectId = parameters.get("projectId");
  const sourceId = parameters.get("sourceId");
  if (
    !projectId ||
    !sourceId ||
    !uuidPattern.test(projectId) ||
    !uuidPattern.test(sourceId)
  )
    return undefined;
  return { projectId, sourceId };
}

export function sourceReceiptReturnTo(pathname: string, search: string) {
  const receipt = parseYouTubeSourceReceipt(search);
  if (!receipt) return pathname || "/";
  const parameters = new URLSearchParams({
    projectId: receipt.projectId,
    sourceId: receipt.sourceId,
  });
  return `${pathname || "/"}?${parameters.toString()}`;
}

function formatMomentTime(milliseconds: number) {
  const totalSeconds = Math.floor(milliseconds / 1_000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  const remainder = milliseconds % 1_000;
  return `${minutes}:${String(seconds).padStart(2, "0")}.${String(remainder).padStart(3, "0")}`;
}

/** Refuse a mismatched source or provider identity, rather than switching playback. */
export function verifyVideoDetails(
  details: YouTubeSourceDetails,
  sourceId: string,
  previousVideoId?: string,
) {
  if (details.sourceId !== sourceId)
    throw new ResearchScopeError(
      "Source details do not match the requested project.",
    );
  let videoId: string;
  try {
    ({ videoId } = normalizeYouTubeUrl(details.url));
  } catch {
    throw new ResearchScopeError(
      "The source's video identity could not be verified.",
    );
  }
  if (previousVideoId && previousVideoId !== videoId)
    throw new ResearchScopeError(
      "The source's video identity changed. Reopen the source.",
    );
  return { details, videoId };
}

/** Apply a deferred source seek only after the player accepts it. */
export function applyPendingSourceSeek(
  intent: { ms: number; play: boolean },
  seek: (ms: number) => boolean,
  play: () => unknown,
): boolean {
  if (!seek(intent.ms)) return false;
  if (intent.play) play();
  return true;
}

/** A moment cue is transient: never retain a reveal for an unready column. */
export function cueSourceMoment(
  ms: number,
  reason: "moment" | "start",
  seekPaused: (ms: number) => void,
  reveal: ((ms: number) => void) | undefined,
) {
  seekPaused(ms);
  if (reason === "moment") reveal?.(ms);
}

export type CaptureDraft = {
  marks: CaptureMarks;
  inText: string;
  outText: string;
  selection?: TranscriptSelection | undefined;
  momentId?: string;
};

export const emptyCaptureDraft: CaptureDraft = {
  marks: {},
  inText: "",
  outText: "",
};

export function draftFromSelection(
  selection: TranscriptSelection,
): CaptureDraft {
  return {
    marks: {
      inMs: selection.transcriptStartMs,
      outMs: selection.transcriptEndMs,
    },
    inText: formatCaptureTime(selection.transcriptStartMs),
    outText: formatCaptureTime(selection.transcriptEndMs),
    selection,
  };
}

/** Recovery never promotes historical evidence without the ordinary save preview. */
export function validatedExpiryDraft(
  selection: TranscriptSelection | undefined,
  input: Omit<
    CaptureSaveInput,
    | "marks"
    | "inText"
    | "outText"
    | "selection"
    | "speech"
    | "attach"
    | "attestation"
  >,
): CaptureDraft | undefined {
  if (!selection) return undefined;
  const draft = draftFromSelection(selection);
  try {
    captureSaveCommand(
      {
        ...input,
        ...draft,
        selection,
        speech: undefined,
        attach: false,
        attestation: undefined,
      },
      "capture:preview",
    );
    return draft;
  } catch {
    return undefined;
  }
}

/** A fresh moment draft never inherits an Out or transcript selection. */
export function draftFromMoment(
  moment: Pick<RailMoment, "id" | "timecodeMs">,
  durationMs: number | undefined,
): CaptureDraft | undefined {
  const ms = moment.timecodeMs;
  if (
    !Number.isSafeInteger(ms) ||
    ms < 0 ||
    durationMs === undefined ||
    !Number.isSafeInteger(durationMs) ||
    ms >= durationMs
  )
    return undefined;
  return {
    marks: { inMs: ms },
    inText: formatCaptureTime(ms),
    outText: "",
    momentId: moment.id,
  };
}

/** Changing a source mark creates a manual range, not rewritten transcript evidence. */
export function draftWithMark(
  draft: CaptureDraft,
  bound: CaptureBound,
  ms: number,
): CaptureDraft {
  const key = bound === "in" ? "inMs" : "outMs";
  const { momentId, ...rest } = draft;
  return {
    ...rest,
    ...(momentId && (bound !== "in" || draft.marks.inMs === ms)
      ? { momentId }
      : {}),
    marks: { ...draft.marks, [key]: ms },
    [bound === "in" ? "inText" : "outText"]: formatCaptureTime(ms),
    selection: draft.marks[key] === ms ? draft.selection : undefined,
  };
}

/** Everything about a publication that a capture draft depends on. */
function publicationIdentity(
  transcript: NormalizedTranscript | undefined,
  published: PublishedClipEvidenceTracks | undefined,
) {
  return transcript
    ? JSON.stringify([
        transcript.track.id,
        transcript.track.version,
        transcript.track.contentSha256,
        published?.transcriptVersionId,
        published?.preferredTranslationVersionId,
        published?.preferredLanguage,
        published?.original?.track,
        published?.english.track,
        published?.preferred?.track,
      ])
    : "";
}

export function YouTubeSourceView(props: YouTubeSourceViewProps) {
  return (
    <ScopedYouTubeSourceView
      key={JSON.stringify([
        props.receipt.projectId,
        props.receipt.sourceId,
        props.authorization,
        props.csrfToken,
        props.captureScope,
      ])}
      {...props}
    />
  );
}

function ScopedYouTubeSourceView({
  receipt,
  playbackSeed,
  expectedVideoId: pinnedVideoId,
  onRefused,
  sourceTarget,
  handledSourceTarget,
  targetTranscriptState,
  targetTrackVerified,
  authorization,
  csrfToken,
  projectName,
  onAuthUnavailable,
  isCurrent,
  onClose,
  nested = false,
  onDetails,
  durationMs,
  rail,
  refresh = 0,
  toolbar,
  transcript,
  captureTranscript: latestTranscript,
  captureTextLoad,
  capturePublication: latestPublication,
  desktopPreferredEvidence,
  captureLog,
  onViewInLibrary,
  captureRecovery,
}: YouTubeSourceViewProps) {
  const [currentMs, setCurrentMs] = useState(0);
  const pendingSeekRef = useRef<{ ms: number; play: boolean } | undefined>(
    undefined,
  );
  const expectedVideoId = useRef<string | undefined>(
    pinnedVideoId ?? playbackSeed,
  );
  const { projectId, sourceId } = receipt;
  const loadDetails = useCallback(
    async (signal: AbortSignal) => {
      const request = researchRequest({
        authorization,
        csrfToken,
        onUnavailable: onAuthUnavailable,
        isCurrent,
      });
      try {
        const result = verifyVideoDetails(
          await readResearch(
            request,
            `${projectPath(projectId)}/sources/${encodeURIComponent(sourceId)}/youtube-details`,
            YouTubeSourceDetailsSchema,
            { signal, headers: { accept: "application/json" } },
          ),
          sourceId,
          expectedVideoId.current,
        );
        signal.throwIfAborted();
        expectedVideoId.current = result.videoId;
        return result;
      } catch (error) {
        if (expectedVideoId.current && error instanceof ZodError)
          throw new ResearchScopeError(
            "The source details could not be verified.",
          );
        if (
          error instanceof ResearchRequestError &&
          [403, 404].includes(error.status)
        )
          throw new ResearchRequestError(
            error.status,
            "This YouTube source is not available in the selected project.",
          );
        throw error;
      }
    },
    [
      authorization,
      csrfToken,
      onAuthUnavailable,
      isCurrent,
      projectId,
      sourceId,
    ],
  );
  const enabled = Boolean(authorization && projectId && sourceId);
  const read = useResearchRead(loadDetails, enabled, refresh, true);
  const [seedRevoked, setSeedRevoked] = useState(false);
  useLayoutEffect(() => {
    if (read.refused) {
      setSeedRevoked(true);
      onRefused?.(read.error ?? "This YouTube source is not available.");
    }
  }, [read.refused, read.error, onRefused]);
  const targetMismatch = Boolean(
    sourceTarget &&
    (sourceTarget.projectId !== projectId ||
      sourceTarget.sourceId !== sourceId ||
      (read.data &&
        (read.data.videoId !== sourceTarget.providerMediaId ||
          normalizeYouTubeUrl(read.data.details.url).canonicalUrl !==
            sourceTarget.canonicalUrl))),
  );
  const details = targetMismatch ? undefined : read.data?.details;
  const videoId = currentPlaybackVideoId(
    enabled && !targetMismatch,
    read.refused,
    seedRevoked || sourceTarget ? undefined : playbackSeed,
    read.data?.videoId,
  );
  const state = read.error
    ? "error"
    : read.loaded
      ? "ready"
      : enabled
        ? "loading"
        : "idle";
  const message = read.error;
  const playerRef = useRef<YouTubePlayerHandle>(null);
  const seekRef = useRef<((ms: number) => boolean) | undefined>(undefined);
  const momentCueRef = useRef<((ms: number) => void) | undefined>(undefined);
  const [playhead, setPlayhead] = useState({
    ph: 0,
    playing: false,
    sought: 0,
  });
  const [targetsPlayed, setTargetsPlayed] = useState(0);
  const onPlayhead = useCallback(
    (ph: number, playing: boolean, sought: number) =>
      setPlayhead({ ph, playing, sought }),
    [],
  );

  const compact = useCompact();
  const sourceViewRef = useRef<HTMLElement>(null);
  const [storedDraft, setDraft] = useState<CaptureDraft>(emptyCaptureDraft);
  const [momentDraftRevision, setMomentDraftRevision] = useState(0);
  const [recoveredMetadata, setRecoveredMetadata] = useState<{
    description: string;
    topics: string;
    requiresSelection: boolean;
  }>();
  const [reportedDuration, setReportedDuration] = useState<number>();
  const actualDuration = transportDurationMs(reportedDuration, durationMs);
  const [previewing, setPreviewing] = useState(false);
  // The clip last logged here. This view is one source's: another has its own.
  const [lastLogged, setLastLogged] = useState<LibraryClip>();
  const [captureNotice, setCaptureNotice] = useState("");
  const [targetNotice, setTargetNotice] = useState("");
  const [playerReady, setPlayerReady] = useState(false);
  const [keywordTarget, setKeywordTarget] = useState<{
    intentId: string;
    aliasPhrase: string;
    seekMs?: number;
    segmentIds?: string[] | undefined;
  }>();
  const localHandledTarget = useRef<string | undefined>(undefined);
  const handledTarget = handledSourceTarget ?? localHandledTarget;
  const targetLoop = useRef(false);
  const resetTransportRange = useRef<(() => void) | undefined>(undefined);
  const previousTarget = useRef<string | undefined>(undefined);
  const cancelTarget = () => {
    if (sourceTarget) handledTarget.current = sourceTarget.intentId;
    if (targetLoop.current) {
      targetLoop.current = false;
      playerRef.current?.pause();
    }
  };
  const captureLocked = useRef(false);
  const [transportLocked, setTransportLocked] = useState(false);
  const setCaptureLocked = useCallback((locked: boolean) => {
    captureLocked.current = locked;
    setTransportLocked(locked);
  }, []);
  const previewRef = useRef<
    ((range?: { startMs: number; endMs: number }) => boolean) | undefined
  >(undefined);
  const latestIdentity = publicationIdentity(
    latestTranscript,
    latestPublication,
  );
  // What the capture tools work from, and the first publication of its words.
  const adopted = useRef({
    identity: latestIdentity,
    lineage: latestIdentity,
    transcript: latestTranscript,
    published: latestPublication,
  });
  const change = useMemo(() => {
    const { identity, transcript: from, published } = adopted.current;
    if (identity === latestIdentity) return "none";
    // The player works before the captions do: marks made meanwhile stand.
    if (!from && latestTranscript) return "arrived";
    return latestTranscript &&
      from?.track.id === published?.english.track.id &&
      latestTranscript.track.id === latestPublication?.english.track.id &&
      isWordTimingUpgrade(published, latestPublication)
      ? "timing"
      : "replaced";
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [latestIdentity, adopted.current.identity]);
  // A save in flight, or one whose outcome is unknown, must be settled with
  // the evidence it was sent with. Measured times wait for that.
  const held = (change === "timing" || change === "arrived") && transportLocked;
  const captureTranscript = held
    ? adopted.current.transcript
    : latestTranscript;
  const capturePublication = held
    ? adopted.current.published
    : latestPublication;
  const publication = held ? adopted.current.identity : latestIdentity;
  const lineage =
    change === "replaced" ? latestIdentity : adopted.current.lineage;
  const draft = useMemo(
    () =>
      change === "none" || change === "arrived" || held
        ? storedDraft
        : change === "timing" && latestTranscript
          ? draftWithWordTiming(storedDraft, latestTranscript)
          : emptyCaptureDraft,
    [change, held, storedDraft, latestTranscript],
  );
  // Offline the player reports no length, and a source added without the keyed
  // YouTube lookup has none saved (#271). The transcript's end bounds a clip then.
  const captureDuration =
    actualDuration ??
    (captureTranscript?.segments.reduce(
      (end, segment) => Math.max(end, segment.endMs),
      0,
    ) ||
      undefined);
  const registry = useContext(ProjectDraftContext);
  const clipKey = `capture:${projectId}:${sourceId}`;
  const releaseClip = useRef<() => void>(undefined);
  useLayoutEffect(() => () => releaseClip.current?.(), [registry, clipKey]);
  const staleSave = useRef(false);
  useEffect(() => {
    if (change !== "none" && !held) {
      adopted.current = {
        identity: latestIdentity,
        lineage,
        transcript: latestTranscript,
        published: latestPublication,
      };
      setDraft(draft);
      if (change === "timing") {
        // The same words, better timed: playback, notes and notices stand.
        setCaptureNotice(
          staleSave.current && draft.selection
            ? "Word timing arrived while this clip was being saved, so it was not logged. Check In and Out, then log it again."
            : draft.marks.inMs !== storedDraft.marks.inMs ||
                draft.marks.outMs !== storedDraft.marks.outMs
              ? "Word timing arrived. In and Out now follow the measured words."
              : "",
        );
      } else if (change === "replaced") {
        previewRef.current?.();
        setRecoveredMetadata(undefined);
        setCaptureNotice("");
        if (sourceTarget && handledTarget.current === sourceTarget.intentId) {
          setTargetNotice(
            "The published transcript changed; previous exact transcript evidence was cleared.",
          );
          setKeywordTarget(undefined);
        }
      }
      staleSave.current = false;
    }
    if (!captureRecovery && !registry) return;
    if (read.refused || targetMismatch) {
      registry?.consume(clipKey);
      captureRecovery?.discard();
      return;
    }
    if (
      !details ||
      !videoId ||
      actualDuration === undefined ||
      targetTranscriptState === "loading"
    )
      return;
    if (
      // Until the saved range has opened, it owns the draft. After that, what
      // the researcher changes is kept through an expired session as usual.
      (sourceTarget && handledTarget.current !== sourceTarget.intentId) ||
      !captureLog?.canWrite
    ) {
      captureRecovery?.discard();
      return;
    }
    const pending = registry?.peek<CaptureRecordedDraft>(clipKey)?.value;
    registry?.consume(clipKey);
    const recovery =
      captureRecovery?.take({
        projectId,
        sourceId,
        videoId,
        publication,
      }) ??
      (pending?.videoId === videoId &&
      pending.sourceId === sourceId &&
      pending.projectId === projectId
        ? pending.selection
          ? {
              kind:
                pending.publication === publication
                  ? ("exact" as const)
                  : ("changed" as const),
              draft: pending,
            }
          : { kind: "metadata" as const, draft: pending }
        : undefined);
    if (!recovery) return;
    const restored = recovery.draft;
    let restoredDraft =
      recovery.kind === "metadata" ? recovery.draft.manual : undefined;
    if (!restoredDraft) {
      if (!captureTranscript || !capturePublication || !publication) return;
      const selection =
        recovery.kind === "metadata"
          ? undefined
          : recoverExpirySelection(
              recovery.draft,
              publication,
              captureTranscript,
              capturePublication,
            );
      restoredDraft = validatedExpiryDraft(selection, {
        projectId,
        sourceId,
        canWrite: captureLog.canWrite,
        userId: captureLog.userId,
        providerMediaId: captureLog.providerMediaId,
        details,
        transcript: captureTranscript,
        published: capturePublication,
        desktopPreferredEvidence,
        durationMs: actualDuration,
        description: restored.description,
        topics: restored.topics,
      });
    }
    setDraft(restoredDraft ?? emptyCaptureDraft);
    setRecoveredMetadata({
      description: restored.description,
      topics: restored.topics,
      requiresSelection: !restoredDraft,
    });
    setMomentDraftRevision((revision) => revision + 1);
  }, [
    change,
    held,
    draft,
    storedDraft,
    latestIdentity,
    lineage,
    latestTranscript,
    latestPublication,
    publication,
    captureRecovery,
    registry,
    clipKey,
    sourceTarget,
    targetTranscriptState,
    handledTarget,
    targetMismatch,
    read.refused,
    details,
    videoId,
    captureTranscript,
    capturePublication,
    desktopPreferredEvidence,
    captureLog,
    actualDuration,
    projectId,
    sourceId,
  ]);
  const clearCapture = () => {
    if (captureLocked.current) return;
    cancelTarget();
    previewRef.current?.();
    setDraft(emptyCaptureDraft);
    if (recoveredMetadata) {
      setRecoveredMetadata(undefined);
      captureRecovery?.discard();
    }
    setCaptureNotice("");
    sourceViewRef.current
      ?.querySelector<HTMLElement>('.video-transcript [data-text="1"]')
      ?.focus();
  };
  const requiresSelection =
    change !== "replaced" && Boolean(recoveredMetadata?.requiresSelection);
  const setMark = (bound: CaptureBound, ms: number) => {
    if (captureLocked.current) return;
    if (requiresSelection) {
      setCaptureNotice(
        "Select a passage again, or discard the recovered text.",
      );
      return;
    }
    cancelTarget();
    if (
      !Number.isSafeInteger(ms) ||
      ms < 0 ||
      captureDuration === undefined ||
      ms > captureDuration
    ) {
      setCaptureNotice("Choose a time within the known video duration.");
      return;
    }
    previewRef.current?.();
    setCaptureNotice(
      draft.selection && draft.marks[bound === "in" ? "inMs" : "outMs"] !== ms
        ? "Manual player range — transcript evidence must be attached again."
        : "",
    );
    setDraft((current) => draftWithMark(current, bound, ms));
  };
  const captureAuthorized = hydratedCaptureAuthority(
    !!details,
    !!captureLog?.canWrite,
  );
  const transportRefusal = captureTransportRefusal(
    !!transcript,
    captureAuthorized,
    transportLocked,
    (actualDuration ?? 0) / 1000,
  );
  const currentTransportRefusal = () =>
    captureTransportRefusal(
      !!transcript,
      captureAuthorized,
      captureLocked.current,
      (actualDuration ?? 0) / 1000,
    );
  const startMoment = (moment: RailMoment): boolean => {
    cancelTarget();
    const refusal = currentTransportRefusal();
    if (refusal) {
      setCaptureNotice(refusal);
      return false;
    }
    const next = draftFromMoment(moment, actualDuration);
    if (!next) {
      setCaptureNotice(
        "Choose a moment before the end of the known video duration.",
      );
      return false;
    }
    previewRef.current?.();
    setCaptureNotice("");
    setDraft(next);
    setRecoveredMetadata(
      moment.topics?.length
        ? {
            description: "",
            topics: formatCaptureTopics(moment.topics),
            requiresSelection: false,
          }
        : undefined,
    );
    // A new moment also starts fresh speech/context state, even if the
    // researcher later chooses the same Out as a previous draft.
    setMomentDraftRevision((revision) => revision + 1);
    return true;
  };
  const selectCapture = (selection: TranscriptSelection) => {
    if (captureLocked.current) return;
    // Hydrated read-only viewers may inspect a transcript range; the
    // independent write guard still refuses authoring and saving captures.
    cancelTarget();
    const selected =
      capturePublication && videoId
        ? hostedSelectionTrack(
            captureLoggingTracks(
              capturePublication,
              desktopPreferredEvidence,
              videoId,
            ).tracks,
            selection,
          )
        : undefined;
    if (
      !details ||
      !captureLog ||
      !captureTranscript ||
      (!selected &&
        (selection.trackId !== captureTranscript.track.id ||
          selection.transcriptVersion !== captureTranscript.track.version))
    )
      return;
    if (requiresSelection) {
      const next = validatedExpiryDraft(selection, {
        projectId,
        sourceId,
        canWrite: captureLog.canWrite,
        userId: captureLog.userId,
        providerMediaId: captureLog.providerMediaId,
        details,
        transcript: captureTranscript,
        published: capturePublication,
        desktopPreferredEvidence,
        durationMs: captureDuration,
        description: "",
        topics: "",
      });
      if (!next) {
        setCaptureNotice("Select a valid passage in the current transcript.");
        return;
      }
      setRecoveredMetadata(
        (current) => current && { ...current, requiresSelection: false },
      );
    }
    previewRef.current?.();
    setCaptureNotice("");
    setDraft(draftFromSelection(selection));
  };
  const { marks, inText, outText } = draft;
  const captureWords = useMemo(
    () => captureTranscriptText(captureTranscript, captureTextLoad),
    [captureTranscript, captureTextLoad],
  );
  const range = completeCaptureRange(marks, captureDuration);
  const fieldError =
    (["in", "out"] as const)
      .map((bound) => {
        const text = bound === "in" ? inText : outText;
        const mark = bound === "in" ? marks.inMs : marks.outMs;
        if (mark === undefined && !text) return "";
        const parsed = parseCaptureTime(text);
        const label = bound === "in" ? "In" : "Out";
        if (
          parsed === undefined ||
          captureDuration === undefined ||
          parsed > captureDuration
        )
          return label + " needs a time within the known video duration.";
        return parsed !== mark ? label + " time has not been committed." : "";
      })
      .find(Boolean) ||
    (marks.inMs !== undefined && marks.outMs !== undefined && !range
      ? "Out must be after In, within the video."
      : "");
  const approximate = approximateTimes(draft.selection);
  const captureActions = {
    marks,
    selection: draft.selection,
    durationMs: captureDuration,
    logging:
      captureAuthorized && latestPublication && videoId
        ? {
            track: captureLoggingTracks(
              latestPublication,
              desktopPreferredEvidence,
              videoId,
            ).tracks?.display,
          }
        : undefined,
    select: selectCapture,
    clear: clearCapture,
  };
  // Capture inputs are immutable draft/publication snapshots. A playhead-only
  // update must not invalidate the expensive log preview.
  const captureInput = useMemo(
    () => ({
      projectId,
      sourceId,
      details,
      transcript: captureTranscript,
      published: capturePublication,
      desktopPreferredEvidence,
      marks,
      durationMs: captureDuration,
      inText,
      outText,
      selection: draft.selection,
    }),
    [
      projectId,
      sourceId,
      details,
      captureTranscript,
      capturePublication,
      desktopPreferredEvidence,
      marks,
      captureDuration,
      inText,
      outText,
      draft.selection,
    ],
  );
  const captureTools =
    transcript && details && captureLog ? (
      <>
        {approximate && <ApproximateTimes text={approximate} />}
        <CaptureFrameTools
          key={JSON.stringify([lineage, momentDraftRevision])}
          projectName={projectName}
          context={{
            ...captureLog,
            onSaved: (item) => {
              setLastLogged(item);
              captureLog.onSaved(item);
            },
            onPublicationStale: () => {
              staleSave.current = true;
              captureLog.onPublicationStale();
            },
          }}
          onLock={setCaptureLocked}
          initialMetadata={
            change === "replaced" ? undefined : recoveredMetadata
          }
          requiresSelection={requiresSelection}
          onDraft={(metadata) => {
            releaseClip.current?.();
            if (!metadata || !videoId) {
              captureRecovery?.record(undefined);
              return;
            }
            const identity = { projectId, sourceId, videoId, publication };
            const { selection, ...manual } = draft;
            const timingPublication =
              selection && captureTranscript && capturePublication
                ? expiryTimingSnapshot(
                    captureTranscript,
                    capturePublication,
                    selection,
                  )
                : undefined;
            const recorded: CaptureRecordedDraft | undefined = selection
              ? publication
                ? {
                    ...identity,
                    ...metadata,
                    selection,
                    ...(timingPublication ? { timingPublication } : {}),
                  }
                : undefined
              : {
                  ...identity,
                  ...metadata,
                  ...(requiresSelection ? {} : { manual }),
                };
            captureRecovery?.record(recorded);
            if (recorded && (metadata.description || metadata.topics)) {
              // Publication evidence is rechecked by the same reader as sign-in recovery.
              const { timingPublication: _evidence, ...fields } = recorded;
              releaseClip.current = registry?.bind(
                clipKey,
                fields,
                "Clip draft",
              );
            }
          }}
          input={captureInput}
          data={{
            marks,
            durationMs: captureDuration,
            compact,
            inText,
            outText,
            excerpt: captureExcerpt(draft.selection?.text),
            inHint: captureWordHint(captureWords, marks.inMs, "in"),
            outHint: captureWordHint(captureWords, marks.outMs, "out"),
            fieldError,
            previewing,
          }}
          actions={{
            clear: clearCapture,
            change: (bound, value) => {
              previewRef.current?.();
              setCaptureNotice("");
              setDraft((current) => ({
                ...current,
                [bound === "in" ? "inText" : "outText"]: value,
              }));
            },
            commit: (bound) => {
              const ms = parseCaptureTime(bound === "in" ? inText : outText);
              if (ms !== undefined) setMark(bound, ms);
            },
            nudge: (bound, direction) => {
              const ms = bound === "in" ? marks.inMs : marks.outMs;
              if (ms === undefined || captureDuration === undefined) return;
              const edges =
                captureTranscript?.segments.flatMap((seg) => [
                  seg.startMs,
                  seg.endMs,
                ]) ?? [];
              const tokenEdges =
                captureTranscript?.tokens.flatMap((token) =>
                  [token.startMs, token.endMs].filter(
                    (edge): edge is number => edge !== undefined,
                  ),
                ) ?? [];
              const nearby = [...edges, ...tokenEdges].filter((edge) =>
                direction > 0
                  ? edge > ms + 50 && edge <= ms + 1000
                  : edge < ms - 50 && edge >= ms - 1000,
              );
              const next = nearby.length
                ? direction > 0
                  ? Math.min(...nearby)
                  : Math.max(...nearby)
                : ms + direction * 1000;
              setMark(bound, Math.max(0, Math.min(captureDuration, next)));
            },
            preview: () => {
              if (previewing) previewRef.current?.();
              else if (range && !previewRef.current?.(range))
                setCaptureNotice("The YouTube player is unavailable.");
            },
          }}
        />
        {captureNotice && <p role="status">{captureNotice}</p>}
      </>
    ) : undefined;

  useEffect(() => onDetails?.(details), [details, onDetails]);

  const applySeek = useCallback((intent: { ms: number; play: boolean }) => {
    const applied = applyPendingSourceSeek(
      intent,
      (ms) =>
        seekRef.current
          ? seekRef.current(ms)
          : Boolean(playerRef.current?.seekTo(ms)),
      () => playerRef.current?.play(),
    );
    if (applied) setCurrentMs(intent.ms);
    return applied;
  }, []);
  function seekSource(ms: number, play: boolean) {
    cancelTarget();
    const intent = { ms, play };
    pendingSeekRef.current = applySeek(intent) ? undefined : intent;
  }
  function seekMoment(
    timecodeMs: number,
    reason: "moment" | "start" = "moment",
  ) {
    // The rail pauses before onCue. The standalone list has no rail.
    if (!onDetails) playerRef.current?.pause();
    cueSourceMoment(
      timecodeMs,
      reason,
      (ms) => seekSource(ms, false),
      momentCueRef.current,
    );
  }
  const seekPendingMoment = useCallback(() => {
    setPlayerReady(true);
    const intent = pendingSeekRef.current;
    if (intent && applySeek(intent)) pendingSeekRef.current = undefined;
  }, [applySeek]);

  // A new same-source open supersedes all deferred actions. Once applied (or
  // refused), polling and transcript refresh cannot reset a researcher draft.
  useEffect(() => {
    if (previousTarget.current !== sourceTarget?.intentId) {
      previousTarget.current = sourceTarget?.intentId;
      pendingSeekRef.current = undefined;
      if (targetLoop.current) {
        targetLoop.current = false;
        playerRef.current?.pause();
      }
      setKeywordTarget(undefined);
      setTargetNotice("");
    }
    if (!sourceTarget || handledTarget.current === sourceTarget.intentId)
      return;
    if (targetMismatch || read.refused) {
      handledTarget.current = sourceTarget.intentId;
      return;
    }
    if (
      !details ||
      !videoId ||
      !playerReady ||
      actualDuration === undefined ||
      targetTranscriptState === "loading" ||
      // A keyword needs its verified track. A saved clip can still play its
      // authorized range while captions are pending, without claiming evidence.
      (sourceTarget.kind === "keyword" &&
        targetTranscriptState === "pending") ||
      transportLocked
    )
      return;
    const time = rebuiltTargetTime(sourceTarget, actualDuration);
    if (time === undefined) {
      handledTarget.current = sourceTarget.intentId;
      setTargetNotice(savedRangeOutside);
      return;
    }
    if (sourceTarget.kind === "keyword") {
      if (
        !targetTrackVerified ||
        captureTranscript?.track.id !== sourceTarget.trackId
      ) {
        handledTarget.current = sourceTarget.intentId;
        setTargetNotice(
          "The matched evidence track is not available in this exact published transcript.",
        );
        return;
      }
      previewRef.current?.();
      if (!applySeek({ ms: time, play: false })) return;
      handledTarget.current = sourceTarget.intentId;
      setDraft(emptyCaptureDraft);
      setRecoveredMetadata(undefined);
      setMomentDraftRevision((revision) => revision + 1);
      setKeywordTarget({
        intentId: sourceTarget.intentId,
        aliasPhrase: sourceTarget.aliasPhrase,
        seekMs: time,
        segmentIds: sourceTarget.segmentIds,
      });
      setTargetNotice(
        `Opened verified keyword evidence with ${sourceTarget.timingPrecision} timing.`,
      );
      return;
    }
    const player = playerRef.current;
    if (!player) return;
    // Use the existing player's bounded looping API. Comment times outside the
    // clip still seek to the exact comment time without starting a false loop.
    previewRef.current?.();
    resetTransportRange.current?.();
    const inClip = time >= sourceTarget.startMs && time < sourceTarget.endMs;
    if (inClip) {
      if (!player.playRange(sourceTarget.startMs, sourceTarget.endMs)) return;
      targetLoop.current = true;
      setTargetsPlayed((count) => count + 1);
      if (time !== sourceTarget.startMs && !player.seekTo(time)) {
        player.pause();
        targetLoop.current = false;
        return;
      }
    } else if (!applySeek({ ms: time, play: true })) return;
    handledTarget.current = sourceTarget.intentId;
    const evidence = targetTrackVerified
      ? exactTargetSelection(
          transcriptEvidenceSelection(sourceTarget.selection),
          captureTranscript,
        )
      : undefined;
    const saved = sourceTarget.selection;
    const start =
      saved?.selectionType === "player_time_range"
        ? saved.sourceStartMs
        : sourceTarget.startMs;
    const end =
      saved?.selectionType === "player_time_range"
        ? saved.sourceEndMs
        : sourceTarget.endMs;
    // The capture marks describe transcript bounds for a verified selection,
    // not the potentially padded export loop. Never copy an old attestation.
    const next =
      evidence && saved?.selectionType !== "player_time_range"
        ? draftFromSelection(evidence)
        : draftWithMark(
            draftWithMark(emptyCaptureDraft, "in", start),
            "out",
            end,
          );
    setDraft(next);
    setRecoveredMetadata(undefined);
    setMomentDraftRevision((revision) => revision + 1);
    setTargetNotice(
      [
        sourceTarget.fallbackNotice,
        inClip
          ? "Opened the authorized source at the saved clip range."
          : "Opened the authorized source at the saved comment time.",
        next.selection
          ? "Exact transcript selection was restored."
          : "Exact transcript selection is unavailable; no transcript evidence was restored.",
      ]
        .filter(Boolean)
        .join(" "),
    );
  }, [
    sourceTarget,
    handledTarget,
    targetMismatch,
    read.refused,
    details,
    videoId,
    playerReady,
    actualDuration,
    targetTranscriptState,
    targetTrackVerified,
    captureTranscript,
    transportLocked,
    applySeek,
  ]);

  const loaded = Boolean(details && videoId);
  const reasonCard = details ? (
    <YouTubeSourceReasons details={details} />
  ) : null;

  return (
    <section
      ref={sourceViewRef}
      className={onDetails ? "video-source-view" : "loader"}
      aria-label="YouTube source view"
      data-testid="youtube-source-view"
    >
      <div className="section-heading" hidden={Boolean(onDetails)}>
        <div>
          <h2>{details?.title ?? "YouTube source"}</h2>
          {projectName ? <p className="muted">Project: {projectName}</p> : null}
        </div>
        {!nested && (
          <button type="button" className="quiet-button" onClick={onClose}>
            Back to workspace
          </button>
        )}
      </div>

      {/* Research's source actions stay while the details load or fail. */}
      {transcript || loaded ? null : toolbar}
      {state === "loading" ? (
        <p className="form-message" role="status">
          Loading source details…
        </p>
      ) : null}
      {state === "error" ? (
        <p className="form-message error" role="alert">
          {message}
        </p>
      ) : null}
      {targetMismatch && (
        <p role="alert">
          This saved source target no longer matches the verified video details.
        </p>
      )}
      {targetNotice && !targetMismatch && !read.refused && (
        <p role="status">{targetNotice}</p>
      )}
      {videoId ? (
        <div className={onDetails ? "video-source-body" : "batch-grid"}>
          {transcript ? (
            transcript({
              ...playhead,
              sought: playhead.sought + targetsPlayed,
              keywordTarget,
              momentCueRef,
              capture: captureActions,
              seek: (ms) => {
                // Plays from the word. If the player is not ready yet, the
                // seek waits for it, as a moment cue does.
                seekSource(ms, true);
              },
            })
          ) : (
            <div className="batch-list">
              {toolbar}
              {reasonCard}
              {/* In Research, the rail lists the moments (RS-DF-13c). */}
              <section
                className="queue-card youtube-source-record"
                aria-label="Saved moments"
                hidden={Boolean(onDetails)}
              >
                <h3>Saved moments</h3>
                {details?.moments.length ? (
                  <div className="batch-list">
                    {details.moments.map((moment) => (
                      <button
                        type="button"
                        className="source-moment"
                        key={moment.id}
                        data-testid="youtube-source-moment"
                        data-moment-id={moment.id}
                        data-timecode-ms={moment.timecodeMs}
                        aria-label={`Seek to moment at ${formatMomentTime(moment.timecodeMs)}. ${moment.note ?? "No note"}. Saved by ${moment.authorName}`}
                        onClick={() => seekMoment(moment.timecodeMs)}
                      >
                        <time dateTime={`PT${moment.timecodeMs / 1_000}S`}>
                          {formatMomentTime(moment.timecodeMs)}
                        </time>
                        <span>
                          {moment.note ?? "No note"}
                          <small>Saved by {moment.authorName}</small>
                          {!!moment.topics?.length && (
                            <small>{moment.topics.join(" · ")}</small>
                          )}
                        </span>
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className="muted">No saved moments yet.</p>
                )}
              </section>
            </div>
          )}
          {onDetails ? (
            <VideoTransport
              videoId={videoId}
              durationMs={durationMs}
              moments={details?.moments ?? []}
              clips={rail?.clips}
              clipsError={rail?.clipsError}
              userId={rail?.userId}
              memberName={rail?.memberName ?? (() => "")}
              playerRef={playerRef}
              onReady={seekPendingMoment}
              onCue={seekMoment}
              onPlayhead={onPlayhead}
              seekRef={seekRef}
              resetRangeRef={resetTransportRange}
              onUserNavigation={cancelTarget}
              onViewLogged={
                lastLogged && onViewInLibrary
                  ? () => onViewInLibrary(lastLogged)
                  : undefined
              }
              tools={captureTools}
              capture={
                transcript
                  ? {
                      marks,
                      activeMomentId: draft.momentId,
                      startMoment,
                      mark: (bound, ms) => {
                        const refusal = currentTransportRefusal();
                        if (refusal) {
                          setCaptureNotice(refusal);
                          return;
                        }
                        setMark(bound, ms);
                      },
                      refusal: transportRefusal,
                      refuse: setCaptureNotice,
                      duration: setReportedDuration,
                      previewing: setPreviewing,
                      previewRef,
                    }
                  : undefined
              }
            />
          ) : (
            <div className="video-panel">
              <YouTubePlayer
                ref={playerRef}
                videoId={videoId}
                onReady={seekPendingMoment}
                onRangeInterrupted={() => undefined}
                onTimeChange={setCurrentMs}
              />
              <div className="video-details source-playback-details">
                <p className="eyebrow">Playback position</p>
                <strong>{formatMomentTime(currentMs)}</strong>
              </div>
            </div>
          )}
        </div>
      ) : null}
      {/* Research's records, below the transcript and rail: one stable place,
          so a Comments draft survives the details loading. */}
      {transcript ? (
        <div className="batch-list video-source-records">
          {toolbar}
          {loaded ? reasonCard : null}
        </div>
      ) : null}
    </section>
  );
}

export function YouTubeSourceReasons({
  details,
}: {
  details: YouTubeSourceDetails;
}) {
  return (
    <section
      className="queue-card youtube-source-record"
      aria-label="Shared source reason"
      data-testid="youtube-source-reason"
    >
      <h3>Shared source reason</h3>
      {details.reason ? (
        <>
          <p>{details.reason.text}</p>
          <p className="muted">
            Last edited by {details.reason.updatedByName} ·{" "}
            {new Date(details.reason.updatedAt).toLocaleString()}
          </p>
        </>
      ) : (
        <p className="muted">No shared reason has been saved.</p>
      )}
      {details.contributorReasons?.length ? (
        <section aria-label="Contributor Why notes">
          <h3>Contributor Why notes</h3>
          {details.contributorReasons.map((entry) => (
            <div key={entry.authorId} data-testid="youtube-contributor-reason">
              <p>{entry.text}</p>
              <p className="muted">
                {entry.authorName} ·{" "}
                {new Date(entry.updatedAt).toLocaleString()}
              </p>
            </div>
          ))}
        </section>
      ) : null}
    </section>
  );
}

export type { SourceReceipt };
