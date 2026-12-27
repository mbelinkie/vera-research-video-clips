import { createPortal } from "react-dom";
import { offReason } from "./off-reason.ts";
import {
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";
import type {
  AudioAssetManifest,
  AudioRoleSchema,
} from "@research-video/contracts";
import type { z } from "zod";
import type { SoundWaveform } from "./sound-waveform.tsx";
import type { ResearchRequest } from "./research-library-data.ts";

import {
  audioTime,
  validAudioRange,
  type AudioBound,
  type AudioRange,
} from "./audio-range.ts";

export type AudioRole = z.infer<typeof AudioRoleSchema>;
export const audioRoles: Record<AudioRole, string> = {
  sound_effect: "Sound effect",
  ambience: "Ambience",
  music: "Music",
  speech: "Speech",
};

export { audioTime } from "./audio-range.ts";
export type { AudioRange } from "./audio-range.ts";

/** Display tenths where sufficient, retaining exact millisecond bounds. */
export function soundTime(ms: number) {
  if (!Number.isSafeInteger(ms) || ms < 0) return "";
  const decimals = ms % 100 === 0 ? 1 : 3;
  return `${Math.floor(ms / 60000)}:${((ms % 60000) / 1000).toFixed(decimals).padStart(3 + decimals, "0")}`;
}

export function AudioWaveform({
  manifest,
  range,
  position,
}: {
  manifest: AudioAssetManifest;
  range?: AudioRange | undefined;
  position?: number | undefined;
}) {
  const percent = (ms: number) =>
    `${(Math.max(0, Math.min(ms, manifest.durationMs)) / manifest.durationMs) * 100}%`;
  return (
    <div
      className="audio-waveform"
      role="img"
      aria-label={`Waveform, ${audioTime(manifest.durationMs)}`}
    >
      {range && (
        <div
          className="audio-waveform-selection"
          style={{
            left: percent(range.startMs),
            right: `calc(100% - ${percent(range.endMs)})`,
          }}
        />
      )}
      <div className="audio-waveform-peaks" aria-hidden="true">
        {manifest.peaks.map((peak, index) => (
          <span
            key={index}
            style={{ "--peak": `${Math.max(2, peak * 100)}%` } as CSSProperties}
          />
        ))}
      </div>
      {position !== undefined && (
        <div
          className="audio-waveform-position"
          style={{ left: percent(position) }}
        />
      )}
    </div>
  );
}

/** Times on the Sound screen's waveform, play row and cards: tenths. */
export function clockTenths(ms: number) {
  const tenths = Math.round(ms / 100);
  return `${Math.floor(tenths / 600)}:${((tenths % 600) / 10).toFixed(1).padStart(4, "0")}`;
}

export function PlayIcon({
  playing = false,
  size,
}: {
  playing?: boolean;
  size: number;
}) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24">
      <path
        fill="currentColor"
        d={playing ? "M6 5h4v14H6zM14 5h4v14h-4z" : "M7 4l13 8-13 8z"}
      />
    </svg>
  );
}

