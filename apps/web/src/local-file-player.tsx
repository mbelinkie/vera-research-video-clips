import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import {
  LocalFileAvailabilitySchema,
  type LibrarySource,
} from "@research-video/contracts";
import { desktopBridge } from "./api-client.ts";
import { browserMode } from "./browser-api.ts";
import {
  projectPath,
  readResearch,
  verifySource,
  type ResearchRequest,
} from "./research-library-data.ts";

import {
  eligibleOriginal,
  initialAttempt,
  localAttemptUrl,
  failLocalAttempt,
  originalPlayingWithoutPicture,
  retryLocalAttempt,
  restartConverted,
  rangePlayable,
  rangePastPreview,
  convertedRangeTarget,
  playLocalRange,
  stopLocalRange,
  commandMatches,
  beginRangeCommand,
  type LocalAttempt,
  type LocalRange,
  type RangeCommand,
} from "./local-file-player-values.ts";

export function localFilesUnavailableInPilot() {
  return browserMode && !desktopBridge();
}

export function registeredFile(source: LibrarySource | undefined) {
  return source && "localFile" in source.details
    ? source.details.localFile
    : undefined;
}

export function localFilePath(projectId: string, sourceId: string) {
  return `${projectPath(projectId)}/local-files/${encodeURIComponent(sourceId)}`;
}

