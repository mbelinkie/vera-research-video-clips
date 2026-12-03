import {
  useCallback,
  useEffect,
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
  const [error, setError] = useState("");
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const selection = useRef(false);
  useEffect(() => {
    if (!path) return;
    const abort = new AbortController();
    void readResearch(
      request,
      path + "/availability",
      LocalFileAvailabilitySchema,
      { signal: abort.signal },
      "local",
    )
      .then(({ status }) => {
        if (abort.signal.aborted) return;
        setChecked({ path, status });
        setChecks((value) => value + 1);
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
    setError("");
    try {
      const source = await bridge.chooseLocalFile({ projectId, sourceId });
      if (source) {
        verifySource(source, projectId, sourceId);
        setChecked({ path, status: "available" });
        refresh();
      }
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "The original could not be relinked.",
      );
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
    error,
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

export function LocalVideoPlayer({
  request,
  path,
  originalUrl,
  poster,
  player,
  range,
  onOriginalError,
  originalChecks = 0,
}: {
  request: ResearchRequest;
  path: string;
  onOriginalError?: (() => void) | undefined;
  /** Completed availability checks; a newer one lets a failed original retry. */
  originalChecks?: number;
  originalUrl?: string | undefined;
  poster?: string | undefined;
  player: RefObject<HTMLVideoElement | null>;
  range?: { startMs: number; endMs: number } | undefined;
}) {
  const [preview, setPreview] = useState<{ key: string; url?: string }>();
  const [failedOriginal, setFailedOriginal] = useState<string>();
  const failedAt = useRef(0);
  const retried = useRef<string | undefined>(undefined);
  const [ready, setReady] = useState<{ url: string; durationMs: number }>();
  const [error, setError] = useState("");
  const stopAt = useRef<number | undefined>(undefined);
  const url =
    originalUrl && failedOriginal !== originalUrl
      ? originalUrl
      : preview?.key === path
        ? preview.url
        : undefined;
  useEffect(() => {
    if (originalUrl && failedOriginal !== originalUrl) return;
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
        setPreview({ key: path, url: blobUrl });
      })
      .catch(() => {
        if (!abort.signal.aborted) setPreview({ key: path });
      });
    return () => {
      abort.abort();
      if (blobUrl) URL.revokeObjectURL(blobUrl);
      setPreview((previous) =>
        previous?.url === blobUrl ? undefined : previous,
      );
    };
  }, [failedOriginal, originalUrl, path, request]);
  useEffect(() => {
    setFailedOriginal(undefined);
    setError("");
    retried.current = undefined;
  }, [originalUrl, path]);
  // The recheck confirmed the same URL is still available: reload the
  // original once. A second failure stays on the preview.
  useEffect(() => {
    if (
      !originalUrl ||
      failedOriginal !== originalUrl ||
      originalChecks <= failedAt.current ||
      retried.current === originalUrl
    )
      return;
    retried.current = originalUrl;
    setFailedOriginal(undefined);
    setError("");
  }, [failedOriginal, originalChecks, originalUrl]);

  return (
    <div className="local-video-player">
      {url ? (
        <video
          key={url}
          ref={player}
          src={url}
          poster={poster}
          controls
          preload="metadata"
          aria-label={
            url === originalUrl ? "Original video" : "Shared video preview"
          }
          onLoadedMetadata={(event) =>
            setReady({
              url,
              durationMs: Math.round(event.currentTarget.duration * 1000),
            })
          }
          onError={() => {
            if (url === originalUrl) {
              failedAt.current = originalChecks;
              setFailedOriginal(url);
              // Re-run the availability check so the status and Relink show.
              onOriginalError?.();
            }
            setError(
              url === originalUrl
                ? "The original could not be played. Showing the shared preview."
                : "The shared video preview could not be played.",
            );
          }}
          onTimeUpdate={(event) => {
            const element = event.currentTarget;
            if (
              stopAt.current !== undefined &&
              element.currentTime * 1000 >= stopAt.current
            ) {
              element.pause();
              element.currentTime = stopAt.current / 1000;
              stopAt.current = undefined;
            }
          }}
        />
      ) : preview?.key === path ? (
        <p>Shared video preview unavailable.</p>
      ) : (
        <p role="status">Loading video…</p>
      )}
      {url && url !== originalUrl && <p className="muted">Shared preview</p>}
      {error && <p role="alert">{error}</p>}
      {range && (
        <button
          type="button"
          disabled={
            !url || ready?.url !== url || range.endMs > (ready?.durationMs ?? 0)
          }
          onClick={() => {
            if (!player.current) return;
            stopAt.current = range.endMs;
            player.current.currentTime = range.startMs / 1000;
            void player.current
              .play()
              .catch(() => setError("The saved range could not be played."));
          }}
        >
          Play saved range
        </button>
      )}
    </div>
  );
}