export function AudioPlayer({
  request,
  path,
  manifest,
  peaks,
  file,
  originalUrl,
  range,
  player,
  onOriginalError,
  originalChecks = 0,
  keywordSeek,
  hideOriginalNotice = false,
  onOriginalFallback,
  onRange,
  Waveform,
  seekTarget,
  soundMode = Boolean(onRange),
  onMark,
  selectionActionTarget,
  missingOriginal = false,
  savedPlaybackRef,
  onPlaybackReady,
}: {
  request: ResearchRequest;
  path: string;
  manifest: AudioAssetManifest;
  peaks?: readonly number[] | undefined;
  file?: File | undefined;
  onOriginalError?: (() => void) | undefined;
  /** Completed availability checks; a newer one lets a failed original retry. */
  originalChecks?: number;
  hideOriginalNotice?: boolean;
  onOriginalFallback?: ((fallback: boolean) => void) | undefined;
  originalUrl?: string | undefined;
  range?: AudioRange | undefined;
  player: RefObject<HTMLAudioElement | null>;
  keywordSeek?: { intentId: string; seekMs: number } | undefined;
  onRange?: ((range: AudioRange) => void) | undefined;
  /** The Sound screen's own waveform, which the Library never downloads. */
  Waveform?: typeof SoundWaveform | undefined;
  seekTarget?: { intentId: string; ms: number } | undefined;
  soundMode?: boolean;
  onMark?: ((bound: AudioBound) => void) | undefined;
  selectionActionTarget?: HTMLElement | null | undefined;
  missingOriginal?: boolean;
  savedPlaybackRef?: RefObject<((range: AudioRange) => void) | null>;
  onPlaybackReady?: (ready: boolean) => void;
}) {
  const [playback, setPlayback] = useState<{
    path: string;
    file: File | undefined;
    originalUrl?: string | undefined;
    url?: string | undefined;
    failed?: boolean;
  }>();
  const [retry, setRetry] = useState(0);
  const [position, setPosition] = useState(0);
  const [ready, setReady] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [error, setError] = useState("");
  const [failedOriginal, setFailedOriginal] = useState<string>();
  const failedAt = useRef(0);
  const retried = useRef<string | undefined>(undefined);
  const [notice, setNotice] = useState("");
  const stopAt = useRef<number | undefined>(undefined);
  const frame = useRef<number | undefined>(undefined);
  const playGeneration = useRef(0);
  const expectedSeek = useRef<number | undefined>(undefined);
  const appliedSeek = useRef<string | undefined>(undefined);
  function cancelRange() {
    playGeneration.current++;
    expectedSeek.current = undefined;
    stopAt.current = undefined;
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    frame.current = undefined;
  }
  function checkPosition(audio: HTMLAudioElement) {
    const end = stopAt.current;
    if (end !== undefined && audio.currentTime * 1000 >= end) {
      cancelRange();
      audio.pause();
      audio.currentTime = end / 1000;
    }
    setPosition(Math.round(audio.currentTime * 1000));
  }
  function seek(ms: number) {
    if (seekTarget) appliedSeek.current = seekTarget.intentId;
    if (!player.current || !ready || ms > playableMs) return;
    cancelRange();
    player.current.currentTime = ms / 1000;
    setPosition(ms);
  }
  useEffect(
    () => () => {
      playGeneration.current++;
      if (frame.current !== undefined) cancelAnimationFrame(frame.current);
      stopAt.current = undefined;
    },
    [path, file, originalUrl, retry],
  );

  // After the original fails, fall back to the shared preview.
  const activeOriginal =
    originalUrl && failedOriginal !== originalUrl ? originalUrl : undefined;
  useEffect(() => {
    setFailedOriginal(undefined);
    setNotice("");
    retried.current = undefined;
  }, [originalUrl, path]);
  // The recheck confirmed the same URL is still available: reload the
  // original once. A second failure stays on the shared preview.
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
    setNotice("");
  }, [failedOriginal, originalChecks, originalUrl]);
  useEffect(() => {
    onOriginalFallback?.(Boolean(originalUrl && !activeOriginal));
  }, [originalUrl, activeOriginal, onOriginalFallback]);
  const playableMs =
    file || activeOriginal ? manifest.durationMs : manifest.playbackDurationMs;
  const current =
    playback?.path === path &&
    playback.file === file &&
    playback.originalUrl === activeOriginal
      ? playback
      : undefined;
  useEffect(() => {
    const abort = new AbortController();
    let url: string | undefined;
    setPlayback(undefined);
    setPosition(0);
    setReady(false);
    setPlaying(false);
    setError("");
    cancelRange();
    if (activeOriginal) {
      setPlayback({
        path,
        file,
        originalUrl: activeOriginal,
        url: activeOriginal,
      });
      return;
    }
    const audio = file
      ? Promise.resolve(file)
      : request(`${path}/playback`, { signal: abort.signal }).then(
          (response) => {
            if (!response.ok) throw new Error("Audio unavailable");
            return response.blob();
          },
        );
    void audio
      .then((blob) => {
        if (abort.signal.aborted) return;
        url = URL.createObjectURL(blob);
        setPlayback({ path, file, url });
      })
      .catch(() => {
        if (!abort.signal.aborted) setPlayback({ path, file, failed: true });
      });
    return () => {
      abort.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [activeOriginal, file, path, request, retry]);

  const appliedKeyword = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (
      !keywordSeek ||
      !ready ||
      !player.current ||
      appliedKeyword.current === keywordSeek.intentId
    )
      return;
    appliedKeyword.current = keywordSeek.intentId;
    if (keywordSeek.seekMs >= playableMs) {
      setNotice(
        "The keyword hit is beyond the available preview. Relink the original to hear it.",
      );
      return;
    }
    cancelRange();
    player.current.pause();
    player.current.currentTime = keywordSeek.seekMs / 1000;
    setPosition(keywordSeek.seekMs);
  }, [keywordSeek, ready, player, playableMs]);

  useEffect(() => {
    if (
      !ready ||
      !seekTarget ||
      appliedSeek.current === seekTarget.intentId ||
      !player.current ||
      seekTarget.ms > playableMs
    )
      return;
    appliedSeek.current = seekTarget.intentId;
    cancelRange();
    player.current.currentTime = seekTarget.ms / 1000;
    setPosition(seekTarget.ms);
  }, [ready, seekTarget, playableMs, player]);
  function playRange(range: AudioRange | undefined) {
    if (
      !range ||
      !player.current ||
      !ready ||
      !validAudioRange(range, playableMs)
    )
      return;
    const audio = player.current;
    cancelRange();
    const generation = playGeneration.current;
    if (audio.currentTime !== range.startMs / 1000) {
      expectedSeek.current = range.startMs;
      audio.currentTime = range.startMs / 1000;
    }
    stopAt.current = range.endMs;
    const tick = () => {
      checkPosition(audio);
      if (stopAt.current !== undefined && !audio.paused)
        frame.current = requestAnimationFrame(tick);
    };
    void audio
      .play()
      .then(() => {
        if (
          playGeneration.current === generation &&
          stopAt.current !== undefined &&
          player.current === audio
        )
          frame.current = requestAnimationFrame(tick);
      })
      .catch(() => {
        if (playGeneration.current !== generation) return;
        cancelRange();
        setError("The selection could not be played.");
      });
  }

  // A saved clip can be auditioned without replacing the unsaved selection.
  useImperativeHandle(savedPlaybackRef, () => (savedRange) => {
    if (!missingOriginal) playRange(savedRange);
  });
  useEffect(() => {
    onPlaybackReady?.(ready && !missingOriginal && Boolean(current?.url));
  }, [ready, missingOriginal, current?.url, onPlaybackReady]);

  const selectionAction = range && !missingOriginal && (
    <button
      type="button"
      disabled={!ready || !validAudioRange(range, playableMs)}
      aria-description={offReason(
        [!ready, "The audio is not ready to play."],
        [
          !validAudioRange(range, manifest.durationMs),
          "Enter a valid start and end time.",
        ],
        [
          range.endMs > playableMs,
          "This selection goes past the audio that can play here.",
        ],
      )}
      onClick={() => playRange(range)}
    >
      Play selection
    </button>
  );
  return (
    <div className="audio-player">
      {onRange ? (
        Waveform && (
          <Waveform
            key={path + (missingOriginal ? ":preview" : ":full")}
            manifest={manifest}
            peaks={peaks}
            previewOnly={missingOriginal}
            range={missingOriginal ? undefined : range}
            position={position}
            onRange={onRange}
            onSeek={seek}
          />
        )
      ) : (
        <>
          <AudioWaveform
            manifest={manifest}
            range={range}
            position={position}
          />
          <div className="audio-time-labels">
            <span>0:00</span>
            <span>{audioTime(manifest.durationMs)}</span>
          </div>
        </>
      )}
      {soundMode && (
        <div className="audio-custom-transport">
          <button
            type="button"
            aria-label={playing ? "Pause audio" : "Play audio"}
            disabled={!ready}
            onClick={() => {
              const audio = player.current;
              if (!audio || !ready) return;
              cancelRange();
              if (!audio.paused) audio.pause();
              else
                void audio
                  .play()
                  .catch(() => setError("This recording could not be played."));
            }}
          >
            <PlayIcon playing={playing} size={14} />
          </button>
          <output
            className="audio-current-time"
            aria-label="Current audio time"
          >
            {clockTenths(position)}{" "}
            <span>/ {clockTenths(manifest.durationMs).split(".")[0]}</span>
          </output>
          {onMark && !missingOriginal && (
            <>
              <button
                type="button"
                className="audio-mark"
                disabled={!ready}
                onClick={() => onMark("startMs")}
              >
                In · I
              </button>
              <button
                type="button"
                className="audio-mark"
                disabled={!ready}
                onClick={() => onMark("endMs")}
              >
                Out · O
              </button>
            </>
          )}
        </div>
      )}
      {current?.url && (
        <audio
          key={current.url}
          ref={player}
          aria-label="Audio playback"
          src={current.url}
          controls={!soundMode}
          hidden={soundMode}
          preload="metadata"
          onLoadedMetadata={() => setReady(true)}
          onError={() => {
            cancelRange();
            setReady(false);
            if (activeOriginal && current.url === activeOriginal) {
              failedAt.current = originalChecks;
              setFailedOriginal(activeOriginal);
              setNotice(
                "The original could not be played. Showing the shared preview.",
              );
              onOriginalError?.();
              return;
            }
            setError("This recording could not be played by this browser.");
          }}
          onPlay={() => setPlaying(true)}
          onPause={() => {
            setPlaying(false);
            cancelRange();
          }}
          onEnded={() => {
            setPlaying(false);
            cancelRange();
          }}
          onSeeking={(event) => {
            if (stopAt.current === undefined) return;
            if (
              expectedSeek.current !== undefined &&
              Math.abs(
                event.currentTarget.currentTime * 1000 - expectedSeek.current,
              ) < 1
            ) {
              expectedSeek.current = undefined;
            } else cancelRange();
          }}
          onSeeked={(event) => checkPosition(event.currentTarget)}
          onTimeUpdate={(event) => checkPosition(event.currentTarget)}
        />
      )}
      {current?.failed && (
        <p role="alert">
          Kept audio is unavailable.{" "}
          <button type="button" onClick={() => setRetry(retry + 1)}>
            Try playback again
          </button>
        </p>
      )}
      {!current && <p role="status">Loading audio…</p>}
      {error && <p role="alert">{error}</p>}
      {notice && !hideOriginalNotice && <p role="alert">{notice}</p>}
      {!hideOriginalNotice &&
        manifest.origin.kind === "file" &&
        !file &&
        !activeOriginal && (
          <p className="muted">
            Shared preview · {audioTime(playableMs)}. Relink the original for
            full-quality playback.
          </p>
        )}
      {selectionActionTarget === undefined
        ? selectionAction
        : selectionActionTarget
          ? createPortal(selectionAction, selectionActionTarget)
          : null}
    </div>
  );
}