export function useLocalOriginal(
  request: ResearchRequest,
  projectId: string,
  sourceId: string | undefined,
) {
  const path =
    sourceId && desktopBridge()?.chooseLocalFile
      ? localFilePath(projectId, sourceId)
      : undefined;
  const [checked, setChecked] = useState<{
    path: string;
    status: "available" | "relink_required" | "unavailable";
  }>();
  const [revision, setRevision] = useState(0);
  const [checks, setChecks] = useState(0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<{
    path: string;
    message: string;
    afterCheck: number;
  }>();
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const selection = useRef(false);
  const checkSequence = useRef(0);
  useEffect(() => {
    if (!path) return;
    const check = ++checkSequence.current;
    const abort = new AbortController();
    // Library can already have source metadata when detail mounts. Let
    // StrictMode dispose its throwaway effect before checking the original.
    void Promise.resolve()
      .then(() => {
        abort.signal.throwIfAborted();
        return readResearch(
          request,
          path + "/availability",
          LocalFileAvailabilitySchema,
          { signal: abort.signal },
          "local",
        );
      })
      .then(({ status }) => {
        if (abort.signal.aborted) return;
        setChecked({ path, status });
        setChecks((value) => value + 1);
        if (status === "available")
          setError((current) =>
            current?.path === path && check > current.afterCheck
              ? undefined
              : current,
          );
      })
      .catch(() => {
        if (abort.signal.aborted) return;
        setChecked({ path, status: "unavailable" });
        setChecks((value) => value + 1);
      });
    window.addEventListener("focus", refresh);
    return () => {
      abort.abort();
      window.removeEventListener("focus", refresh);
    };
  }, [path, refresh, request, revision]);

  async function relink() {
    const bridge = desktopBridge();
    if (!path || !sourceId || !bridge || selection.current) return;
    selection.current = true;
    setPending(true);
    setError(undefined);
    try {
      const source = await bridge.chooseLocalFile({ projectId, sourceId });
      if (source) {
        verifySource(source, projectId, sourceId);
        setChecked({ path, status: "available" });
        refresh();
      }
    } catch (caught) {
      setError({
        path,
        message:
          caught instanceof Error
            ? caught.message
            : "The original could not be relinked.",
        // A check already in flight may have observed the state before relink.
        afterCheck: checkSequence.current,
      });
      refresh();
    } finally {
      selection.current = false;
      setPending(false);
    }
  }
  const status = checked?.path === path ? checked?.status : undefined;
  return {
    path,
    status,
    url: path && status === "available" ? path + "/original" : undefined,
    error: error && error.path === path ? error.message : "",
    pending,
    relink,
    refresh,
    checks,
  };
}

export function LocalOriginalStatus({
  original,
  canWrite,
}: {
  original: ReturnType<typeof useLocalOriginal>;
  canWrite: boolean;
}) {
  if (localFilesUnavailableInPilot())
    return (
      <p className="muted">Relinking originals is unavailable in the pilot.</p>
    );
  if (!original.path)
    return (
      <p className="muted">
        Open in Research on the workstation with the original for full media
        access.
      </p>
    );
  return (
    <div className="research-toolbar">
      <span role="status">
        {original.status === "available"
          ? "Original available on this Mac"
          : original.status === "relink_required"
            ? "Relink required on this Mac"
            : original.status === "unavailable"
              ? "Original availability could not be checked"
              : "Checking original…"}
      </span>
      {canWrite && original.status === "relink_required" && (
        <button
          type="button"
          disabled={original.pending}
          onClick={() => void original.relink()}
        >
          {original.pending ? "Checking selected file…" : "Relink"}
        </button>
      )}
      {original.status === "unavailable" && (
        <button type="button" onClick={original.refresh}>
          Check again
        </button>
      )}
      {original.error && <p role="alert">{original.error}</p>}
    </div>
  );
}

/** How to play a range the shared preview does not hold, for this person here. */
export function originalHelp(
  original: Pick<ReturnType<typeof useLocalOriginal>, "path"> & {
    status?: ReturnType<typeof useLocalOriginal>["status"];
  },
  canWrite: boolean,
) {
  if (!original.path || (original.status === "relink_required" && !canWrite))
    return "It plays on the Mac that has the original.";
  return original.status === "relink_required"
    ? "Relink the original to play it."
    : "It needs the original.";
}

type LocalVideoPlayerProps = {
  request: ResearchRequest;
  path: string;
  onOriginalError?: (() => void) | undefined;
  /** Completed availability checks; a newer one lets a failed local chain retry. */
  originalChecks?: number;
  originalUrl?: string | undefined;
  poster?: string | undefined;
  player: RefObject<HTMLVideoElement | null>;
  range?: LocalRange | undefined;
  durationMs?: number | undefined;
  rangeIdentity?: string | undefined;
  /** What to do about a range past the shared preview (originalHelp). */
  pastPreviewHelp: string;
  /** The current video element can seek; it may say so more than once. */
  onReady?: (() => void) | undefined;
};

/** "0:15": a 15-second preview can load as 14.97 seconds. */
const previewLength = (seconds: number) => {
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
};

const localFallbackMessage =
  "The original could not be played. Showing the shared preview.";

// Remount synchronously on source or verified local eligibility change. No
// old ready state, retry allowance or pending command may cross that boundary.
export function LocalVideoPlayer(props: LocalVideoPlayerProps) {
  return <PathLocalVideoPlayer key={props.path} {...props} />;
}

function PathLocalVideoPlayer(props: LocalVideoPlayerProps) {
  const originalUrl = eligibleOriginal(props.path, props.originalUrl);
  const [terminalFailure, setTerminalFailure] = useState(false);
  useLayoutEffect(() => {
    if (originalUrl) setTerminalFailure(false);
  }, [originalUrl]);
  return (
    <SourceLocalVideoPlayer
      key={originalUrl ?? "preview"}
      {...props}
      originalUrl={originalUrl}
      initialError={!originalUrl && terminalFailure ? localFallbackMessage : ""}
      onTerminalLocalError={() => setTerminalFailure(true)}
    />
  );
}

function SourceLocalVideoPlayer({
  request,
  path,
  originalUrl,
  poster,
  player,
  range,
  rangeIdentity,
  durationMs,
  onOriginalError,
  originalChecks = 0,
  initialError,
  onTerminalLocalError,
  onReady,
  pastPreviewHelp,
}: LocalVideoPlayerProps & {
  initialError: string;
  onTerminalLocalError: () => void;
}) {
  const [attempt, setAttempt] = useState(() => initialAttempt(originalUrl));
  const activeAttempt = useRef(attempt);
  const [preview, setPreview] = useState<{
    generation: number;
    url?: string;
  }>();
  const [ready, setReady] = useState<{
    generation: number;
    url: string;
    duration: number;
  }>();
  const [error, setError] = useState(initialError);
  const command = useRef<RangeCommand | undefined>(undefined);
  const rangeKey = range
    ? JSON.stringify([rangeIdentity, range.startMs, range.endMs])
    : "";
  const { mode, generation, offsetMs } = attempt;
  const url =
    mode === "preview"
      ? preview?.generation === generation
        ? preview.url
        : undefined
      : localAttemptUrl(path, originalUrl, attempt);

  const reasonId = useId();
  const pastPreview =
    !!range &&
    !!url &&
    ready?.generation === generation &&
    ready.url === url &&
    rangePastPreview(mode, range, ready.duration)
      ? `Shared preview · ${previewLength(ready.duration)}. This range runs past it. ${pastPreviewHelp}`
      : "";

  function transition(next: LocalAttempt) {
    activeAttempt.current = next;
    setAttempt(next);
    setReady(undefined);
  }

  function current(element: HTMLVideoElement) {
    return (
      player.current === element &&
      activeAttempt.current.generation === generation
    );
  }

  function playbackFailed(element: HTMLVideoElement) {
    if (!current(element)) return;
    command.current = undefined;
    if (mode === "preview") {
      setError("The shared video preview could not be played.");
      setReady(undefined);
      return;
    }
    const next = failLocalAttempt(attempt, originalChecks);
    transition(next);
    if (next.mode === "preview") {
      setError(localFallbackMessage);
      onTerminalLocalError();
      onOriginalError?.();
    } else {
      setError("");
    }
  }

  function detectMissingPicture(element: HTMLVideoElement) {
    if (!current(element) || !originalPlayingWithoutPicture(mode, element))
      return false;
    element.pause();
    playbackFailed(element);
    return true;
  }

  useLayoutEffect(() => {
    // Changing saved ranges must cancel pending autoplay and any old Out.
    return () => {
      if (command.current && !command.current.pending) player.current?.pause();
      command.current = undefined;
    };
  }, [rangeKey, player]);

  useEffect(() => {
    if (mode !== "preview") return;
    const abort = new AbortController();
    let blobUrl: string | undefined;
    void request(path + "/preview", { signal: abort.signal, cache: "no-store" })
      .then(async (response) => {
        if (
          !response.ok ||
          response.headers.get("content-type")?.split(";")[0] !== "video/mp4"
        )
          throw new Error("Video preview unavailable.");
        const blob = await response.blob();
        if (abort.signal.aborted) return;
        blobUrl = URL.createObjectURL(blob);
        setPreview({ generation, url: blobUrl });
      })
      .catch(() => {
        if (!abort.signal.aborted) setPreview({ generation });
      });
    return () => {
      abort.abort();
      if (blobUrl) URL.revokeObjectURL(blobUrl);
      setPreview((previous) =>
        previous?.url === blobUrl ? undefined : previous,
      );
    };
  }, [generation, mode, path, request]);

  useEffect(() => {
    const previous = activeAttempt.current;
    const next = retryLocalAttempt(previous, originalChecks, originalUrl);
    if (next === previous) return;
    command.current = undefined;
    activeAttempt.current = next;
    setAttempt(next);
    setReady(undefined);
    setError("");
  }, [attempt, originalChecks, originalUrl]);

  function start(
    element: HTMLVideoElement,
    intent: RangeCommand,
    seconds: number,
  ) {
    if (
      !current(element) ||
      command.current !== intent ||
      !commandMatches(intent, generation, rangeKey)
    )
      return;
    intent.pending = false;
    const failed = () => {
      if (current(element) && command.current === intent) {
        command.current = undefined;
        setError("The saved range could not be played.");
      }
    };
    try {
      void playLocalRange(element, seconds).catch(failed);
    } catch {
      failed();
    }
  }

  function metadata(element: HTMLVideoElement) {
    if (!url || !current(element)) return;
    setReady({ generation, url, duration: element.duration });
    onReady?.();
    const intent = beginRangeCommand(
      command.current,
      generation,
      rangeKey,
      current(element),
    );
    if (intent) {
      if (
        !range ||
        !rangePlayable(mode, range, offsetMs, element.duration, durationMs)
      ) {
        command.current = undefined;
        return;
      }
      start(element, intent, 0);
    }
  }

  return (
    <div className="local-video-player">
      {url ? (
        <video
          key={generation + ":" + url}
          ref={player}
          src={url}
          poster={poster}
          controls
          preload="metadata"
          data-converted-offset-ms={mode === "converted" ? offsetMs : undefined}
          aria-label={
            mode === "original"
              ? "Original video"
              : mode === "converted"
                ? "Converted original video"
                : "Shared video preview"
          }
          onLoadedMetadata={(event) => metadata(event.currentTarget)}
          onCanPlay={(event) => metadata(event.currentTarget)}
          onDurationChange={(event) => {
            if (event.currentTarget.readyState >= 1)
              metadata(event.currentTarget);
          }}
          onError={(event) => playbackFailed(event.currentTarget)}
          onPlaying={(event) => detectMissingPicture(event.currentTarget)}
          onTimeUpdate={(event) => {
            const element = event.currentTarget;
            if (detectMissingPicture(element)) return;
            const intent = command.current;
            if (
              !current(element) ||
              !commandMatches(intent, generation, rangeKey) ||
              intent.pending
            )
              return;
            if (stopLocalRange(element, mode, offsetMs, intent.endMs))
              command.current = undefined;
          }}
        />
      ) : mode === "preview" && preview?.generation === generation ? (
        <p>Shared video preview unavailable.</p>
      ) : (
        <p role="status">Loading video…</p>
      )}
      {url && mode === "preview" && !pastPreview && (
        <p className="muted">Shared preview</p>
      )}
      {url && mode === "converted" && (
        <p className="muted">Full-length original, converted on this Mac</p>
      )}
      {error && <p role="alert">{error}</p>}
      {range && (
        <button
          type="button"
          aria-describedby={pastPreview ? reasonId : undefined}
          disabled={
            !url ||
            ready?.generation !== generation ||
            ready.url !== url ||
            !rangePlayable(mode, range, offsetMs, ready.duration, durationMs)
          }
          onClick={() => {
            const element = player.current;
            if (
              !element ||
              !current(element) ||
              ready?.generation !== generation ||
              ready.url !== url ||
              !rangePlayable(
                mode,
                range,
                offsetMs,
                element.duration,
                durationMs,
              )
            )
              return;
            setError((previous) =>
              previous === "The saved range could not be played."
                ? ""
                : previous,
            );
            const intent: RangeCommand = {
              generation,
              rangeKey,
              endMs: range.endMs,
              pending: false,
            };
            if (mode === "converted") {
              const target = convertedRangeTarget(range, offsetMs, element);
              if (target.kind === "restart") {
                element.pause();
                const next = restartConverted(attempt, target.offsetMs);
                command.current = {
                  ...intent,
                  generation: next.generation,
                  pending: true,
                };
                transition(next);
                return;
              }
              command.current = intent;
              start(element, intent, target.seconds);
            } else {
              command.current = intent;
              start(element, intent, range.startMs / 1000);
            }
          }}
        >
          Play saved range
        </button>
      )}
      {pastPreview && (
        <>
          {" "}
          <span id={reasonId} className="muted">
            {pastPreview}
          </span>
        </>
      )}
    </div>
  );
}
